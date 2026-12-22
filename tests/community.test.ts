import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { test, type TestContext } from 'node:test';
import { closeAgentRelay } from '../src/agents.ts';
import { issueLoginCode } from '../src/auth.ts';
import { closeCommunityStreams } from '../src/community.ts';
import { createContext } from '../src/context.ts';
import { setEmergencyControls } from '../src/emergency.ts';
import { totpCode } from '../src/mfa.ts';
import { closeRelay } from '../src/relay.ts';
import { createHttpServer } from '../src/server.ts';
import { createUser } from '../src/users.ts';

async function listenServer(t: TestContext, server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  t.after(async () => {
    closeRelay(server);
    closeAgentRelay(server);
    const done = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await done;
  });
  return `http://127.0.0.1:${port}`;
}

async function setup(t: TestContext) {
  const ctx = createContext({ DB_PATH: ':memory:', DISABLE_SIGNUP_RATE_LIMIT: 'true' });
  t.after(() => {
    closeCommunityStreams(ctx);
    ctx.db.close();
  });
  const server = createHttpServer(ctx);
  const origin = await listenServer(t, server);
  ctx.origin = origin;
  const call = (cookie: string, path: string, method = 'GET', body?: unknown, extra: Record<string, string> = {}) =>
    fetch(origin + path, {
      method,
      headers: {
        origin,
        ...(cookie ? { cookie } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...extra,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  async function signup(handle: string) {
    const res = await call('', '/auth/signup', 'POST', { handle, password: 'community-long-passphrase' });
    assert.equal(res.status, 200);
    return res.headers.getSetCookie()[0].split(';')[0];
  }
  return { ctx, origin, call, signup };
}

test('endpoint likes, dislikes, comments, comment votes and strict private endpoint isolation', async t => {
  const { ctx, call, signup } = await setup(t);
  const oauthHost = createUser(ctx, 'host.secret@personal.example');
  const hostCookie = (await call('', '/auth/code', 'POST', { code: issueLoginCode(ctx, oauthHost.id) }))
    .headers.getSetCookie()[0].split(';')[0];
  const alice = await signup('alice');
  const bob = await signup('bob');
  const adminUser = createUser(ctx, 'mod@example.test', true);
  let adminCookie = (await call('', '/auth/code', 'POST', { code: issueLoginCode(ctx, adminUser.id) }))
    .headers.getSetCookie()[0].split(';')[0];

  const { endpoint: pubEp } = await (await call(hostCookie, '/api/fleet/endpoints', 'POST', {
    model: 'rig/qwen3-8b', upstream: 'Qwen/Qwen3-8B', profile: 'qwen', context: 8192, visibility: 'public', enabled: true,
  })).json();
  const { endpoint: privEp } = await (await call(hostCookie, '/api/fleet/endpoints', 'POST', {
    model: 'rig/secret-only', upstream: 'Qwen/Qwen3-8B', profile: 'qwen', context: 8192, visibility: 'private', enabled: true,
  })).json();

  // Visitors can read public endpoint comments, but CANNOT read/vote/comment on private endpoints (nor can admins!).
  assert.equal((await call('', `/api/community/endpoints/${pubEp.id}/comments`)).status, 200);
  assert.equal((await call('', `/api/community/endpoints/${privEp.id}/comments`)).status, 404);
  assert.equal((await call(alice, `/api/community/endpoints/${privEp.id}/comments`)).status, 404);
  assert.equal((await call(alice, `/api/community/endpoints/${privEp.id}/vote`, 'POST', { vote: 1 })).status, 404);
  assert.equal((await call(adminCookie, `/api/community/endpoints/${privEp.id}/comments`)).status, 404);

  // Like, switch to dislike, and verify catalog aggregates.
  const like1 = await (await call(alice, `/api/community/endpoints/${pubEp.id}/vote`, 'POST', { vote: 1 })).json();
  assert.deepEqual({ likes: like1.likes, dislikes: like1.dislikes, myVote: like1.myVote }, { likes: 1, dislikes: 0, myVote: 1 });
  const dislike1 = await (await call(bob, `/api/community/endpoints/${pubEp.id}/vote`, 'POST', { vote: -1 })).json();
  assert.deepEqual({ likes: dislike1.likes, dislikes: dislike1.dislikes, myVote: dislike1.myVote }, { likes: 1, dislikes: 1, myVote: -1 });
  const cleared = await (await call(bob, `/api/community/endpoints/${pubEp.id}/vote`, 'POST', { vote: 0 })).json();
  assert.deepEqual({ likes: cleared.likes, dislikes: cleared.dislikes, myVote: cleared.myVote }, { likes: 1, dislikes: 0, myVote: 0 });

  // Commenting works, never exposes OAuth personal email, and supports per-comment votes.
  const hostComment = await (await call(hostCookie, `/api/community/endpoints/${pubEp.id}/comments`, 'POST', {
    body: 'Running on RTX 5090, ~140 tok/s!',
  })).json();
  assert.equal(hostComment.comment.isOwner, true);
  assert.ok(!hostComment.comment.author.includes('host.secret@personal.example'));
  assert.match(hostComment.comment.author, /^@member-[0-9a-f]{8}$/);

  const aliceComment = await (await call(alice, `/api/community/endpoints/${pubEp.id}/comments`, 'POST', {
    body: 'Super fast, thanks for sharing!',
  })).json();
  assert.equal(aliceComment.comment.author, '@alice');

  const cVote = await (await call(bob, `/api/community/comments/${aliceComment.comment.id}/vote`, 'POST', { vote: 1 })).json();
  assert.equal(cVote.likes, 1);

  // Catalog reflects live likes, dislikes, commentCount, and viewer myVote.
  const aliceSite = await (await call(alice, '/api/site')).json();
  const entry = aliceSite.catalog.find((c: { id: string }) => c.id === pubEp.id);
  assert.equal(entry.likes, 1);
  assert.equal(entry.dislikes, 0);
  assert.equal(entry.commentCount, 2);
  assert.equal(entry.myVote, 1);

  // Bob cannot delete Alice's comment; non-MFA admin cannot moderate either; Alice can delete her own.
  assert.equal((await call(bob, `/api/community/comments/${aliceComment.comment.id}`, 'DELETE')).status, 403);
  assert.equal((await call(adminCookie, `/api/community/comments/${aliceComment.comment.id}`, 'DELETE')).status, 403);
  assert.equal((await call(alice, `/api/community/comments/${aliceComment.comment.id}`, 'DELETE')).status, 200);

  // Inviting Alice to the private endpoint grants comment/vote access; revoking removes it immediately.
  assert.equal((await call(hostCookie, `/api/fleet/endpoints/${privEp.id}/access`, 'POST', { account: '@alice' })).status, 200);
  assert.equal((await call(alice, `/api/community/endpoints/${privEp.id}/vote`, 'POST', { vote: 1 })).status, 200);
  const aliceId = (await (await call(alice, '/api/app/me')).json()).user.id;
  assert.equal((await call(hostCookie, `/api/fleet/endpoints/${privEp.id}/access/${aliceId}`, 'DELETE')).status, 200);
  assert.equal((await call(alice, `/api/community/endpoints/${privEp.id}/comments`)).status, 404);
});

test('live community chat SSE, model tagging, reactions, reporting, moderation, and account deletion cleanup', { timeout: 15_000 }, async t => {
  const { ctx, origin, call, signup } = await setup(t);
  const alice = await signup('alice');
  const bob = await signup('bob');
  const adminUser = createUser(ctx, 'boss@example.test', true);
  let adminCookie = (await call('', '/auth/code', 'POST', { code: issueLoginCode(ctx, adminUser.id) }))
    .headers.getSetCookie()[0].split(';')[0];
  const { secret } = await (await call(adminCookie, '/api/app/mfa/enroll', 'POST', {})).json();
  adminCookie = (await call(adminCookie, '/api/app/mfa/confirm', 'POST', { code: totpCode(secret) }))
    .headers.getSetCookie()[0].split(';')[0];

  await call(alice, '/api/fleet/endpoints', 'POST', {
    model: 'alice/llama', upstream: 'org/llama', profile: 'openai', context: 4096, visibility: 'public', enabled: true,
  });
  await call(alice, '/api/fleet/endpoints', 'POST', {
    model: 'alice/hidden', upstream: 'org/hidden', profile: 'openai', context: 4096, visibility: 'private', enabled: true,
  });

  // Cannot tag a private model in public community chat.
  assert.equal((await call(alice, '/api/community/chat', 'POST', {
    channel: 'gpu-share', body: 'Check this out', modelRef: 'alice/hidden',
  })).status, 400);

  // Open live SSE stream as Bob on #gpu-share.
  const sseAbort = new AbortController();
  t.after(() => sseAbort.abort());
  const streamRes = await fetch(origin + '/api/community/stream?channel=gpu-share', {
    headers: { cookie: bob },
    signal: sseAbort.signal,
  });
  assert.equal(streamRes.status, 200);
  const reader = streamRes.body!.pipeThrough(new TextDecoderStream()).getReader();

  async function nextSseEvent(expectedEvent: string) {
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      assert.ok(!done, 'SSE stream closed early');
      buf += value;
      const parts = buf.split('\n\n');
      buf = parts.pop() ?? '';
      for (const block of parts) {
        if (!block.trim() || block.startsWith(':')) continue;
        const ev = block.match(/^event:\s*(.+)$/m)?.[1];
        const data = block.match(/^data:\s*(.+)$/m)?.[1];
        if (ev === expectedEvent && data) return JSON.parse(data);
      }
    }
  }

  const ready = await nextSseEvent('ready');
  assert.equal(ready.channel, 'gpu-share');

  // Alice posts a message with her public model tagged; Bob receives it live over SSE!
  const posted = await call(alice, '/api/community/chat', 'POST', {
    channel: 'gpu-share', body: 'Spinning up my GPU for everyone!', modelRef: 'alice/llama',
  });
  assert.equal(posted.status, 201);
  const { message } = await posted.json();
  assert.equal(message.modelRef, 'alice/llama');

  const liveMsg = await nextSseEvent('message');
  assert.equal(liveMsg.id, message.id);
  assert.equal(liveMsg.author, '@alice');
  assert.equal(liveMsg.modelRef, 'alice/llama');

  // Bob likes Alice's message; SSE emits live vote update!
  const voted = await call(bob, `/api/community/chat/${message.id}/vote`, 'POST', { vote: 1 });
  assert.equal(voted.status, 200);
  const liveVote = await nextSseEvent('vote');
  assert.deepEqual(liveVote, { messageId: message.id, likes: 1, dislikes: 0 });

  // Bob reports Alice's message; appears in Admin > Moderation reports!
  const rep = await call(bob, '/api/community/report', 'POST', {
    kind: 'chat', id: message.id, reason: 'spam', details: 'Testing moderation queue.',
  });
  assert.equal(rep.status, 201);
  const reports = await (await call(adminCookie, '/api/admin/reports')).json();
  assert.ok(reports.reports.some((r: { model: string }) => r.model === `chat:gpu-share#${message.id}`));

  // MFA-verified admin deletes message -> SSE broadcasts delete + audit log recorded!
  assert.equal((await call(adminCookie, `/api/community/chat/${message.id}`, 'DELETE')).status, 200);
  const liveDel = await nextSseEvent('delete');
  assert.deepEqual(liveDel, { messageId: message.id });
  assert.ok(ctx.db.prepare("SELECT 1 FROM security_events WHERE action='Chat message removed by moderation'").get());

  // Read-only mode blocks member chat posting.
  setEmergencyControls(ctx, { inferencePaused: false, communityPaused: false, readOnlyMode: true, reason: 'Maintenance' });
  assert.equal((await call(alice, '/api/community/chat', 'POST', { channel: 'lounge', body: 'Blocked' })).status, 503);
  setEmergencyControls(ctx, { inferencePaused: false, communityPaused: false, readOnlyMode: false, reason: '' });

  // Account deletion cleans up all user chat messages cleanly.
  const msg2 = await (await call(alice, '/api/community/chat', 'POST', { channel: 'lounge', body: 'Goodbye!' })).json();
  assert.ok(msg2.message.id);
  assert.equal((await call(alice, '/api/app/account', 'DELETE', { confirm: 'DELETE' })).status, 200);
  const afterDel = await (await call(bob, '/api/community/chat?channel=lounge')).json();
  assert.equal(afterDel.messages.length, 0);

  sseAbort.abort();
});
