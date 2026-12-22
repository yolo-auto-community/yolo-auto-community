import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createContext } from '../src/context.ts';
import { gatewayRoute, restoreGateway } from '../src/gateway.ts';
import { createUser } from '../src/users.ts';
import type { Context, User } from '../src/types.ts';

const admin = 'test-management-key-only';
const inference = 'test-inference-key-only';
const connect = { revision: 0, mode: 'external', confirm: 'APPLY', admin, inference };
const worker = { url: 'https://trusted.example', model: 'lab/fast', weight: 2.5, action: 'save' };
const settings = { policy: 'power_of_two', balanceThreshold: 5, concurrency: 16, queueSize: 64,
  queueTimeout: 10, requestTimeout: 90 };

function call(ctx: Context, user: User, path = '', body?: object) {
  return gatewayRoute(ctx, user, new Request(ctx.origin + '/api/admin/gateway' + path, {
    method: body ? 'POST' : 'GET', body: JSON.stringify(body), headers: { origin: ctx.origin },
  }));
}

function setup(t: TestContext) {
  const ctx = createContext({ DB_PATH: ':memory:' }, async () => assert.fail('Unexpected management request'));
  t.after(() => ctx.db.close());
  const user = createUser(ctx, 'operator@example.org', true);
  return { ctx, user };
}

test('inactive gateway is inert; only enabled super admins can inspect or configure it', async t => {
  const { ctx, user } = setup(t);
  const provider = ctx.providers.get('local');
  await restoreGateway(ctx);
  assert.equal(ctx.providers.get('local'), provider);
  for (const denied of [{ ...user, admin: false }, { ...user, enabled: false }]) {
    await assert.rejects(call(ctx, denied), { status: 403 });
    await assert.rejects(call(ctx, denied, '/apply', connect), { status: 403 });
  }
  for (const change of [ { confirm: '' }, { admin: inference }, { inference: '' }, { origin: 'https://other.example' },
    { mode: 'managed', settings: { ...settings, policy: '--host' } },
    { mode: 'managed', settings: { ...settings, requestTimeout: -1 } },
    { mode: 'managed', settings: { ...settings, args: ['--worker-urls'] } } ]) {
    await assert.rejects(call(ctx, user, '/apply', { ...connect, ...change }), { status: 400 });
  }
});

test('external gateway rejects open management, redirects and rejected credentials without disclosing secrets', async t => {
  const { ctx, user } = setup(t);
  const original = ctx.providers.get('local');
  ctx.fetch = async (_, init) => {
    assert.equal(new Headers(init?.headers).has('authorization'), false);
    return Response.json({ workers: [] });
  };
  await assert.rejects(call(ctx, user, '/apply', connect), /require authenticated/);
  ctx.fetch = async (_, init) => {
    assert.equal(init?.redirect, 'error');
    throw new Error('private error ' + admin);
  };
  await assert.rejects(call(ctx, user, '/apply', connect), /Cannot reach/);
  ctx.fetch = async () => new Response(admin + inference, { status: 401 });
  await assert.rejects(call(ctx, user, '/apply', connect), { status: 502, message: 'SGLang rejected the management key. Check gateway credentials.' });
  assert.equal(ctx.providers.get('local'), original);
  assert.equal((await (await call(ctx, user)).json()).mode, undefined);
});

function fleet() {
  let live: Record<string, unknown> | undefined;
  const events: string[] = [];
  let rejectRegistration = false;
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    assert.equal(url.origin, 'http://127.0.0.1:30000');
    assert.equal(request.redirect, 'error');
    if (!request.headers.has('authorization')) return new Response(null, { status: 401 });
    assert.equal(request.headers.get('authorization'), 'Bearer ' + admin);
    events.push(request.method + ' ' + url.pathname);
    if (request.method === 'GET') {
      if (url.pathname === '/workers') return Response.json({ workers: live ? [live] : [] });
      assert.equal(url.pathname, '/workers/w1');
      if (rejectRegistration) return Response.json({ job_status: { status: 'failed', reason: admin } });
      return Response.json(live);
    }
    if (request.method === 'DELETE') {
      assert.equal(url.pathname, '/workers/w1');
      live = undefined;
    } else {
      const body = await request.json();
      assert.equal(body.disable_health_check, true);
      assert.equal(body.labels.served_model_name, worker.model);
      if (request.method === 'POST') {
        assert.equal(body.url, worker.url);
        assert.equal(body.model_id, worker.model);
      } else {
        assert.equal(request.method, 'PUT');
        assert.equal(url.pathname, '/workers/w1');
      }
      if (!rejectRegistration) live = { id: 'w1', url: worker.url, model_id: worker.model, load: 3,
        metadata: { ...body.labels, private: admin }, is_healthy: true, disable_health_check: true };
    }
    return Response.json({ worker_id: 'w1' }, { status: 202 });
  };
  return { fetcher, events, reset() { live = undefined; }, reject(value: boolean) { rejectRegistration = value; } };
}

test('queued worker jobs require confirmation; retry, weight changes, drain and removal survive reconciliation', async t => {
  const { ctx, user } = setup(t);
  const router = fleet();
  ctx.fetch = router.fetcher;
  await call(ctx, user, '/apply', connect);
  const update = (revision: number, body: object) => call(ctx, user, '/workers', { revision, ...body });
  for (const url of ['https://user:key@host', 'http://public.example', 'http://127.0.0.1:30000', 'https://host/v1', 'https://host?key=x']) {
    await assert.rejects(update(1, { ...worker, url }), { status: 400 });
  }
  router.reject(true);
  const failed = await (await update(1, worker)).json();
  assert.match(failed.warning, /not confirmed/);
  assert.ok(!failed.warning.includes(admin));
  assert.equal((await (await call(ctx, user)).json()).workers[0].state, 'Missing');
  router.reject(false);
  await call(ctx, user, '/sync', { revision: 2 });
  await update(2, { ...worker, weight: 7 });
  assert.ok(router.events.includes('PUT /workers/w1'));
  const status = await (await call(ctx, user)).json();
  assert.equal(status.workers[0].state, 'Routable');
  assert.equal(status.workers[0].actual.weight, 7);
  assert.equal(status.workers[0].actual.load, 3);
  assert.ok(!JSON.stringify(status).includes(admin));
  const remove = { action: 'remove', url: worker.url };
  await assert.rejects(update(2, { ...worker, weight: 8 }), { status: 409 });
  await assert.rejects(update(3, remove), { status: 409 });
  await update(3, { action: 'drain', url: worker.url });
  await restoreGateway(ctx);
  assert.equal((await (await call(ctx, user)).json()).workers[0].state, 'Drained');
  await update(4, { action: 'resume', url: worker.url });
  assert.equal((await (await call(ctx, user)).json()).workers[0].actual.weight, 7);
  await update(5, { action: 'drain', url: worker.url });
  await update(6, remove);
  await restoreGateway(ctx);
  assert.deepEqual((await (await call(ctx, user)).json()).workers, []);
});

test('managed apply uses the private socket, restores encrypted credentials and inventory after reopening SQLite', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-'));
  const path = process.platform === 'win32' ? `\\\\.\\pipe\\yolo-${randomUUID()}` : join(dir, 'control.sock');
  const env = { DB_PATH: join(dir, 'router.sqlite'), GATEWAY_SOCKET: path };
  const launches: unknown[] = [];
  const sockets = new Set<Socket>();
  const service = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let line = '';
    socket.on('data', chunk => {
      line += chunk;
      if (!line.endsWith('\n')) return;
      launches.push(JSON.parse(line));
      socket.write('Y');
    });
  });
  const router = fleet();
  let ctx = createContext(env, router.fetcher);
  t.after(async () => {
    if (ctx.db.isOpen) ctx.db.close();
    for (const socket of sockets) socket.destroy();
    const closed = once(service, 'close');
    service.close();
    await closed;
    rmSync(dir, { recursive: true, force: true });
  });
  service.listen(path);
  await once(service, 'listening');
  const user = createUser(ctx, 'operator@example.org', true);
  const applied = await call(ctx, user, '/apply', { ...connect, mode: 'managed', settings });
  assert.equal(applied.status, 200);
  assert.deepEqual(launches, [{ admin, inference, settings }]);
  await call(ctx, user, '/workers', { ...worker, revision: 1 });
  for (const secret of [admin, inference]) {
    assert.ok(!JSON.stringify(ctx.db.prepare('SELECT * FROM gateway').get()).includes(secret));
    assert.ok(!JSON.stringify(ctx.db.prepare('SELECT * FROM audit').all()).includes(secret));
    assert.ok(!(await (await call(ctx, user)).text()).includes(secret));
  }
  ctx.db.close();
  router.reset();
  ctx = createContext(env, router.fetcher);
  await restoreGateway(ctx);
  assert.deepEqual(launches[1], { admin, inference, settings });
  assert.deepEqual(ctx.providers.get('local'), { url: 'http://127.0.0.1:30000/v1', key: inference });
  const state = await (await call(ctx, user)).json();
  assert.equal(state.workers[0].state, 'Routable');
  assert.deepEqual(state.settings, settings);
});
