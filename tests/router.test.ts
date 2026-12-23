import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { issueLoginCode } from '../src/auth.ts';
import { createContext } from '../src/context.ts';
import { totpCode } from '../src/mfa.ts';
import { setModel } from '../src/models.ts';
import { listQuotaProfiles } from '../src/quotas.ts';
import { createRouter, errorResponse } from '../src/router.ts';
import { createHttpServer } from '../src/server.ts';
import { createUser, issueKey } from '../src/users.ts';

const model = {
  id: 'public/model', upstream: 'engine', profile: 'openai', provider: 'local',
  context: 65536, enabled: true,
};
const chat = { model: model.id, messages: [{ role: 'user', content: 'test prompt' }] };
const endpoint = '/v1/chat/completions';
function upstream() {
  return Response.json({ id: 'reply', model: model.upstream, object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content: 'answer' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 20, prompt_tokens_details: { cached_tokens: 6 }, completion_tokens: 3, total_tokens: 23 } });
}

function fixture(t: TestContext, db = ':memory:') {
  const calls: Request[] = [];
  const ctx = createContext({ DB_PATH: db }, async (url, init) => {
    calls.push(new Request(url, init));
    return upstream();
  });
  t.after(() => ctx.db.close());
  const route = createRouter(ctx);
  const api = (key: string, path: string, body?: unknown) => route(new Request(ctx.origin + path, {
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    method: body ? 'POST' : 'GET', body: JSON.stringify(body),
  }), '127.0.0.1').catch(errorResponse);
  return { ctx, calls, api };
}

test('identical work has identical dispatch and actual accounting across accounts and keys', async t => {
  const { ctx, calls, api } = fixture(t);
  setModel(ctx, model);
  const first = createUser(ctx, 'one@example.test');
  const second = createUser(ctx, 'two@example.test');
  const keys = [first, second].map(u => issueKey(ctx, u.id, 'client').secret);
  for (const key of keys) {
    const response = await api(key, endpoint, { ...chat, max_completion_tokens: 100 });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).model, model.id);
    const { usage } = await (await api(key, '/v1/usage')).json();
    assert.deepEqual(usage.day.project, { requests: 1, inputTokens: 14, cacheHitTokens: 6,
      outputTokens: 3, totalTokens: 23, unmetered: 0 });
    assert.deepEqual(usage.all.key, usage.day.project);
  }
  assert.equal(calls.length, 2);
  const dispatched = await Promise.all(calls.map(req => req.json()));
  assert.deepEqual(dispatched[0], dispatched[1]);
  assert.equal(dispatched[0].priority, undefined);
  assert.equal(dispatched[0].max_completion_tokens, 100);
  assert.equal(dispatched[0].model, model.upstream);
  assert.equal(calls[0].headers.has('authorization'), false);
  assert.equal(calls[0].headers.has('cookie'), false);
  assert.equal(calls[0].headers.has('x-user-id'), false);
  const otherKey = issueKey(ctx, first.id, 'another').secret;
  const { usage } = await (await api(otherKey, '/v1/usage')).json();
  assert.equal(usage.all.key.totalTokens, 0);
  assert.equal(usage.all.project.totalTokens, 23);
});

test('busy users receive 429 in the current turn, other accounts dispatch independently, slots recover', async t => {
  const { ctx, api } = fixture(t);
  setModel(ctx, { ...model, concurrency: 1 });
  const user = createUser(ctx, 'a@example.test');
  const key = issueKey(ctx, user.id, 'a').secret;
  const alternate = issueKey(ctx, user.id, 'a2').secret;
  const other = issueKey(ctx, createUser(ctx, 'b@example.test').id, 'b').secret;
  const start = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Response>();
  let dispatched = 0;
  ctx.fetch = async () => {
    dispatched++;
    start.resolve();
    return dispatched === 1 ? release.promise : upstream();
  };
  const inflight = api(key, endpoint, chat);
  await start.promise;
  try {
    const response = await Promise.race([api(alternate, endpoint, chat), new Promise<null>(resolve => setImmediate(resolve, null))]);
    assert.ok(response, 'request was delayed rather than rejected');
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('Retry-After'), '1');
    assert.equal((await response.json()).error.code, 'concurrency_exceeded');
    assert.equal((await api(other, endpoint, chat)).status, 200);
    assert.equal(dispatched, 2);
  } finally {
    release.resolve(upstream());
    await inflight;
  }
  assert.equal((await api(alternate, endpoint, chat)).status, 200);
});

test('per-model daily quotas persist across reopening, block all keys on that model, and do not block discovery or other models', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'router-'));
  const file = join(dir, 'usage.sqlite');
  const local = createContext({ DB_PATH: file }, async () => upstream());
  const id = createUser(local, 'quota@example.test').id;
  setModel(local, { ...model, dailyTokens: 23 });
  setModel(local, { ...model, id: 'public/other', dailyTokens: 100 });
  const a = issueKey(local, id, 'a').secret;
  const b = issueKey(local, id, 'b').secret;
  const res = await createRouter(local)(new Request(local.origin + endpoint, {
    method: 'POST', headers: { authorization: 'Bearer ' + a }, body: JSON.stringify(chat),
  }), 'localhost');
  assert.equal(res.status, 200);
  local.db.close();
  const { calls, api } = fixture(t, file);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const denied = await api(b, endpoint, chat);
  assert.equal(denied.status, 429);
  assert.equal((await denied.json()).error.code, 'quota_exceeded');
  assert.ok(Number(denied.headers.get('Retry-After')) > 0);
  assert.equal((await api(a, '/v1/models')).status, 200);
  assert.equal(calls.length, 0);
  // Quota exhaustion on public/model never blocks a different model.
  assert.equal((await api(b, endpoint, { ...chat, model: 'public/other' })).status, 200);
  assert.equal(calls.length, 1);
});

test('route access is the same for discovery and completion, and unavailable models consume no rate budget', async t => {
  const { ctx, calls, api } = fixture(t);
  const reader = createUser(ctx, 'reader@example.test');
  const secret = issueKey(ctx, reader.id, 'test').secret;
  setModel(ctx, { ...model, visibility: 'private', requestsPerMinute: 1, quotaContext: 16384 });
  assert.deepEqual((await (await api(secret, '/v1/models')).json()).data, []);
  assert.equal((await api(secret, endpoint, chat)).status, 404);
  const [quota] = listQuotaProfiles(ctx.db, 'operator', model.id);
  ctx.db.prepare("UPDATE quota_profiles SET visibility='public' WHERE id=?").run(quota.id);
  const result = await (await api(secret, '/v1/models')).json();
  assert.equal(result.data[0].context_length, 16384);
  assert.equal(result.data[0].quota.requests_per_minute, 1);
  assert.equal((await api(secret, endpoint, chat)).status, 200);
  assert.equal((await (await api(secret, endpoint, chat)).json()).error.code, 'rate_limit_exceeded');
  assert.equal(calls.length, 1);
});

test('Playground uses signed-in access, isolates key scopes, and shares the real per-model quota ledger', async t => {
  const { ctx, calls, api } = fixture(t);
  const route = createRouter(ctx);
  setModel(ctx, { ...model, dailyTokens: 46 });
  const owner = createUser(ctx, 'play@example.test');
  const other = createUser(ctx, 'other@example.test');
  const key = issueKey(ctx, owner.id, 'mine');
  const foreign = issueKey(ctx, other.id, 'not mine');
  const login = await route(new Request(ctx.origin + '/auth/code', {
    method: 'POST', headers: { origin: ctx.origin }, body: JSON.stringify({ code: issueLoginCode(ctx, owner.id) }),
  }), '127.0.0.1');
  const cookie = login.headers.getSetCookie()[0].split(';')[0];
  const browser = (path: string, body?: object, extra: Record<string, string> = {}) => route(new Request(ctx.origin + path, {
    method: body ? 'POST' : 'GET', headers: { cookie, origin: ctx.origin, 'content-type': 'application/json', ...extra },
    body: JSON.stringify(body),
  }), '127.0.0.1').catch(errorResponse);
  const play = '/api/app/playground';
  assert.equal((await browser(play, chat, { cookie: '' })).status, 401);
  assert.equal((await browser(play, chat, { origin: 'https://other.test' })).status, 403);
  assert.equal((await browser(play, chat, { authorization: 'Bearer wrong' })).status, 400);
  assert.equal((await browser(endpoint, chat)).status, 401);
  assert.equal((await browser(play, chat, { 'x-playground-key-id': foreign.key.id })).status, 403);
  assert.equal(calls.length, 0);
  const first = await browser(play, chat);
  assert.equal(first.status, 200);
  assert.equal((await first.json()).choices[0].message.content, 'answer');
  const { keys } = await (await browser('/api/app/keys')).json();
  assert.deepEqual(keys.map((k: { id: string }) => k.id), [key.key.id]);
  const { usage } = await (await api(key.secret, '/v1/usage')).json();
  assert.equal(usage.day.totalTokens, 23);
  assert.equal(usage.day.key.totalTokens, 0);
  const asKey = { 'x-playground-key-id': key.key.id };
  const stream = await browser(play, { ...chat, stream: true }, asKey);
  const text = await stream.text();
  assert.match(text, /"content":"answer"/);
  assert.match(text, /data: \[DONE\]/);
  const after = await (await api(key.secret, '/v1/usage')).json();
  assert.equal(after.usage.day.totalTokens, 46);
  assert.equal(after.usage.day.key.totalTokens, 23);
  assert.equal(calls[1].headers.has('cookie'), false);
  assert.equal(calls[1].headers.has('x-playground-key-id'), false);
  assert.equal((await browser(play, chat)).status, 429);
  assert.equal((await api(key.secret, endpoint, chat)).status, 429);
  ctx.db.prepare('UPDATE api_keys SET revoked_at=? WHERE id=?').run(Date.now(), key.key.id);
  assert.equal((await browser(play, chat, asKey)).status, 403);
  assert.equal(calls.length, 2);
});

test('HTTP sessions, MFA-gated operator access, CSRF, anti-impersonation, revocation, account disable and private metrics', async t => {
  const { ctx } = fixture(t);
  const server = createHttpServer(ctx);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = ctx.origin = 'http://127.0.0.1:' + address.port;
  const call = (cookie: string, path: string, method = 'GET', body?: unknown, origin = base) => fetch(base + path, {
    method, headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  async function login(code: string) {
    const response = await call('', '/auth/code', 'POST', { code });
    assert.equal(response.status, 200);
    return response.headers.getSetCookie()[0].split(';')[0];
  }
  const initialAdmin = await login(issueLoginCode(ctx, createUser(ctx, 'admin@example.test', true).id));
  // Admin cannot access /api/admin/* before enrolling MFA.
  assert.equal((await call(initialAdmin, '/api/admin/users')).status, 403);
  const { secret: mfaSecret } = await (await call(initialAdmin, '/api/app/mfa/enroll', 'POST', {})).json();
  const confirmMfa = await call(initialAdmin, '/api/app/mfa/confirm', 'POST', { code: totpCode(mfaSecret) });
  assert.equal(confirmMfa.status, 200);
  const admin = confirmMfa.headers.getSetCookie()[0].split(';')[0];

  const { code, user } = await (await call(admin, '/api/admin/users', 'POST', { email: 'user@example.test' })).json();
  const session = await login(code);
  // Once invited account is claimed, admin can NEVER mint a login code for it.
  assert.equal((await call(admin, `/api/admin/users/${user.id}/code`, 'POST', {})).status, 410);
  assert.equal((await call(session, '/api/admin/users')).status, 403);
  assert.equal((await call(admin, '/api/admin/models', 'PUT', model, 'https://other.test')).status, 403);
  assert.equal((await call(admin, '/api/admin/models', 'PUT', model)).status, 200);
  const path = '/api/admin/users/' + user.id;
  for (const change of [{ usage_multiplier: 10 }, { delay_ms: 2000 }, { plan: 'pro' }]) {
    assert.equal((await call(admin, path, 'PATCH', change)).status, 400);
    assert.equal((await call(admin, '/api/admin/models', 'PUT', { ...model, ...change })).status, 400);
  }
  for (const origin of [null, 'null', 'https://other.test']) {
    const headers = new Headers({ cookie: session, 'content-type': 'application/json' });
    if (origin !== null) headers.set('origin', origin);
    const denied = await fetch(base + '/api/app/keys', { method: 'POST', headers, body: JSON.stringify({ name: 'untrusted' }) });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error.code, 'origin_mismatch');
  }
  assert.deepEqual((await (await call(session, '/api/app/keys')).json()).keys, []);
  const issue = async () => (await call(session, '/api/app/keys', 'POST', { name: 'browser' })).json();
  const { key, secret } = await issue();
  const auth = (s: string) => fetch(base + '/v1/models', { headers: { authorization: 'Bearer ' + s } });
  assert.equal((await auth(secret)).status, 200);
  assert.ok(!(await (await call(session, '/api/app/keys')).text()).includes(secret));
  assert.equal((await call(admin, '/api/app/keys/' + key.id, 'PATCH', { revoked: true })).status, 404);
  assert.equal((await call(session, '/api/app/keys/' + key.id, 'PATCH', { revoked: true })).status, 200);
  assert.equal((await auth(secret)).status, 401);
  const replacement = await issue();
  assert.equal((await call(admin, path, 'PATCH', { enabled: false })).status, 200);
  assert.equal((await call(admin, path, 'PATCH', { enabled: true })).status, 200);
  assert.equal((await call(session, '/api/app/me')).status, 401);
  assert.equal((await auth(replacement.secret)).status, 401);
  assert.equal((await call(admin, '/api/admin/models/' + encodeURIComponent(model.id), 'DELETE')).status, 200);
  assert.ok((await (await fetch(base + '/metrics')).text()).includes('yolo_active_requests 0'));
  assert.equal((await fetch(base + '/metrics', { headers: { 'x-forwarded-for': '127.0.0.1' } })).status, 404);
});
