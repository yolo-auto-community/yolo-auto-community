import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { recordAudit } from './audit.ts';
import { assertNotReadOnly } from './emergency.ts';
import { accessible, ownerDisplay } from './endpoints.ts';
import { HttpError, json, readJson } from './http.ts';
import { accessibleModels } from './models.ts';
import type { Context, User } from './types.ts';

export const chatChannels = [
  { id: 'lounge', name: '#lounge', description: 'Hang out, talk models, and welcome new GPU hosts.' },
  { id: 'gpu-share', name: '#gpu-share', description: 'Share live endpoints, request models, and coordinate GPUs.' },
  { id: 'benchmarks', name: '#benchmarks', description: 'Tokens/sec, quantization recipes, SGLang flags, and hardware tips.' },
] as const;

export type ChatChannel = typeof chatChannels[number]['id'];

const validChannels = new Set<string>(chatChannels.map(c => c.id));
const reportReasons = new Set(['impersonation', 'malicious_output', 'privacy_violation', 'spam', 'other']);
const encoder = new TextEncoder();

type StreamListener = {
  userId: string;
  channel: ChatChannel;
  send: (chunk: string) => void;
  close: () => void;
};

const streams = new WeakMap<DatabaseSync, Set<StreamListener>>();
const maxGlobalStreams = 512;
const maxStreamsPerUser = 8;

export function initCommunity(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS endpoint_votes (
      endpoint_id TEXT NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      vote INTEGER NOT NULL CHECK (vote IN (-1, 1)),
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (endpoint_id, user_id)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS endpoint_votes_endpoint ON endpoint_votes(endpoint_id, vote);

    CREATE TABLE IF NOT EXISTS endpoint_comments (
      id TEXT PRIMARY KEY,
      endpoint_id TEXT NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS endpoint_comments_endpoint ON endpoint_comments(endpoint_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS comment_votes (
      comment_id TEXT NOT NULL REFERENCES endpoint_comments(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      vote INTEGER NOT NULL CHECK (vote IN (-1, 1)),
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (comment_id, user_id)
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL CHECK (channel IN ('lounge', 'gpu-share', 'benchmarks')),
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      model_ref TEXT,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS chat_messages_channel ON chat_messages(channel, id DESC);

    CREATE TABLE IF NOT EXISTS chat_votes (
      message_id INTEGER NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      vote INTEGER NOT NULL CHECK (vote IN (-1, 1)),
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (message_id, user_id)
    ) STRICT, WITHOUT ROWID;
  `);
}

function listeners(db: DatabaseSync) {
  let set = streams.get(db);
  if (!set) {
    set = new Set();
    streams.set(db, set);
  }
  return set;
}

export function closeCommunityStreams(ctx: Context) {
  const set = streams.get(ctx.db);
  if (!set) return;
  for (const listener of [...set]) listener.close();
  set.clear();
}

export function disconnectUserStreams(ctx: Context, userId: string) {
  const set = streams.get(ctx.db);
  if (!set) return;
  for (const listener of [...set]) {
    if (listener.userId === userId) listener.close();
  }
}

function broadcast(ctx: Context, channel: ChatChannel, event: string, payload: unknown, eventId?: number) {
  const set = streams.get(ctx.db);
  if (!set?.size) return;
  const idLine = eventId != null ? `id: ${eventId}\n` : '';
  const frame = `${idLine}event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const listener of [...set]) {
    if (listener.channel === channel) listener.send(frame);
  }
}

export type SocialSummary = {
  likes: number;
  dislikes: number;
  commentCount: number;
  myVote: -1 | 0 | 1;
};

export function endpointSocialStats(ctx: Context, user: User | null): Map<string, SocialSummary> {
  const map = new Map<string, SocialSummary>();
  const ensure = (id: string): SocialSummary => {
    let entry = map.get(id);
    if (!entry) {
      entry = { likes: 0, dislikes: 0, commentCount: 0, myVote: 0 };
      map.set(id, entry);
    }
    return entry;
  };
  for (const row of ctx.db.prepare(`SELECT endpoint_id,
    SUM(CASE WHEN vote = 1 THEN 1 ELSE 0 END) AS likes,
    SUM(CASE WHEN vote = -1 THEN 1 ELSE 0 END) AS dislikes
    FROM endpoint_votes GROUP BY endpoint_id`).all()) {
    const entry = ensure(String(row.endpoint_id));
    entry.likes = Number(row.likes ?? 0);
    entry.dislikes = Number(row.dislikes ?? 0);
  }
  for (const row of ctx.db.prepare('SELECT endpoint_id, COUNT(*) AS n FROM endpoint_comments GROUP BY endpoint_id').all()) {
    ensure(String(row.endpoint_id)).commentCount = Number(row.n ?? 0);
  }
  if (user) {
    for (const row of ctx.db.prepare('SELECT endpoint_id, vote FROM endpoint_votes WHERE user_id=?').all(user.id)) {
      ensure(String(row.endpoint_id)).myVote = Number(row.vote) === 1 ? 1 : -1;
    }
  }
  return map;
}

function cleanText(raw: unknown, maxLen: number, label: string): string {
  if (typeof raw !== 'string') throw new HttpError(400, 'invalid_text', `Enter a valid ${label}.`);
  const value = raw.replace(/\r\n?/g, '\n').trim();
  if (!value || value.length > maxLen || !value.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) {
    throw new HttpError(400, 'invalid_text', `${label} must be 1 to ${maxLen} characters without control characters.`);
  }
  return value;
}

function parseVote(body: Record<string, unknown>): -1 | 0 | 1 {
  if (Object.keys(body).length !== 1 || (body.vote !== 1 && body.vote !== -1 && body.vote !== 0)) {
    throw new HttpError(400, 'invalid_vote', 'Vote must be 1 (like), -1 (dislike), or 0 (clear).');
  }
  return body.vote;
}

function endpointVoteCounts(ctx: Context, endpointId: string, userId: string | null) {
  const row = ctx.db.prepare(`SELECT
    COALESCE(SUM(CASE WHEN vote = 1 THEN 1 ELSE 0 END), 0) AS likes,
    COALESCE(SUM(CASE WHEN vote = -1 THEN 1 ELSE 0 END), 0) AS dislikes
    FROM endpoint_votes WHERE endpoint_id=?`).get(endpointId);
  const mine = userId ? ctx.db.prepare('SELECT vote FROM endpoint_votes WHERE endpoint_id=? AND user_id=?').get(endpointId, userId) : undefined;
  return {
    likes: Number(row?.likes ?? 0),
    dislikes: Number(row?.dislikes ?? 0),
    myVote: mine ? (Number(mine.vote) === 1 ? 1 : -1) as -1 | 1 : 0 as const,
  };
}

function commentVoteCounts(ctx: Context, commentId: string, userId: string | null) {
  const row = ctx.db.prepare(`SELECT
    COALESCE(SUM(CASE WHEN vote = 1 THEN 1 ELSE 0 END), 0) AS likes,
    COALESCE(SUM(CASE WHEN vote = -1 THEN 1 ELSE 0 END), 0) AS dislikes
    FROM comment_votes WHERE comment_id=?`).get(commentId);
  const mine = userId ? ctx.db.prepare('SELECT vote FROM comment_votes WHERE comment_id=? AND user_id=?').get(commentId, userId) : undefined;
  return {
    likes: Number(row?.likes ?? 0),
    dislikes: Number(row?.dislikes ?? 0),
    myVote: mine ? (Number(mine.vote) === 1 ? 1 : -1) as -1 | 1 : 0 as const,
  };
}

function chatVoteCounts(ctx: Context, messageId: number, userId: string | null) {
  const row = ctx.db.prepare(`SELECT
    COALESCE(SUM(CASE WHEN vote = 1 THEN 1 ELSE 0 END), 0) AS likes,
    COALESCE(SUM(CASE WHEN vote = -1 THEN 1 ELSE 0 END), 0) AS dislikes
    FROM chat_votes WHERE message_id=?`).get(messageId);
  const mine = userId ? ctx.db.prepare('SELECT vote FROM chat_votes WHERE message_id=? AND user_id=?').get(messageId, userId) : undefined;
  return {
    likes: Number(row?.likes ?? 0),
    dislikes: Number(row?.dislikes ?? 0),
    myVote: mine ? (Number(mine.vote) === 1 ? 1 : -1) as -1 | 1 : 0 as const,
  };
}

function canModerate(user: User | null): boolean {
  return !!user && user.admin && (user.mfaEnabled || user.email === 'local@operator.invalid');
}

function formatChatMessage(row: Record<string, unknown>, viewer: User | null) {
  const authorId = String(row.userId);
  const myVoteRaw = row.myVote == null ? 0 : Number(row.myVote);
  return {
    id: Number(row.id),
    channel: String(row.channel) as ChatChannel,
    authorId,
    author: ownerDisplay(String(row.email), row.publisherHandle == null ? null : String(row.publisherHandle)),
    verifiedPublisher: !!row.verifiedPublisher,
    admin: !!row.admin,
    body: String(row.body),
    modelRef: row.modelRef == null ? null : String(row.modelRef),
    likes: Number(row.likes ?? 0),
    dislikes: Number(row.dislikes ?? 0),
    myVote: myVoteRaw === 1 ? 1 : myVoteRaw === -1 ? -1 : 0,
    createdAt: Number(row.createdAt),
    canDelete: !!viewer && (viewer.id === authorId || canModerate(viewer)),
  };
}

function queryChatMessages(ctx: Context, channel: ChatChannel, viewer: User | null, afterId: number, limit: number) {
  const viewerId = viewer?.id ?? '';
  const sql = afterId > 0
    ? `SELECT m.id, m.channel, m.user_id AS userId, u.email, u.publisher_handle AS publisherHandle,
        u.verified_publisher AS verifiedPublisher, u.admin, m.body, m.model_ref AS modelRef, m.created_at AS createdAt,
        (SELECT COUNT(*) FROM chat_votes v WHERE v.message_id=m.id AND v.vote=1) AS likes,
        (SELECT COUNT(*) FROM chat_votes v WHERE v.message_id=m.id AND v.vote=-1) AS dislikes,
        (SELECT v.vote FROM chat_votes v WHERE v.message_id=m.id AND v.user_id=?) AS myVote
      FROM chat_messages m JOIN users u ON u.id=m.user_id
      WHERE m.channel=? AND m.id > ? AND u.deleted_at IS NULL
      ORDER BY m.id ASC LIMIT ?`
    : `SELECT * FROM (
        SELECT m.id, m.channel, m.user_id AS userId, u.email, u.publisher_handle AS publisherHandle,
          u.verified_publisher AS verifiedPublisher, u.admin, m.body, m.model_ref AS modelRef, m.created_at AS createdAt,
          (SELECT COUNT(*) FROM chat_votes v WHERE v.message_id=m.id AND v.vote=1) AS likes,
          (SELECT COUNT(*) FROM chat_votes v WHERE v.message_id=m.id AND v.vote=-1) AS dislikes,
          (SELECT v.vote FROM chat_votes v WHERE v.message_id=m.id AND v.user_id=?) AS myVote
        FROM chat_messages m JOIN users u ON u.id=m.user_id
        WHERE m.channel=? AND u.deleted_at IS NULL
        ORDER BY m.id DESC LIMIT ?
      ) ORDER BY id ASC`;
  const rows = afterId > 0
    ? ctx.db.prepare(sql).all(viewerId, channel, afterId, limit)
    : ctx.db.prepare(sql).all(viewerId, channel, limit);
  return rows.map(row => formatChatMessage(row, viewer));
}

function parseChannel(raw: unknown): ChatChannel {
  const ch = typeof raw === 'string' && raw.trim() ? raw.trim() : 'lounge';
  if (!validChannels.has(ch)) {
    throw new HttpError(400, 'invalid_channel', 'Choose a valid community channel (lounge, gpu-share, benchmarks).');
  }
  return ch as ChatChannel;
}

export function deleteUserCommunityData(db: DatabaseSync, userId: string) {
  db.prepare('DELETE FROM endpoint_votes WHERE user_id=?').run(userId);
  db.prepare('DELETE FROM comment_votes WHERE user_id=?').run(userId);
  db.prepare('DELETE FROM chat_votes WHERE user_id=?').run(userId);
  db.prepare('DELETE FROM endpoint_comments WHERE user_id=?').run(userId);
  db.prepare('DELETE FROM chat_messages WHERE user_id=?').run(userId);
}

export async function communityRoute(
  ctx: Context,
  user: User | null,
  request: Request,
  url: URL,
  ip = '',
): Promise<Response> {
  const { pathname, searchParams } = url;
  const { method } = request;
  const { db } = ctx;

  // Endpoint comments (GET is readable by visitors for public endpoints, or by authorized members for private endpoints).
  const epComments = /^\/api\/community\/endpoints\/([^/]+)\/comments$/.exec(pathname);
  if (epComments) {
    const endpointId = epComments[1];
    const [target] = accessible(ctx, user, undefined, endpointId);
    if (!target) throw new HttpError(404, 'endpoint_not_found', 'Endpoint not found.');

    if (method === 'GET') {
      const limit = Math.min(100, Math.max(1, Number(searchParams.get('limit') || 50) || 50));
      const viewerId = user?.id ?? '';
      const rows = db.prepare(`SELECT c.id, c.user_id AS userId, u.email, u.publisher_handle AS publisherHandle,
        u.verified_publisher AS verifiedPublisher, c.body, c.created_at AS createdAt,
        (SELECT COUNT(*) FROM comment_votes v WHERE v.comment_id=c.id AND v.vote=1) AS likes,
        (SELECT COUNT(*) FROM comment_votes v WHERE v.comment_id=c.id AND v.vote=-1) AS dislikes,
        (SELECT v.vote FROM comment_votes v WHERE v.comment_id=c.id AND v.user_id=?) AS myVote
        FROM endpoint_comments c JOIN users u ON u.id=c.user_id
        WHERE c.endpoint_id=? AND u.deleted_at IS NULL
        ORDER BY c.created_at DESC LIMIT ?`).all(viewerId, endpointId, limit);
      const votes = endpointVoteCounts(ctx, endpointId, user?.id ?? null);
      return json({
        endpointId,
        model: target.model,
        owner: target.owner,
        ownerId: target.ownerId,
        verifiedPublisher: !!target.verifiedPublisher,
        visibility: target.visibility,
        ...votes,
        comments: rows.map(row => {
          const authorId = String(row.userId);
          const myVoteRaw = row.myVote == null ? 0 : Number(row.myVote);
          return {
            id: String(row.id),
            authorId,
            author: ownerDisplay(String(row.email), row.publisherHandle == null ? null : String(row.publisherHandle)),
            verifiedPublisher: !!row.verifiedPublisher,
            isOwner: authorId === target.ownerId,
            body: String(row.body),
            likes: Number(row.likes ?? 0),
            dislikes: Number(row.dislikes ?? 0),
            myVote: myVoteRaw === 1 ? 1 : myVoteRaw === -1 ? -1 : 0,
            createdAt: Number(row.createdAt),
            canDelete: !!user && (user.id === authorId || user.id === target.ownerId || (canModerate(user) && target.visibility === 'public')),
          };
        }),
      });
    }

    if (method === 'POST') {
      if (!user?.enabled) throw new HttpError(401, 'login_required', 'Sign in to comment.');
      assertNotReadOnly(ctx, user.admin);
      const body = await readJson(request);
      if (Object.keys(body).length !== 1) throw new HttpError(400, 'invalid_request', 'Provide comment text.');
      const text = cleanText(body.body, 1000, 'Comment');
      const existingCount = Number(db.prepare('SELECT COUNT(*) AS n FROM endpoint_comments WHERE endpoint_id=? AND user_id=?')
        .get(endpointId, user.id)!.n);
      if (existingCount >= 100) {
        throw new HttpError(409, 'comment_limit', 'Comment limit reached on this model.');
      }
      const id = randomUUID();
      const now = Date.now();
      db.prepare('INSERT INTO endpoint_comments(id, endpoint_id, user_id, body, created_at) VALUES(?,?,?,?,?)')
        .run(id, endpointId, user.id, text, now);
      return json({
        comment: {
          id,
          authorId: user.id,
          author: ownerDisplay(user.email, user.publisherHandle),
          verifiedPublisher: user.verifiedPublisher,
          isOwner: user.id === target.ownerId,
          body: text,
          likes: 0,
          dislikes: 0,
          myVote: 0,
          createdAt: now,
          canDelete: true,
        },
      }, 201);
    }
    throw new HttpError(404, 'not_found', 'Not found.');
  }

  // All remaining community routes require a signed-in enabled account.
  if (!user?.enabled) throw new HttpError(401, 'login_required', 'Sign in to continue.');

  // Vote (like / dislike / clear) on an endpoint.
  const epVote = /^\/api\/community\/endpoints\/([^/]+)\/vote$/.exec(pathname);
  if (epVote && method === 'POST') {
    assertNotReadOnly(ctx, user.admin);
    const endpointId = epVote[1];
    const [target] = accessible(ctx, user, undefined, endpointId);
    if (!target) throw new HttpError(404, 'endpoint_not_found', 'Endpoint not found.');
    const vote = parseVote(await readJson(request));
    if (vote === 0) {
      db.prepare('DELETE FROM endpoint_votes WHERE endpoint_id=? AND user_id=?').run(endpointId, user.id);
    } else {
      db.prepare(`INSERT INTO endpoint_votes(endpoint_id, user_id, vote, updated_at) VALUES(?,?,?,?)
        ON CONFLICT(endpoint_id, user_id) DO UPDATE SET vote=excluded.vote, updated_at=excluded.updated_at`)
        .run(endpointId, user.id, vote, Date.now());
    }
    return json({ endpointId, ...endpointVoteCounts(ctx, endpointId, user.id) });
  }

  // Vote or delete a comment.
  const commentMatch = /^\/api\/community\/comments\/([^/]+)(?:\/(vote))?$/.exec(pathname);
  if (commentMatch) {
    const [, commentId, sub] = commentMatch;
    const row = db.prepare(`SELECT c.id, c.endpoint_id AS endpointId, c.user_id AS userId, e.owner_id AS ownerId,
      e.visibility, e.model FROM endpoint_comments c JOIN endpoints e ON e.id=c.endpoint_id WHERE c.id=?`).get(commentId);
    if (!row) throw new HttpError(404, 'comment_not_found', 'Comment not found.');
    const endpointId = String(row.endpointId);
    const [target] = accessible(ctx, user, undefined, endpointId);
    if (!target) throw new HttpError(404, 'comment_not_found', 'Comment not found.');

    if (sub === 'vote' && method === 'POST') {
      assertNotReadOnly(ctx, user.admin);
      const vote = parseVote(await readJson(request));
      if (vote === 0) {
        db.prepare('DELETE FROM comment_votes WHERE comment_id=? AND user_id=?').run(commentId, user.id);
      } else {
        db.prepare(`INSERT INTO comment_votes(comment_id, user_id, vote, updated_at) VALUES(?,?,?,?)
          ON CONFLICT(comment_id, user_id) DO UPDATE SET vote=excluded.vote, updated_at=excluded.updated_at`)
          .run(commentId, user.id, vote, Date.now());
      }
      return json({ commentId, ...commentVoteCounts(ctx, commentId, user.id) });
    }
    if (!sub && method === 'DELETE') {
      assertNotReadOnly(ctx, user.admin);
      const isAuthor = String(row.userId) === user.id;
      const isEndpointOwner = String(row.ownerId) === user.id;
      const isMod = canModerate(user) && String(row.visibility) === 'public';
      if (!isAuthor && !isEndpointOwner && !isMod) {
        throw new HttpError(403, 'forbidden', 'You can only delete your own comments or comments on your endpoint.');
      }
      db.prepare('DELETE FROM endpoint_comments WHERE id=?').run(commentId);
      if (!isAuthor && isMod) {
        recordAudit(ctx, user.id, 'Comment removed by moderation', String(row.model), { commentId }, ip);
      }
      return json({ ok: true });
    }
    throw new HttpError(404, 'not_found', 'Not found.');
  }

  // Live SSE community chat stream.
  if (pathname === '/api/community/stream' && method === 'GET') {
    const channel = parseChannel(searchParams.get('channel'));
    const set = listeners(db);
    let userCount = 0;
    for (const l of set) if (l.userId === user.id) userCount++;
    if (set.size >= maxGlobalStreams || userCount >= maxStreamsPerUser) {
      throw new HttpError(429, 'stream_limit', 'Too many open chat streams.', 5);
    }
    const lastIdRaw = request.headers.get('last-event-id') ?? searchParams.get('after') ?? '0';
    const lastId = Number.isSafeInteger(Number(lastIdRaw)) && Number(lastIdRaw) > 0 ? Number(lastIdRaw) : 0;

    let listener: StreamListener | undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    let closed = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const close = () => {
          if (closed) return;
          closed = true;
          if (heartbeat) clearInterval(heartbeat);
          if (listener) set.delete(listener);
          request.signal.removeEventListener('abort', close);
          try { controller.close(); } catch {}
        };
        const send = (chunk: string) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            close();
          }
        };
        listener = { userId: user.id, channel, send, close };
        set.add(listener);
        request.signal.addEventListener('abort', close, { once: true });
        send(`event: ready\ndata: ${JSON.stringify({ channel })}\n\n`);
        if (lastId > 0) {
          const missed = queryChatMessages(ctx, channel, null, lastId, 50);
          for (const msg of missed) {
            send(`id: ${msg.id}\nevent: message\ndata: ${JSON.stringify(msg)}\n\n`);
          }
        }
        heartbeat = setInterval(() => send(': ping\n\n'), 25_000).unref();
      },
      cancel() {
        listener?.close();
      },
    });
    return new Response(stream, {
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store, no-transform',
        'x-accel-buffering': 'no',
      },
    });
  }

  // Community chat history & posting.
  if (pathname === '/api/community/chat') {
    if (method === 'GET') {
      const channel = parseChannel(searchParams.get('channel'));
      const after = Math.max(0, Number(searchParams.get('after') || 0) || 0);
      const limit = Math.min(100, Math.max(1, Number(searchParams.get('limit') || 60) || 60));
      return json({
        channels: chatChannels,
        channel,
        messages: queryChatMessages(ctx, channel, user, after, limit),
      });
    }
    if (method === 'POST') {
      assertNotReadOnly(ctx, user.admin);
      const body = await readJson(request);
      if (Object.keys(body).some(k => !['channel', 'body', 'modelRef'].includes(k))) {
        throw new HttpError(400, 'invalid_request', 'Check chat message fields.');
      }
      const channel = parseChannel(body.channel);
      const text = cleanText(body.body, 1000, 'Message');
      let modelRef: string | null = null;
      if (body.modelRef !== undefined && body.modelRef !== null && body.modelRef !== '') {
        if (typeof body.modelRef !== 'string' || body.modelRef.length > 160) {
          throw new HttpError(400, 'invalid_model_ref', 'Invalid tagged model.');
        }
        const candidate = body.modelRef.trim();
        // Only allow tagging public community endpoints or public operator models (never leak private models!).
        const pubEndpoint = accessible(ctx, user, candidate).find(e => e.visibility === 'public');
        const opModel = accessibleModels(ctx, user, candidate).find(entry => entry.model.visibility === 'public');
        if (!pubEndpoint && !opModel) {
          throw new HttpError(400, 'invalid_model_ref', 'You can only tag public models in community chat.');
        }
        modelRef = candidate;
      }
      const now = Date.now();
      const inserted = db.prepare('INSERT INTO chat_messages(channel, user_id, body, model_ref, created_at) VALUES(?,?,?,?,?) RETURNING id')
        .get(channel, user.id, text, modelRef, now)!;
      const msgId = Number(inserted.id);
      const baseMsg = {
        id: msgId,
        channel,
        authorId: user.id,
        author: ownerDisplay(user.email, user.publisherHandle),
        verifiedPublisher: user.verifiedPublisher,
        admin: user.admin,
        body: text,
        modelRef,
        likes: 0,
        dislikes: 0,
        myVote: 0,
        createdAt: now,
      };
      broadcast(ctx, channel, 'message', baseMsg, msgId);
      return json({ message: { ...baseMsg, canDelete: true } }, 201);
    }
    throw new HttpError(404, 'not_found', 'Not found.');
  }

  // Chat message vote or delete.
  const chatItem = /^\/api\/community\/chat\/(\d+)(?:\/(vote))?$/.exec(pathname);
  if (chatItem) {
    const messageId = Number(chatItem[1]);
    const sub = chatItem[2];
    const row = db.prepare('SELECT id, channel, user_id AS userId FROM chat_messages WHERE id=?').get(messageId);
    if (!row) throw new HttpError(404, 'message_not_found', 'Chat message not found.');
    const channel = String(row.channel) as ChatChannel;

    if (sub === 'vote' && method === 'POST') {
      assertNotReadOnly(ctx, user.admin);
      const vote = parseVote(await readJson(request));
      if (vote === 0) {
        db.prepare('DELETE FROM chat_votes WHERE message_id=? AND user_id=?').run(messageId, user.id);
      } else {
        db.prepare(`INSERT INTO chat_votes(message_id, user_id, vote, updated_at) VALUES(?,?,?,?)
          ON CONFLICT(message_id, user_id) DO UPDATE SET vote=excluded.vote, updated_at=excluded.updated_at`)
          .run(messageId, user.id, vote, Date.now());
      }
      const counts = chatVoteCounts(ctx, messageId, user.id);
      broadcast(ctx, channel, 'vote', { messageId, likes: counts.likes, dislikes: counts.dislikes });
      return json({ messageId, ...counts });
    }
    if (!sub && method === 'DELETE') {
      assertNotReadOnly(ctx, user.admin);
      const isAuthor = String(row.userId) === user.id;
      const isMod = canModerate(user);
      if (!isAuthor && !isMod) {
        throw new HttpError(403, 'forbidden', 'You can only delete your own chat messages.');
      }
      db.prepare('DELETE FROM chat_messages WHERE id=?').run(messageId);
      if (!isAuthor && isMod) {
        recordAudit(ctx, user.id, 'Chat message removed by moderation', `${channel}#${messageId}`, undefined, ip);
      }
      broadcast(ctx, channel, 'delete', { messageId });
      return json({ ok: true });
    }
    throw new HttpError(404, 'not_found', 'Not found.');
  }

  // Report an abusive chat message or comment to Admin Moderation.
  if (pathname === '/api/community/report' && method === 'POST') {
    const body = await readJson(request);
    if (Object.keys(body).some(k => !['kind', 'id', 'reason', 'details'].includes(k))) {
      throw new HttpError(400, 'invalid_report', 'Specify kind, id, reason, and optional details.');
    }
    const kind = body.kind;
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    const details = typeof body.details === 'string' ? body.details.trim() : '';
    if ((kind !== 'chat' && kind !== 'comment') || !reportReasons.has(reason) || details.length > 500) {
      throw new HttpError(400, 'invalid_report', 'Select a valid target and reason (details max 500 chars).');
    }
    const recent = Number(db.prepare('SELECT COUNT(*) AS n FROM abuse_reports WHERE reporter_id=? AND created_at>?')
      .get(user.id, Date.now() - 3_600_000)!.n);
    if (recent >= 10) throw new HttpError(429, 'report_limit', 'Too many reports submitted this hour. Try again later.', 3600);

    let endpointId: string | null = null;
    let label: string;
    if (kind === 'chat') {
      const msgId = Number(body.id);
      const msg = Number.isSafeInteger(msgId) && db.prepare('SELECT id, channel FROM chat_messages WHERE id=?').get(msgId);
      if (!msg) throw new HttpError(404, 'message_not_found', 'Chat message not found.');
      label = `chat:${msg.channel}#${msg.id}`;
    } else {
      const cid = typeof body.id === 'string' ? body.id : '';
      const row = db.prepare('SELECT id, endpoint_id AS endpointId FROM endpoint_comments WHERE id=?').get(cid);
      if (!row) throw new HttpError(404, 'comment_not_found', 'Comment not found.');
      const [target] = accessible(ctx, user, undefined, String(row.endpointId));
      if (!target) throw new HttpError(404, 'comment_not_found', 'Comment not found.');
      endpointId = target.id;
      label = `comment:${target.model}#${cid.slice(0, 8)}`;
    }
    const id = randomUUID();
    db.prepare(`INSERT INTO abuse_reports(id, reporter_id, endpoint_id, model, reason, details, status, created_at)
      VALUES(?,?,?,?,?,?,'open',?)`).run(id, user.id, endpointId, label, reason, details, Date.now());
    recordAudit(ctx, user.id, 'Community content reported', label, { reason, reportId: id }, ip);
    return json({ id, status: 'open' }, 201);
  }

  throw new HttpError(404, 'not_found', 'Community route not found.');
}
