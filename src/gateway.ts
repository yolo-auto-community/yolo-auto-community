import { randomBytes } from 'node:crypto';
import { createConnection, type Socket } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { transaction } from './db.ts';
import { HttpError, isObject, json, readJson } from './http.ts';
import type { Context, Provider, User } from './types.ts';
import { seal, unseal } from './vault.ts';

const base = '/api/admin/gateway';
const origin = 'http://127.0.0.1:30000';
const policies = ['cache_aware', 'round_robin', 'random', 'power_of_two'];
const limits = {
  concurrency: [1, 4096], queueSize: [0, 65536], queueTimeout: [1, 3600],
  requestTimeout: [1, 86400], balanceThreshold: [1, 4096],
};
const defaults = { policy: 'cache_aware', concurrency: 64, queueSize: 256, queueTimeout: 120,
  requestTimeout: 600, balanceThreshold: 4 };
type Settings = typeof defaults;
type Keys = { admin: string; inference: string };
type Gateway = { mode: 'managed' | 'external'; settings: Settings; credentials: string; revision: number };
type Worker = { url: string; model: string; weight: number; drained: boolean };
type Live = { id: string; url: string; model: string; weight: number; healthy: boolean;
  load: number; probesOff: boolean; servedModel: string };
type Runtime = { busy: boolean; original: Provider; watch?: Socket; retry?: NodeJS.Timeout };
const runtimes = new WeakMap<Context, Runtime>();

export function initGateway(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway (
      id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL, settings TEXT NOT NULL,
      credentials TEXT NOT NULL, revision INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gateway_workers (
      url TEXT PRIMARY KEY, model TEXT NOT NULL, weight REAL NOT NULL, drained INTEGER NOT NULL
    ) STRICT;
  `);
}

function runtime(ctx: Context) {
  let state = runtimes.get(ctx);
  if (!state) {
    state = { busy: false, original: ctx.providers.get('local')! };
    runtimes.set(ctx, state);
  }
  return state;
}

function saved(ctx: Context): Gateway | undefined {
  const row = ctx.db.prepare('SELECT mode,settings,credentials,revision FROM gateway').get();
  if (row) return { ...row, settings: JSON.parse(String(row.settings)) } as Gateway;
}

function inventory(ctx: Context): Worker[] {
  return ctx.db.prepare('SELECT * FROM gateway_workers ORDER BY url').all().map(row => ({
    url: String(row.url), model: String(row.model), weight: Number(row.weight), drained: !!row.drained,
  }));
}

function keys(ctx: Context, config: Gateway): Keys {
  return JSON.parse(unseal(ctx, 'gateway:1', config.credentials));
}

function invalid(message = 'Check the supplied gateway fields.'): never {
  throw new HttpError(400, 'invalid_gateway', message);
}

function conflict(message: string): never {
  throw new HttpError(409, 'gateway_conflict', message);
}

function failure(message: string): never {
  throw new HttpError(502, 'gateway_error', message);
}

function fields(body: Record<string, unknown>, ...names: string[]) {
  if (Object.keys(body).some(name => name !== 'revision' && !names.includes(name))) invalid();
}

function settings(value: unknown) {
  if (!isObject(value) || Object.keys(value).length !== Object.keys(defaults).length ||
      typeof value.policy !== 'string' || !policies.includes(value.policy)) invalid('Select a supported routing policy.');
  for (const [name, [low, high]] of Object.entries(limits)) {
    const n = value[name];
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < low || n > high) {
      invalid(`${name} must be an integer from ${low} to ${high}.`);
    }
  }
  return value as Settings;
}

function workerOrigin(value: unknown) {
  if (typeof value !== 'string' || value.length > 512 || !/^https?:\/\/[^\s/?#@\\]+\/?$/i.test(value)) return;
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.port === '0') return;
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if ((!local && url.protocol !== 'https:') || (local && url.port === '30000')) return;
  return url.origin;
}

function validModel(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_./:+-]{1,256}$/.test(value);
}

function workerId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

// Never forward an arbitrary gateway payload, job message or label to the console.
function liveWorker(row: unknown): Live {
  if (!isObject(row) || !workerId(row.id) || !validModel(row.model_id) ||
      !Number.isSafeInteger(row.load) || typeof row.is_healthy !== 'boolean') {
    failure('Invalid worker information from SGLang.');
  }
  const url = workerOrigin(row.url);
  if (!url) failure('Untrusted worker origin in SGLang. Use HTTPS or a loopback tunnel.');
  const labels = isObject(row.metadata) ? row.metadata : {};
  const weight = Number(labels.capacity_weight);
  return { id: row.id, url, model: row.model_id, healthy: row.is_healthy, load: Number(row.load),
    weight: Number.isFinite(weight) && weight > 0 ? weight : 1, probesOff: row.disable_health_check === true,
    servedModel: typeof labels.served_model_name === 'string' ? labels.served_model_name : '' };
}

function management(ctx: Context, admin: string) {
  async function api(path: string, method = 'GET', body?: object) {
    const res = await ctx.fetch(origin + path, {
      method, headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000), redirect: 'error',
    }).catch(() => failure('Cannot reach the SGLang management API at 127.0.0.1:30000.'));
    if (!res.ok) {
      await res.body?.cancel();
      if (res.status === 401 || res.status === 403) failure('SGLang rejected the management key. Check gateway credentials.');
      failure(`SGLang management returned HTTP ${res.status}. Check gateway logs.`);
    }
    const value: unknown = await res.json().catch(() => null);
    if (!isObject(value)) failure('Invalid response from the SGLang management API.');
    return value;
  }
  async function list() {
    const { workers } = await api('/workers');
    if (!Array.isArray(workers)) failure('Invalid SGLang worker list.');
    return workers.map(liveWorker);
  }
  async function reconcile(worker: Worker, live?: Live) {
    if (worker.drained) {
      if (!live) return;
      await api(`/workers/${live.id}`, 'DELETE');
      const until = Date.now() + 30_000;
      do {
        if (!(await list()).some(item => item.url === worker.url)) return;
        await delay(500);
      } while (Date.now() < until);
      failure('Worker removal not confirmed. Check routing before stopping the worker.');
    }
    if (live && live.model !== worker.model) conflict('Drain the current worker before changing its model.');
    if (live && matches(worker, live)) return;
    const options = { disable_health_check: true,
      labels: { served_model_name: worker.model, capacity_weight: String(worker.weight) } };
    const job = live ? await api(`/workers/${live.id}`, 'PUT', options)
      : await api('/workers', 'POST', { url: worker.url, model_id: worker.model, ...options });
    if (!workerId(job.worker_id)) failure('SGLang did not return a worker ID.');
    const until = Date.now() + 120_000;
    // A 202 means queued. Wait for the registration job and the actual routing state.
    do {
      const current = await api(`/workers/${job.worker_id}`);
      if (isObject(current.job_status) && current.job_status.status === 'failed') {
        failure('SGLang could not register the worker. Check model, connectivity and gateway logs.');
      }
      if (!current.job_status && matches(worker, liveWorker(current))) return;
      await delay(1000);
    } while (Date.now() < until);
    failure('Registration timed out. Check routing before retrying.');
  }
  return { list, reconcile };
}

function matches(worker: Worker, live: Live) {
  return worker.url === live.url && worker.model === live.model && worker.model === live.servedModel &&
    worker.weight === live.weight && live.probesOff && live.healthy;
}

type Management = { list(): Promise<Live[]>; reconcile(worker: Worker, live?: Live): Promise<void> };
async function sync(ctx: Context, api: Management, live: Live[]) {
  const current = new Map(live.map(item => [item.url, item]));
  const jobs = inventory(ctx).map(worker => api.reconcile(worker, current.get(worker.url)));
  const results = await Promise.allSettled(jobs);
  const failed = results.filter(r => r.status === 'rejected');
  if (failed.length) return `${failed.length} of ${jobs.length} workers out of sync. ${problem(failed[0].reason)}`;
}

function problem(error: unknown) {
  if (error instanceof HttpError) return error.message;
  throw error;
}

// The private controller accepts one settings object, never a command or CLI flags.
// The open socket also reports a gateway restart without probing any worker.
function control(ctx: Context, config: (Keys & { settings: Settings }) | null) {
  const { promise, resolve, reject } = Promise.withResolvers<Socket>();
  const socket = createConnection(ctx.env.GATEWAY_SOCKET || '/run/yolo-gateway/control.sock');
  socket.setTimeout(255_000, () => socket.destroy());
  socket.on('error', () => socket.destroy());
  socket.once('close', () => reject(new HttpError(503, 'gateway_service',
    'Gateway controller unavailable or startup failed. Check yolo-auto-community-gateway.service and port 30000.')));
  socket.once('connect', () => socket.write(JSON.stringify(config) + '\n'));
  socket.once('data', ack => {
    if (ack.toString() !== 'Y') return socket.destroy();
    socket.setTimeout(0);
    socket.unref();
    resolve(socket);
  });
  return promise;
}

function reconnect(ctx: Context) {
  const state = runtime(ctx);
  if (state.retry || state.watch || !ctx.db.isOpen) return;
  state.retry = setTimeout(() => {
    state.retry = undefined;
    if (!ctx.db.isOpen || state.watch) return;
    if (state.busy) reconnect(ctx);
    else void restoreGateway(ctx);
  }, 5000).unref();
}

async function launch(ctx: Context, credentials: Keys, settings: Settings) {
  const state = runtime(ctx);
  state.watch?.destroy();
  state.watch = undefined;
  const watch = await control(ctx, { ...credentials, settings });
  state.watch = watch;
  watch.once('close', () => {
    if (state.watch !== watch) return;
    state.watch = undefined;
    reconnect(ctx);
  });
}

export async function restoreGateway(ctx: Context) {
  const config = saved(ctx);
  if (!config) return;
  const state = runtime(ctx);
  if (state.busy) return;
  state.busy = true;
  try {
    const credentials = keys(ctx, config);
    ctx.providers.set('local', { url: origin + '/v1', key: credentials.inference });
    if (config.mode === 'managed') await launch(ctx, credentials, config.settings);
    const api = management(ctx, credentials.admin);
    const warning = await sync(ctx, api, await api.list());
    if (warning) console.warn('Gateway restore:', warning);
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    console.warn('Gateway restore:', error.message);
    if (config.mode === 'managed') reconnect(ctx);
  } finally {
    state.busy = false;
  }
}

async function status(ctx: Context, config?: Gateway) {
  let live: Live[] = [];
  let error: string | undefined;
  if (config?.mode === 'managed' && !runtime(ctx).watch) {
    error = 'Waiting for yolo-auto-community-gateway.service to reconnect.';
  } else if (config) {
    try { live = await management(ctx, keys(ctx, config).admin).list(); }
    catch (e) { error = problem(e); }
  }
  const workers = inventory(ctx);
  const current = new Map(live.map(item => [item.url, item]));
  function details(item: Live) {
    return { id: item.id, model: item.model, weight: item.weight, load: item.load,
      probesOff: item.probesOff, healthy: item.healthy };
  }
  const rows = workers.map(worker => {
    const actual = current.get(worker.url);
    current.delete(worker.url);
    const state = error ? 'Unknown' : worker.drained ? actual ? 'Drain pending' : 'Drained'
      : !actual ? 'Missing' : matches(worker, actual) ? 'Routable' : 'Out of sync';
    return { ...worker, state, actual: actual && details(actual) };
  });
  const extra = [...current.values()].map(actual => ({ url: actual.url, model: actual.model,
    weight: actual.weight, drained: false, state: 'Unmanaged', actual: details(actual) }));
  const managed = config?.mode === 'managed';
  return json({ mode: config?.mode, origin, revision: config?.revision ?? 0, settings: config?.settings ?? defaults,
    limits, policies, error, busy: runtime(ctx).busy, controller: managed && !!runtime(ctx).watch,
    workers: [...rows, ...extra] });
}

async function apply(ctx: Context, body: Record<string, unknown>, config: Gateway | undefined, audit: (action: string) => void) {
  fields(body, 'confirm', 'mode', 'settings', 'admin', 'inference');
  const { mode } = body;
  if (body.confirm !== 'APPLY' || (mode !== 'managed' && mode !== 'external')) invalid('Confirm the gateway change.');
  if (config && config.mode !== mode) conflict('Disconnect the current gateway before changing its mode.');
  if (mode === 'external' && body.settings !== undefined) invalid('External gateway settings are managed by its operator.');
  const next = mode === 'managed' ? settings(body.settings) : defaults;
  const previous = config && keys(ctx, config);
  function credential(key: keyof Keys) {
    const value = Object.hasOwn(body, key) ? body[key] : previous?.[key] ?? (mode === 'managed' ? randomBytes(32).toString('hex') : '');
    if (typeof value !== 'string' || !/^[!-~]{16,512}$/.test(value)) invalid('Use keys of 16 to 512 printable ASCII characters without spaces.');
    return value;
  }
  const credentials = { admin: credential('admin'), inference: credential('inference') };
  if (credentials.admin === credentials.inference || credentials.inference === previous?.admin || credentials.admin === previous?.inference) {
    invalid('Management and inference keys must be different. Never swap their roles.');
  }
  if (mode === 'external') {
    const challenge = await ctx.fetch(origin + '/workers', { signal: AbortSignal.timeout(5000), redirect: 'error' })
      .catch(() => failure('Cannot reach the SGLang management API at 127.0.0.1:30000.'));
    await challenge.body?.cancel();
    if (![401, 403].includes(challenge.status)) failure('External gateway must require authenticated worker management.');
  }
  const encrypted = seal(ctx, 'gateway:1', JSON.stringify(credentials));
  const api = management(ctx, credentials.admin);
  let live: Live[];
  try {
    if (mode === 'managed') await launch(ctx, credentials, next);
    live = await api.list();
    transaction(ctx.db, () => {
      ctx.db.prepare(`INSERT INTO gateway VALUES(1,?,?,?,1) ON CONFLICT(id) DO UPDATE SET
        mode=excluded.mode, settings=excluded.settings, credentials=excluded.credentials, revision=revision+1`)
        .run(mode, JSON.stringify(next), encrypted);
      audit('Gateway applied');
    });
  } catch (error) {
    if (mode === 'managed') {
      const state = runtime(ctx);
      if (state.watch) {
        state.watch.destroy();
        state.watch = undefined;
        if (!config) (await control(ctx, null)).destroy();
      }
      if (config) reconnect(ctx);
    }
    throw error;
  }
  ctx.providers.set('local', { url: origin + '/v1', key: credentials.inference });
  return json({ warning: await sync(ctx, api, live) });
}

async function changeWorker(ctx: Context, api: Management, body: Record<string, unknown>, audit: (action: string, url: string) => void) {
  const { action, model, weight } = body;
  if (action !== 'save' && action !== 'drain' && action !== 'resume' && action !== 'remove') invalid();
  fields(body, 'action', 'url', ...(action === 'save' ? ['model', 'weight'] : []));
  const url = workerOrigin(body.url);
  if (!url) invalid('Use a trusted HTTPS or loopback worker origin without credentials, paths or /v1.');
  const prior = inventory(ctx).find(worker => worker.url === url);
  let desired: Worker;
  if (action === 'save') {
    if (!validModel(model) || typeof weight !== 'number' || weight < 0.001 || weight > 10000) {
      invalid('Use an exact model ID and a capacity weight from 0.001 to 10000.');
    }
    if (prior && !prior.drained && prior.model !== model) conflict('Drain the worker before changing its model.');
    desired = { url, model, weight, drained: prior?.drained ?? false };
  } else {
    if (!prior) throw new HttpError(404, 'worker_not_found', 'Saved worker not found.');
    if (action === 'remove' && !prior.drained) conflict('Drain the worker before removing it.');
    desired = { ...prior, drained: action !== 'resume' };
  }
  const live = (await api.list()).find(worker => worker.url === url);
  if (action === 'remove' && live) conflict('The worker is still registered. Finish draining before removing it.');
  if (live && !desired.drained && live.model !== desired.model) conflict('The live worker serves a different model.');
  // Persist intent first. A lost response or process restart must not undo a drain.
  transaction(ctx.db, () => {
    if (action === 'remove') ctx.db.prepare('DELETE FROM gateway_workers WHERE url=?').run(url);
    else ctx.db.prepare('INSERT OR REPLACE INTO gateway_workers VALUES(?,?,?,?)').run(url, desired.model, desired.weight, +desired.drained);
    ctx.db.prepare('UPDATE gateway SET revision=revision+1').run();
    audit('Gateway worker ' + action, url);
  });
  if (action !== 'remove') {
    try { await api.reconcile(desired, live); }
    catch (error) { return json({ warning: 'Saved but not confirmed. ' + problem(error) }); }
  }
  return json({ ok: true });
}

export async function gatewayRoute(ctx: Context, user: User, request: Request): Promise<Response> {
  if (!user.admin || !user.enabled) throw new HttpError(403, 'admin_required', 'Super administrator access required.');
  const path = new URL(request.url).pathname;
  if (request.method === 'GET' && path === base) return status(ctx, saved(ctx));
  if (request.method !== 'POST' || !['apply', 'sync', 'workers', 'disconnect'].some(name => path === `${base}/${name}`)) {
    throw new HttpError(404, 'not_found', 'Not found.');
  }
  const body = await readJson(request);
  const state = runtime(ctx);
  if (state.busy) conflict('Another gateway operation is running. Refresh when it completes.');
  const config = saved(ctx);
  if (body.revision !== (config?.revision ?? 0)) conflict('Gateway settings changed. Refresh before editing.');
  function audit(action: string, target = 'local') {
    ctx.db.prepare('INSERT INTO audit(actor,action,target,time) VALUES(?,?,?,?)').run(user.id, action, target, Date.now());
  }
  state.busy = true;
  try {
    if (path === base + '/apply') return await apply(ctx, body, config, audit);
    if (!config) conflict('Connect a gateway first.');
    if (path === base + '/disconnect') {
      fields(body, 'confirm');
      if (body.confirm !== 'DISCONNECT') invalid('Confirm disconnection.');
      if (inventory(ctx).length) conflict('Drain and remove all saved workers before disconnecting.');
      try {
        if (config.mode === 'managed') {
          state.watch?.destroy();
          state.watch = undefined;
          (await control(ctx, null)).destroy();
        }
        transaction(ctx.db, () => {
          ctx.db.prepare('DELETE FROM gateway').run();
          audit('Gateway disconnected');
        });
      } catch (error) {
        if (config.mode === 'managed') reconnect(ctx);
        throw error;
      }
      ctx.providers.set('local', state.original);
      return json({ ok: true });
    }
    const credentials = keys(ctx, config);
    const api = management(ctx, credentials.admin);
    if (path === base + '/workers') {
      if (config.mode === 'managed' && !state.watch) conflict('Wait for the gateway controller to reconnect.');
      return await changeWorker(ctx, api, body, audit);
    }
    fields(body);
    if (config.mode === 'managed' && !state.watch) await launch(ctx, credentials, config.settings);
    const warning = await sync(ctx, api, await api.list());
    audit('Gateway synchronized');
    return json({ warning });
  } finally {
    state.busy = false;
  }
}
