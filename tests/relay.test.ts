import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { on, once } from 'node:events';
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { createContext } from '../src/context.ts';
import { attachRelay, closeRelay, disconnectOwner, drainWorker, issueWorker, relayFetch, relayRoute, relayStats,
  removeWorker, workers } from '../src/relay.ts';
import type { User } from '../src/types.ts';
import { createUser } from '../src/users.ts';

async function listen(t: TestContext, server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  t.after(async () => {
    closeRelay(server);
    const done = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await done;
  });
  return `http://127.0.0.1:${address.port}`;
}

const endpointId = 'endpoint';
const model = 'engine';
const timeout = { timeout: 10_000 };
async function fixture(t: TestContext, capacity = 1) {
  const server = createServer();
  const origin = await listen(t, server);
  const ctx = createContext({ DB_PATH: ':memory:', PUBLIC_URL: origin });
  t.after(() => ctx.db.close());
  attachRelay(ctx, server);
  const owner = createUser(ctx, 'worker@example.test');
  ctx.db.prepare(`INSERT INTO endpoints(id,owner_id,model,upstream,profile,context,visibility,enabled,created_at)
    VALUES(?,?,?,?,'openai',4096,'private',1,?)`).run(endpointId, owner.id, 'shared/chat', model, Date.now());
  const { worker, token } = issueWorker(ctx, owner, endpointId, 'GPU', capacity);
  const route = (user: User, method: string, path: string, body?: object) => relayRoute(ctx, user,
    new Request(origin + '/api/fleet/workers' + path, { method, body: JSON.stringify(body) }));
  const dispatch = (content: unknown, signal?: AbortSignal, extra?: object) => relayFetch(ctx, endpointId, {
    method: 'POST', signal, headers: { authorization: 'Bearer client-key', cookie: 'client-cookie' },
    body: JSON.stringify({ model, stream: true, messages: [{ role: 'user', content }], ...extra }),
  });
  const url = origin.replace('http:', 'ws:') + '/connect';
  return { ctx, owner, worker, token, route, dispatch, url };
}

async function cli(t: TestContext, site: string, token: string, upstream: string, extraEnv: Record<string, string> = {}) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../public/worker.mjs', import.meta.url))], {
    env: {
      YOLO_SITE: site, YOLO_WORKER_TOKEN: token, YOLO_UPSTREAM: upstream + '/v1',
      YOLO_UPSTREAM_KEY: 'local-secret', YOLO_MODEL: model, ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  const ready = await Promise.race([once(child.stdout, 'data'), once(child.stderr, 'data'), closed]);
  assert.equal(String(ready[0]).trim(), 'Worker connected.');
  return { closed };
}

async function pair(t: TestContext, url: string, token: string) {
  const client = new WebSocket(url);
  t.after(() => client.terminate());
  await once(client, 'open');
  const messages = on(client, 'message');
  async function next() {
    const message = await messages.next();
    assert.ok(!message.done, 'worker connection closed before the expected frame');
    return String(message.value[0]);
  }
  client.send(JSON.stringify({ type: 'pair', token, version: '1.0.0', declaredModel: model }));
  assert.deepEqual(JSON.parse(await next()), { type: 'paired', model });
  return { client, next };
}

async function refused(url: string, token: string, code: number, declaredModel = model) {
  const client = new WebSocket(url);
  await once(client, 'open');
  const closed = once(client, 'close');
  client.send(JSON.stringify({ type: 'pair', token, version: '1.0.0', declaredModel }));
  assert.equal((await closed)[0], code);
}

test('paired CLI isolates credentials, multiplexes large streams, drains to idle and exits on revoke', timeout, async t => {
  const { ctx, owner, worker, token, dispatch, url } = await fixture(t, 2);
  const requests: { path?: string; headers: IncomingHttpHeaders; body: string }[] = [];
  const responses = new Map<string, ServerResponse>();
  const upstream = await listen(t, createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: model }] }));
    }
    let body = '';
    for await (const bytes of req) body += bytes;
    requests.push({ path: req.url, headers: req.headers, body });
    const content = JSON.parse(body).messages[0].content;
    responses.set(content, res);
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'set-cookie': 'private', 'x-secret': 'private' });
    res.write('data: ' + content + '\n\n');
  }));
  const { closed } = await cli(t, ctx.origin, token, upstream);
  await refused(url, token, 4009);
  const [first, second] = await Promise.all([dispatch('left'), dispatch('right')]);
  assert.deepEqual(relayStats(ctx, endpointId), { online: 1, active: 2, available: 0 });
  await assert.rejects(dispatch('full'), { status: 429 });
  for (const request of requests) {
    assert.equal(request.path, '/v1/chat/completions');
    assert.equal(request.headers.authorization, 'Bearer local-secret');
    assert.equal(request.headers.cookie, undefined);
    assert.ok(!JSON.stringify(request).includes(token));
    assert.ok(!JSON.stringify(request).includes('client-key'));
    assert.equal(JSON.parse(request.body).model, model);
  }
  assert.equal(first.headers.get('set-cookie'), null);
  assert.equal(first.headers.get('x-secret'), null);
  assert.equal(first.headers.get('content-type'), 'text/event-stream');
  const reader = first.body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: left\n\n');
  drainWorker(ctx, owner, worker.id, true);
  const large = '0123456789'.repeat(100_000);
  responses.get('right')!.end(large);
  assert.equal(await second.text(), 'data: right\n\n' + large);
  assert.deepEqual(relayStats(ctx, endpointId), { online: 1, active: 1, available: 0 });
  await assert.rejects(dispatch('drained'), { status: 503 });
  assert.throws(() => removeWorker(ctx, owner, worker.id), { status: 409 });
  responses.get('left')!.end('data: [DONE]\n\n');
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: [DONE]\n\n');
  assert.equal((await reader.read()).done, true);
  removeWorker(ctx, owner, worker.id);
  assert.deepEqual(workers(ctx, owner), []);
  assert.equal((await closed)[0], 1);
  await refused(url, token, 4001);
});

test('worker rejects remote media, tools and model changes, never follows redirects or relays error bodies', timeout, async t => {
  const { ctx, token, dispatch } = await fixture(t);
  const paths: string[] = [];
  const upstream = await listen(t, createServer((req, res) => {
    req.resume();
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: model }] }));
    }
    paths.push(req.url!);
    if (paths.length === 1) res.writeHead(302, { location: '/wrong-destination' });
    else res.writeHead(429, { 'x-private': 'local-secret' });
    res.end('private provider details');
  }));
  await cli(t, ctx.origin, token, upstream);
  const media = [{ type: 'image_url', image_url: { url: 'http://127.0.0.1/private' } }];
  assert.equal((await dispatch(media)).status, 400);
  assert.equal((await dispatch('prompt', undefined, { model: 'other' })).status, 400);
  assert.equal((await dispatch('prompt', undefined, { tools: [{ type: 'web_search' }] })).status, 400);
  const fn = { name: 'lookup', parameters: { $ref: 'http://localhost/private' } };
  assert.equal((await dispatch('prompt', undefined, { tools: [{ type: 'function', function: fn }] })).status, 400);
  await assert.rejects(dispatch('redirect'), { status: 502 });
  const error = await dispatch('busy');
  assert.equal(error.status, 429);
  assert.equal(error.headers.get('x-private'), null);
  assert.equal(await error.text(), '');
  assert.deepEqual(paths, ['/v1/chat/completions', '/v1/chat/completions']);
});

test('abort cancels the real upstream connection even before response headers', timeout, async t => {
  const { ctx, token, dispatch } = await fixture(t);
  const started = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const upstream = await listen(t, createServer((req, res) => {
    req.resume();
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: model }] }));
    }
    res.once('close', () => stopped.resolve());
    started.resolve();
  }));
  await cli(t, ctx.origin, token, upstream);
  const abort = new AbortController();
  const pending = dispatch('long', abort.signal);
  await started.promise;
  abort.abort();
  await assert.rejects(pending, { status: 499 });
  await stopped.promise;
});

test('cancel retains capacity until acknowledgement, late packets cannot contaminate the next request', timeout, async t => {
  const { ctx, owner, worker, token, url, dispatch } = await fixture(t);
  const { client, next } = await pair(t, url, token);
  const initial = dispatch('private');
  const packet = await next();
  assert.ok(!packet.includes('client-key') && !packet.includes('client-cookie') && !packet.includes(token));
  const id = packet.slice(1, 37);
  client.send(JSON.stringify({ type: 'start', id, sse: true }));
  const first = await initial;
  const grant = JSON.parse(await next());
  assert.equal(grant.type, 'credit');
  assert.equal(grant.id, id);
  await first.body!.cancel();
  assert.deepEqual(JSON.parse(await next()), { type: 'cancel', id });
  await assert.rejects(dispatch('too soon'), { status: 429 });
  client.send(Buffer.from(id + 'discarded'));
  client.send(JSON.stringify({ type: 'end', id }));
  const pong = once(client, 'pong');
  client.ping();
  await pong;
  assert.equal(workers(ctx, owner)[0].active, 0);
  const pending = dispatch('new');
  const second = (await next()).slice(1, 37);
  assert.notEqual(second, id);
  client.send(JSON.stringify({ type: 'start', id: second, sse: false }));
  const current = await pending;
  assert.equal(JSON.parse(await next()).id, second);
  client.send(Buffer.from(id + 'stale'));
  client.send(JSON.stringify({ type: 'error', id }));
  client.send(Buffer.from(second + 'fresh'));
  client.send(JSON.stringify({ type: 'end', id: second }));
  assert.equal(await current.text(), 'fresh');
  assert.throws(() => removeWorker(ctx, owner, worker.id), { status: 409 });
});

test('worker that exceeds receive credit is disconnected and releases admission', timeout, async t => {
  const { ctx, token, url, dispatch } = await fixture(t);
  const { client, next } = await pair(t, url, token);
  const pending = dispatch('slow reader');
  const id = (await next()).slice(1, 37);
  client.send(JSON.stringify({ type: 'start', id, sse: true }));
  const result = await pending;
  const grant = JSON.parse(await next());
  assert.ok(grant.count > 0 && grant.count <= 8);
  const closed = once(client, 'close');
  for (let i = 0; i <= grant.count; i++) client.send(Buffer.from(id + 'excess'));
  await closed;
  await assert.rejects(result.text(), { status: 502 });
  assert.deepEqual(relayStats(ctx, endpointId), { online: 0, active: 0, available: 0 });
});

test('strict owner-only worker management; rotation invalidates sessions and disabled owners cannot reconnect', timeout, async t => {
  const { ctx, owner, token, worker, url, route, dispatch } = await fixture(t);
  const admin = createUser(ctx, 'admin@example.test', true);
  const other = createUser(ctx, 'other@example.test');
  const path = '/' + worker.id;
  // Neither other members NOR administrators can inspect or manage another owner's workers.
  assert.deepEqual(workers(ctx, other), []);
  assert.deepEqual(workers(ctx, admin), []);
  assert.throws(() => issueWorker(ctx, other, endpointId, 'foreign', 1), { status: 404 });
  assert.throws(() => issueWorker(ctx, admin, endpointId, 'admin-hijack', 1), { status: 404 });
  await assert.rejects(route(other, 'POST', path + '/rotate'), { status: 404 });
  await assert.rejects(route(admin, 'PATCH', path, { capacity: 3 }), { status: 404 });
  await assert.rejects(route(admin, 'PATCH', path, { draining: true }), { status: 404 });
  await route(owner, 'PATCH', path, { capacity: 3 });

  // Model mismatch during handshake is rejected with 4003.
  await refused(url, token, 4003, 'impersonated-model');

  const { next } = await pair(t, url, token);
  const pending = dispatch('in flight');
  await next();
  const rejected = assert.rejects(pending, { status: 502 });
  const rotated = await (await route(owner, 'POST', path + '/rotate')).json();
  await rejected;
  assert.notEqual(rotated.token, token);
  assert.equal(rotated.worker.online, false);
  assert.equal(rotated.worker.capacity, 3);
  assert.ok(!JSON.stringify(ctx.db.prepare('SELECT * FROM workers').all()).includes(rotated.token));
  assert.ok(!JSON.stringify(await (await route(owner, 'GET', '')).json()).includes(rotated.token));
  await refused(url, token, 4001);
  await pair(t, url, rotated.token);
  ctx.db.prepare('UPDATE users SET enabled=0 WHERE id=?').run(owner.id);
  disconnectOwner(ctx, owner.id);
  await assert.rejects(dispatch('disabled'), { status: 503 });
  assert.throws(() => drainWorker(ctx, owner, worker.id, false), { status: 403 });
  ctx.db.prepare('UPDATE users SET enabled=1 WHERE id=?').run(owner.id);
  await refused(url, rotated.token, 4001);
});
