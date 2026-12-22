import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { WebSocket, WebSocketServer } from 'ws';
import { recordAudit } from './audit.ts';
import { assertNotReadOnly, getEmergencyControls } from './emergency.ts';
import { owned } from './endpoints.ts';
import { HttpError, isObject, json, readJson } from './http.ts';
import type { Context, User, Worker, WorkerLocalPolicy } from './types.ts';

export function initRelay(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workers (
      id TEXT PRIMARY KEY, endpoint_id TEXT NOT NULL REFERENCES endpoints(id) ON DELETE RESTRICT,
      name TEXT NOT NULL, capacity INTEGER NOT NULL CHECK(capacity BETWEEN 1 AND 64),
      draining INTEGER NOT NULL DEFAULT 0, digest TEXT UNIQUE, created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS endpoint_workers ON workers(endpoint_id);
  `);
}

// One authenticated connection per worker. A job belongs to that exact socket,
// not just the worker ID: delayed frames cannot cross reconnects or rotations.
type Peer = {
  socket: WebSocket;
  id: string;
  endpointId: string;
  ownerId: string;
  ip: string;
  connectorVersion: string;
  verifiedModel: boolean;
  localPolicy: WorkerLocalPolicy | null;
  jobs: Map<string, Job>;
  disconnect: (code?: number) => void;
};
type Job = {
  resolve: (response: Response) => void;
  reject: (error: HttpError) => void;
  stream?: ReadableStreamDefaultController<Uint8Array>;
  cancel: () => void;
  cancelling?: NodeJS.Timeout;
  signal?: AbortSignal | null;
  credit: number;
};
const connections = new WeakMap<DatabaseSync, Map<string, Peer>>();
const listeners = new WeakMap<Server, WebSocketServer>();
const maxChunk = 64 * 1024;
const windowSize = 8;
const maxBuffered = 32 * 1024 * 1024;
const idLength = 36;
const maxGlobalWorkers = 2048;
const maxWorkersPerIp = 64;

function digest(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function actor(ctx: Context, user: User) {
  const row = ctx.db.prepare('SELECT admin,enabled,deleted_at FROM users WHERE id=?').get(user.id);
  if (!row?.enabled || row.deleted_at != null) throw new HttpError(403, 'account_disabled', 'Account access is disabled.');
  return { ...user, admin: !!row.admin };
}

const workerQuery = `SELECT w.id, w.endpoint_id AS endpointId, e.owner_id AS ownerId, w.name, w.capacity,
  w.draining, w.created_at AS createdAt FROM workers w JOIN endpoints e ON e.id=w.endpoint_id`;

function describe(ctx: Context, row: Record<string, unknown>): Worker {
  const id = String(row.id);
  const peer = connections.get(ctx.db)?.get(id);
  const online = peer?.socket.readyState === WebSocket.OPEN;
  return {
    id, endpointId: String(row.endpointId), ownerId: String(row.ownerId), name: String(row.name),
    capacity: Number(row.capacity), draining: !!row.draining, createdAt: Number(row.createdAt),
    online, active: peer?.jobs.size ?? 0,
    ...(online && peer ? {
      connectorVersion: peer.connectorVersion,
      verifiedModel: peer.verifiedModel,
      localPolicy: peer.localPolicy,
    } : {}),
  };
}

// Strict owner-only access. Administrators cannot manage, rotate, or hijack another user's workers.
function workerById(ctx: Context, user: User, id: string) {
  actor(ctx, user);
  const row = ctx.db.prepare(workerQuery + ' WHERE w.id=? AND e.owner_id=?').get(id, user.id);
  if (!row) throw new HttpError(404, 'worker_not_found', 'Worker not found.');
  return describe(ctx, row);
}

export function workers(ctx: Context, user: User): Worker[] {
  actor(ctx, user);
  return ctx.db.prepare(workerQuery + ' WHERE e.owner_id=? ORDER BY w.created_at DESC,w.id')
    .all(user.id).map(row => describe(ctx, row));
}

function effectiveCapacity(dbCapacity: number, peer: Peer): number {
  const local = peer.localPolicy?.maxConcurrency;
  return local ? Math.min(dbCapacity, local) : dbCapacity;
}

export function relayStats(ctx: Context, endpointId: string) {
  const totals = { online: 0, active: 0, available: 0 };
  const peers = connections.get(ctx.db);
  if (!peers?.size) return totals;
  const rows = ctx.db.prepare(`SELECT w.id,w.capacity,w.draining,e.enabled,e.suspended,e.owner_id FROM workers w
    JOIN endpoints e ON e.id=w.endpoint_id JOIN users u ON u.id=e.owner_id WHERE w.endpoint_id=? AND u.enabled=1 AND u.deleted_at IS NULL`);
  for (const row of rows.iterate(endpointId)) {
    const peer = peers.get(String(row.id));
    if (!peer || peer.ownerId !== row.owner_id || peer.socket.readyState !== WebSocket.OPEN) continue;
    totals.online++;
    totals.active += peer.jobs.size;
    if (row.enabled && !row.suspended && !row.draining) {
      totals.available += Math.max(0, effectiveCapacity(Number(row.capacity), peer) - peer.jobs.size);
    }
  }
  return totals;
}

function capacityLimit(value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 64) {
    throw new HttpError(400, 'invalid_capacity', 'Capacity must be an integer from 1 to 64.');
  }
}

export function issueWorker(ctx: Context, user: User, endpointId: string, name: string, capacity: number) {
  const endpoint = owned(ctx, actor(ctx, user), endpointId);
  if (typeof name !== 'string' || !name.trim() || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) {
    throw new HttpError(400, 'invalid_name', 'Enter a worker name of 1 to 80 characters.');
  }
  capacityLimit(capacity);
  const count = ctx.db.prepare(`SELECT COUNT(*) AS n FROM workers w JOIN endpoints e ON e.id=w.endpoint_id
    WHERE e.owner_id=?`).get(endpoint.ownerId)!;
  if (Number(count.n) >= 256) throw new HttpError(409, 'worker_limit', 'Revoke an existing worker first.');
  const id = randomUUID();
  const token = 'yw_' + randomBytes(32).toString('base64url');
  ctx.db.prepare('INSERT INTO workers(id,endpoint_id,name,capacity,digest,created_at) VALUES(?,?,?,?,?,?)')
    .run(id, endpointId, name.trim(), capacity, digest(token), Date.now());
  recordAudit(ctx, user.id, 'Worker created', id, { endpointId });
  return { worker: workerById(ctx, user, id), token };
}

export function drainWorker(ctx: Context, user: User, id: string, drain: boolean) {
  workerById(ctx, user, id);
  ctx.db.prepare('UPDATE workers SET draining=? WHERE id=?').run(+drain, id);
  recordAudit(ctx, user.id, drain ? 'Worker draining' : 'Worker resumed', id);
}

export function removeWorker(ctx: Context, user: User, id: string) {
  const worker = workerById(ctx, user, id);
  if (!worker.draining || worker.active) {
    throw new HttpError(409, 'worker_in_use', 'Drain this worker and wait for all active requests before revoking it.');
  }
  ctx.db.prepare('DELETE FROM workers WHERE id=?').run(id);
  connections.get(ctx.db)?.get(id)?.disconnect(4001);
  recordAudit(ctx, user.id, 'Worker revoked', id);
}

export function disconnectOwner(ctx: Context, userId: string) {
  ctx.db.prepare('UPDATE workers SET digest=NULL WHERE endpoint_id IN (SELECT id FROM endpoints WHERE owner_id=?)').run(userId);
  const peers = connections.get(ctx.db);
  if (peers) for (const peer of peers.values()) if (peer.ownerId === userId) peer.disconnect(4001);
}

export function disconnectEndpoint(ctx: Context, endpointId: string) {
  const peers = connections.get(ctx.db);
  if (peers) for (const peer of peers.values()) if (peer.endpointId === endpointId) peer.disconnect(4003);
}

export function disconnectAllCommunity(ctx: Context) {
  const peers = connections.get(ctx.db);
  if (peers) for (const peer of peers.values()) peer.disconnect(4008);
}

export async function relayRoute(ctx: Context, user: User, request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);
  const { method } = request;
  if (method !== 'GET') assertNotReadOnly(ctx, user.admin);
  const invalid = new HttpError(400, 'invalid_request', 'Check the supplied worker fields.');
  if (pathname === '/api/fleet/workers') {
    if (method === 'GET') return json({ workers: workers(ctx, user) });
    if (method === 'POST') {
      const body = await readJson(request);
      if (Object.keys(body).length !== 3 || typeof body.endpointId !== 'string' || typeof body.name !== 'string') throw invalid;
      capacityLimit(body.capacity);
      return json(issueWorker(ctx, user, body.endpointId, body.name, body.capacity), 201);
    }
  }
  const match = /^\/api\/fleet\/workers\/([^/]+)(\/rotate)?$/.exec(pathname);
  if (match) {
    const id = match[1];
    if (method === 'POST' && match[2]) {
      workerById(ctx, user, id);
      const token = 'yw_' + randomBytes(32).toString('base64url');
      ctx.db.prepare('UPDATE workers SET digest=? WHERE id=?').run(digest(token), id);
      connections.get(ctx.db)?.get(id)?.disconnect(4001);
      recordAudit(ctx, user.id, 'Worker token rotated', id);
      return json({ worker: workerById(ctx, user, id), token });
    }
    if (method === 'DELETE' && !match[2]) {
      removeWorker(ctx, user, id);
      return json({ ok: true });
    }
    if (method === 'PATCH' && !match[2]) {
      const body = await readJson(request);
      if (Object.keys(body).length !== 1) throw invalid;
      if (typeof body.draining === 'boolean') {
        drainWorker(ctx, user, id, body.draining);
      } else {
        capacityLimit(body.capacity);
        workerById(ctx, user, id);
        ctx.db.prepare('UPDATE workers SET capacity=? WHERE id=?').run(body.capacity, id);
        recordAudit(ctx, user.id, 'Worker capacity changed', id);
      }
      return json({ worker: workerById(ctx, user, id) });
    }
  }
  throw new HttpError(404, 'not_found', 'Not found.');
}

function parseLocalPolicy(raw: unknown): WorkerLocalPolicy | null {
  if (!isObject(raw)) return null;
  const int = (v: unknown, min: number, max: number, fallback: number) =>
    typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : fallback;
  return {
    maxConcurrency: int(raw.maxConcurrency, 1, 64, 4),
    maxRequestBytes: int(raw.maxRequestBytes, 1024, 21_000_000, 4 * 1024 * 1024),
    maxTokens: typeof raw.maxTokens === 'number' && Number.isInteger(raw.maxTokens) && raw.maxTokens >= 1 ? raw.maxTokens : null,
    maxRpm: int(raw.maxRpm, 1, 100_000, 120),
    requestTimeoutMs: int(raw.requestTimeoutMs, 1000, 3_600_000, 300_000),
    allowTools: raw.allowTools !== false,
    allowImages: raw.allowImages !== false,
    pinnedModel: typeof raw.pinnedModel === 'string' && raw.pinnedModel.length <= 160 ? raw.pinnedModel : null,
  };
}

function failed() {
  return new HttpError(502, 'worker_failure', 'The worker did not return a valid completion.');
}

function finish(peer: Peer, id: string, job: Job, error?: HttpError) {
  peer.jobs.delete(id);
  job.signal?.removeEventListener('abort', job.cancel);
  clearTimeout(job.cancelling);
  if (job.cancelling) return;
  if (error) {
    if (job.stream) job.stream.error(error);
    else job.reject(error);
  } else job.stream?.close();
}

function send(peer: Peer, frame: string) {
  if (peer.socket.readyState !== WebSocket.OPEN || peer.socket.bufferedAmount > maxBuffered) return peer.disconnect();
  peer.socket.send(frame, error => { if (error) peer.disconnect(); });
}

function response(peer: Peer, frame: Record<string, unknown>) {
  const { type, id, status, sse } = frame;
  if (typeof id !== 'string') return peer.disconnect();
  const job = peer.jobs.get(id);
  if (!job) return;
  if (type === 'end' || type === 'error') {
    if (job.cancelling) return finish(peer, id, job);
    if (type === 'end' && job.stream) return finish(peer, id, job);
    if (type === 'error' && !job.stream && typeof status === 'number' && [400, 408, 413, 422, 429, 504].includes(status)) {
      job.resolve(new Response(null, { status }));
      return finish(peer, id, job);
    }
    return finish(peer, id, job, failed());
  }
  if (job.cancelling) return;
  if (type !== 'start' || job.stream || typeof sse !== 'boolean') return peer.disconnect();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { job.stream = controller; },
    pull() {
      // Refill only when a downstream read leaves the queue empty. Even a
      // stalled client can hold at most one window of worker frames.
      if (job.cancelling || !peer.jobs.has(id) || job.credit > windowSize / 2) return;
      const count = windowSize - job.credit;
      job.credit += count;
      send(peer, JSON.stringify({ type: 'credit', id, count }));
    },
    cancel: job.cancel,
  });
  job.resolve(new Response(stream, { headers: { 'content-type': sse ? 'text/event-stream' : 'application/json' } }));
}

function chunk(peer: Peer, bytes: Buffer) {
  if (bytes.length <= idLength) return peer.disconnect();
  const id = bytes.toString('latin1', 0, idLength);
  const job = peer.jobs.get(id);
  if (!job || job.cancelling) return;
  if (!job.stream || !job.credit) return peer.disconnect();
  job.credit--;
  job.stream.enqueue(bytes.subarray(idLength));
}

export function attachRelay(ctx: Context, server: Server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: maxChunk + idLength, perMessageDeflate: false });
  listeners.set(server, wss);
  const peers = connections.get(ctx.db) ?? new Map<string, Peer>();
  connections.set(ctx.db, peers);
  let pairing = 0;
  let attemptMinute = 0;
  const connectAttempts = new Map<string, number>();

  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/connect') return;
    const host = new URL(ctx.origin).host;
    const origin = req.headers.origin;
    const ip = (ctx.env.TRUST_PROXY === 'true' && typeof req.headers['x-real-ip'] === 'string' && req.headers['x-real-ip'])
      || req.socket.remoteAddress || 'local';
    const minute = Math.floor(Date.now() / 60_000);
    if (minute !== attemptMinute) {
      attemptMinute = minute;
      connectAttempts.clear();
    }
    const count = connectAttempts.get(ip) ?? 0;
    connectAttempts.set(ip, count + 1);
    let ipPeers = 0;
    for (const p of peers.values()) if (p.ip === ip) ipPeers++;
    if (req.headers.host !== host || (origin && origin !== 'null' && origin !== ctx.origin)
      || pairing >= 128 || peers.size >= maxGlobalWorkers || ipPeers >= maxWorkersPerIp
      || count >= 60 || !listeners.has(server)) return socket.destroy();

    wss.handleUpgrade(req, socket, head, ws => {
      pairing++;
      let peer: Peer | undefined;
      let closed = false;
      let alive = true;
      const auth = setTimeout(disconnect, 5_000).unref();
      const heartbeat = setInterval(() => {
        if (!peer || !alive) return disconnect();
        alive = false;
        send(peer, '{"type":"ping"}');
      }, 20_000).unref();

      function disconnect(code?: number) {
        if (closed) return;
        closed = true;
        clearTimeout(auth);
        clearInterval(heartbeat);
        if (peer) {
          peers.delete(peer.id);
          for (const [id, job] of peer.jobs) finish(peer, id, job, failed());
        } else pairing--;
        if (code && ws.readyState === WebSocket.OPEN) {
          ws.close(code);
          const force = setTimeout(() => ws.terminate(), 2_000).unref();
          ws.once('close', () => clearTimeout(force));
        } else ws.terminate();
      }

      ws.on('error', () => disconnect());
      ws.on('close', () => disconnect());
      ws.on('message', (data, binary) => {
        if (closed) return;
        if (!Buffer.isBuffer(data)) return disconnect();
        if (binary) return peer ? chunk(peer, data) : disconnect();
        if (data.length > 4096) return disconnect();
        let frame: unknown;
        try { frame = JSON.parse(data.toString()); } catch { return disconnect(); }
        if (!isObject(frame)) return disconnect();
        if (peer) {
          if (frame.type === 'pong') alive = true;
          else response(peer, frame);
          return;
        }
        if (frame.type !== 'pair' || typeof frame.token !== 'string' || !/^yw_[\w-]{43}$/.test(frame.token)) {
          return disconnect(4001);
        }
        if (getEmergencyControls(ctx).communityPaused) {
          return disconnect(4008);
        }
        const row = ctx.db.prepare(`SELECT w.id,w.endpoint_id,e.owner_id,e.upstream,e.model,e.suspended
          FROM workers w JOIN endpoints e ON e.id=w.endpoint_id
          JOIN users u ON u.id=e.owner_id WHERE w.digest=? AND u.enabled=1 AND u.deleted_at IS NULL`).get(digest(frame.token));
        if (!row) {
          recordAudit(ctx, null, 'Worker pairing rejected', 'worker', { reason: 'invalid_token' }, ip);
          return disconnect(4001);
        }
        if (row.suspended) {
          recordAudit(ctx, String(row.owner_id), 'Worker pairing blocked (suspended)', String(row.model), undefined, ip);
          return disconnect(4003);
        }
        const upstream = String(row.upstream);
        const declaredModel = typeof frame.declaredModel === 'string' ? frame.declaredModel : undefined;
        const upstreamModels = Array.isArray(frame.upstreamModels)
          ? frame.upstreamModels.filter((m): m is string => typeof m === 'string') : undefined;
        if (declaredModel !== undefined && declaredModel !== upstream) {
          recordAudit(ctx, String(row.owner_id), 'Worker model mismatch rejected', String(row.model),
            { expected: upstream, declared: declaredModel }, ip);
          return disconnect(4003);
        }
        if (upstreamModels && upstreamModels.length > 0 && !upstreamModels.includes(upstream)) {
          recordAudit(ctx, String(row.owner_id), 'Worker upstream catalog mismatch', String(row.model),
            { expected: upstream }, ip);
          return disconnect(4003);
        }
        const id = String(row.id);
        if (peers.has(id)) return disconnect(4009);
        pairing--;
        clearTimeout(auth);
        const connectorVersion = typeof frame.version === 'string' && /^[\w.-]{1,32}$/.test(frame.version) ? frame.version : 'legacy';
        const verifiedModel = declaredModel === upstream || (!!upstreamModels && upstreamModels.includes(upstream));
        const localPolicy = parseLocalPolicy(frame.policy);
        peer = {
          socket: ws, id, endpointId: String(row.endpoint_id), ownerId: String(row.owner_id),
          ip, connectorVersion, verifiedModel, localPolicy, jobs: new Map(), disconnect,
        };
        peers.set(id, peer);
        send(peer, JSON.stringify({ type: 'paired', model: upstream }));
      });
    });
  });
}

export function closeRelay(server: Server) {
  const wss = listeners.get(server);
  if (!wss) return;
  listeners.delete(server);
  for (const ws of wss.clients) ws.terminate();
  wss.close();
}

function select(ctx: Context, endpointId: string, size: number) {
  const peers = connections.get(ctx.db);
  let selected: Peer | undefined;
  let best = Infinity;
  let weight = 0;
  let online = false;
  let rejectedByPolicy = false;
  const candidates = ctx.db.prepare(`SELECT w.id,w.capacity,e.owner_id FROM workers w JOIN endpoints e ON e.id=w.endpoint_id
    JOIN users u ON u.id=e.owner_id WHERE w.endpoint_id=? AND w.draining=0 AND e.enabled=1 AND e.suspended=0
    AND u.enabled=1 AND u.deleted_at IS NULL`).all(endpointId);
  for (const row of candidates) {
    const peer = peers?.get(String(row.id));
    if (!peer || peer.ownerId !== row.owner_id || peer.socket.readyState !== WebSocket.OPEN) continue;
    online = true;
    if (peer.localPolicy && size > peer.localPolicy.maxRequestBytes) {
      rejectedByPolicy = true;
      continue;
    }
    const capacity = effectiveCapacity(Number(row.capacity), peer);
    const load = peer.jobs.size / capacity;
    if (load >= 1 || load > best || peer.socket.bufferedAmount + size > maxBuffered) continue;
    // Least utilized first, weighted reservoir sampling for equal loads.
    if (load < best) weight = 0;
    weight += capacity;
    if (load < best || Math.random() * weight < capacity) selected = peer;
    best = load;
  }
  if (selected) return selected;
  if (rejectedByPolicy && !selected) {
    throw new HttpError(413, 'worker_policy_limit', 'Request exceeds the connected worker local size policy.');
  }
  if (online) throw new HttpError(429, 'workers_busy', 'All available workers are busy.', 1);
  throw new HttpError(503, 'workers_unavailable', 'No workers are available for this endpoint.');
}

export async function relayFetch(ctx: Context, endpointId: string, init: RequestInit): Promise<Response> {
  if (getEmergencyControls(ctx).communityPaused) {
    throw new HttpError(503, 'community_paused', 'Community inference is temporarily paused by the operator.');
  }
  const { body, signal } = init;
  const aborted = () => new HttpError(499, 'request_cancelled', 'Request cancelled.');
  if (signal?.aborted) throw aborted();
  if (init.method !== 'POST' || typeof body !== 'string') throw new HttpError(400, 'invalid_request', 'Expected chat JSON.');
  const size = Buffer.byteLength(body);
  if (size > 21_000_000) throw new HttpError(413, 'body_too_large', 'Request body too large.');
  const peer = select(ctx, endpointId, size + idLength + 1);
  const id = randomUUID();
  const { resolve, reject, promise } = Promise.withResolvers<Response>();
  function cancel() {
    if (job.cancelling || !peer.jobs.has(id)) return;
    // Do not release admission until the worker confirms its fetch stopped.
    job.cancelling = setTimeout(() => peer.disconnect(), 10_000).unref();
    if (job.stream) job.stream.error(aborted());
    else reject(aborted());
    send(peer, JSON.stringify({ type: 'cancel', id }));
  }
  const job: Job = { resolve, reject, cancel, signal, credit: 0 };
  peer.jobs.set(id, job);
  signal?.addEventListener('abort', cancel, { once: true });
  // A fixed-width prefix leaves the already validated JSON intact. Request
  // headers, requester credentials and arbitrary URLs never cross this link.
  send(peer, '@' + id + body);
  return promise;
}
