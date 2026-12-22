import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { model, startModel } from './model.mjs';

const port = Number(process.argv[2] ?? process.env.PORT ?? 8080);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Supply a local preview port, for example 8080.');
const site = 'http://127.0.0.1:' + port;
const modelId = 'demo/laptop';
const data = new URL('../../data/', import.meta.url);
const receipt = new URL('laptop-example.json', data);

async function loadReceipt() {
  try {
    return JSON.parse(await readFile(receipt, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  try {
    const legacy = (await readdir(data)).find(name => /^laptop-example-\d+\.json$/.test(name));
    if (legacy) return JSON.parse(await readFile(new URL(legacy, data), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return {};
}

async function enroll() {
  const login = await fetch(site + '/local', { redirect: 'manual', signal: AbortSignal.timeout(5000) });
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  if (login.status !== 303 || !cookie) throw new Error('Start npm run dev first and specify its preview port.');
  async function api(path, body) {
    const res = await fetch(site + path, {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { origin: site, cookie, 'content-type': 'application/json' },
    });
    const result = await res.json();
    if (!res.ok) throw new Error(result.error?.message || 'Local registration failed.');
    return result;
  }

  try {
    const { preview, user } = await api('/api/site');
    if (!preview || !user?.admin || user.email !== 'local@operator.invalid') throw new Error('Use the local operator preview only.');
    const previous = await loadReceipt();
    const { endpoints } = await api('/api/fleet/endpoints');
    let endpoint = endpoints.find(item => item.model === modelId);
    if (endpoint) {
      if (endpoint.id !== previous.endpointId || endpoint.ownerId !== user.id || endpoint.upstream !== model
          || endpoint.visibility !== 'private' || !endpoint.enabled || endpoint.profile !== 'openai') {
        throw new Error('demo/laptop is already in use or its settings changed. No changes made.');
      }
    } else {
      await mkdir(data, { recursive: true, mode: 0o700 });
      ({ endpoint } = await api('/api/fleet/endpoints', {
        model: modelId, upstream: model, visibility: 'private', profile: 'openai', context: 4096, enabled: true,
      }));
      await writeFile(receipt, JSON.stringify({ endpointId: endpoint.id }));
    }
    const { workers } = await api('/api/fleet/workers');
    const existing = workers.filter(w => w.endpointId === endpoint.id);
    if (existing.length) {
      const [worker] = existing;
      if (existing.length !== 1 || worker.id !== previous.workerId || worker.online || worker.draining) {
        throw new Error('The example worker is online, draining or managed elsewhere. Check Fleet first.');
      }
      // Never retain credentials on disk. Rotate only the offline worker we originally paired.
      return (await api('/api/fleet/workers/' + worker.id + '/rotate', {})).token;
    }
    const { worker, token } = await api('/api/fleet/workers', { endpointId: endpoint.id, name: 'Laptop Random (CPU)', capacity: 2 });
    await writeFile(receipt, JSON.stringify({ endpointId: endpoint.id, workerId: worker.id }));
    return token;
  } finally {
    await api('/auth/logout', {});
  }
}

const { server, origin } = await startModel();
try {
  process.env.YOLO_WORKER_TOKEN = await enroll();
  process.env.YOLO_SITE = site;
  process.env.YOLO_UPSTREAM = origin + '/v1';
  delete process.env.YOLO_UPSTREAM_KEY;
  console.log(`Private example: ${modelId} at ${site}/local`);
  await import('../../public/worker.mjs');
} catch (error) {
  console.error(error.cause?.code === 'ECONNREFUSED' ? 'Start npm run dev on ' + site + ' before pairing.' : error.message);
  process.exitCode = 1;
} finally {
  server.close();
}
