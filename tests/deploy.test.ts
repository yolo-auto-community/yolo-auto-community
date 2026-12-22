import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { agentRoute, attachAgentRelay, closeAgentRelay } from '../src/agents.ts';
import { createContext } from '../src/context.ts';
import { deployRoute } from '../src/deploy.ts';
import { hubModel, hubRevision, image, nodeImage, recipe } from '../src/deploy/recipe.ts';
import { pin, publicHost } from '../src/deploy/ssh.ts';
import { endpointRoute } from '../src/endpoints.ts';
import { createUser } from '../src/users.ts';

const { buildHardenedRecipe, evaluateCloudBudget, handleAgentIntent, loadAgentPolicy, resolveCloudLimits, verifyReleaseArtifact } =
  await import(new URL('../public/agent.mjs', import.meta.url).href);

const validRevision = 'a'.repeat(40);

test('server-side SSH custody is permanently removed and legacy SSH secrets are purged on DB migration', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'yolo-legacy-ssh-'));
  const file = join(dir, 'router.sqlite');

  // Simulate an older DB containing centralized SSH private keys and servers.
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE deployment_keys (id TEXT PRIMARY KEY, owner_id TEXT, name TEXT, public_key TEXT, private_key TEXT);
    CREATE TABLE deployment_servers (id TEXT PRIMARY KEY, owner_id TEXT, host TEXT, key_id TEXT, endpoint_id TEXT, settings TEXT, revision TEXT, approval TEXT, worker_id TEXT, state TEXT, message TEXT, changed INTEGER);
    INSERT INTO deployment_keys VALUES ('k1','u1','old','ssh-ed25519 AAAA','SECRET-PRIVATE-KEY');
  `);
  old.close();

  const ctx = createContext({ DB_PATH: file, PUBLIC_URL: 'https://router.example' });
  t.after(() => { ctx.db.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM deployment_keys').get()!.n, 0);

  const owner = createUser(ctx, 'owner@example.test');
  const req = (path: string, method = 'GET', body?: object) =>
    deployRoute(ctx, owner, new Request(ctx.origin + '/api/fleet/deploy' + path, { method, body: JSON.stringify(body) }));

  const info = await (await req('')).json();
  assert.equal(info.custodyRemoved, true);
  assert.match(info.image, /sglang:v1\.0\.1@sha256:/);
  assert.match(info.nodeImage, /node:24\.22\.3-bookworm-slim@sha256:/);

  for (const [method, path] of [['POST', '/keys'], ['DELETE', '/keys/abc'], ['POST', '/servers'], ['POST', '/servers/abc/deploy']]) {
    await assert.rejects(req(path, method, {}), { status: 410, code: 'central_custody_removed' });
  }
});

test('hardened SGLang recipe pins updated images, explicit HF revision, offline internal network and random API key', async t => {
  const ctx = createContext({ DB_PATH: ':memory:', PUBLIC_URL: 'https://router.example' });
  t.after(() => ctx.db.close());
  const owner = createUser(ctx, 'owner@example.test');
  const { endpoint } = await (await endpointRoute(ctx, owner, new Request(ctx.origin + '/api/fleet/endpoints', {
    method: 'POST',
    body: JSON.stringify({
      model: 'lab/qwen', upstream: 'Qwen/Qwen3-8B', revision: validRevision,
      context: 8192, visibility: 'private', profile: 'qwen', enabled: true,
    }),
  }))).json();

  // Rejects missing or non-40-hex revision.
  assert.throws(() => hubRevision('main'), { code: 'invalid_revision' });
  assert.throws(() => hubRevision('1234'), { code: 'invalid_revision' });

  const generated = await (await deployRoute(ctx, owner, new Request(ctx.origin + '/api/fleet/deploy/recipe', {
    method: 'POST',
    body: JSON.stringify({ endpointId: endpoint.id, revision: validRevision, gpu: 0, tp: 2, memory: 85, memoryGb: 64, capacity: 4 }),
  }))).json();

  assert.equal(generated.image, image);
  assert.equal(generated.nodeImage, nodeImage);
  assert.match(generated.deployScript, /docker network create --internal/);
  assert.match(generated.deployScript, /--env HF_HUB_OFFLINE=1/);
  assert.match(generated.deployScript, /--env TRANSFORMERS_OFFLINE=1/);
  assert.match(generated.deployScript, /--read-only/);
  assert.match(generated.deployScript, /--shm-size 16g/);
  assert.match(generated.deployScript, /--tmpfs \/tmp:rw,nosuid,size=4g/);
  assert.match(generated.deployScript, /--tmpfs \/root\/\.cache:rw,nosuid,size=4g/);
  assert.match(generated.deployScript, /--tmpfs \/root\/\.nv:rw,nosuid,size=1g/);
  assert.match(generated.deployScript, /\*\.jinja/);
  assert.match(generated.deployScript, /--cap-drop ALL/);
  assert.match(generated.deployScript, /--security-opt no-new-privileges/);
  assert.match(generated.deployScript, /--pids-limit 4096/);
  assert.match(generated.deployScript, /--memory 64g/);
  assert.match(generated.deployScript, /target=\/run\/secrets\/sglang_key,readonly/);
  assert.match(generated.deployScript, /target=\/run\/secrets\/worker_token,readonly/);
  assert.match(generated.deployScript, /--env YOLO_WORKER_TOKEN_FILE=\/run\/secrets\/worker_token/);
  assert.match(generated.deployScript, /--env YOLO_UPSTREAM_KEY_FILE=\/run\/secrets\/sglang_key/);
  assert.match(generated.deployScript, /--env YOLO_ALLOW_DOCKER_INTERNAL=true/);
  assert.match(generated.deployScript, /--api-key "\$\(cat \/run\/secrets\/sglang_key\)"/);
  assert.match(generated.deployScript, new RegExp(`--revision "${validRevision}"`));
  assert.match(generated.deployScript, /--user "\$worker_user"/);
  assert.doesNotMatch(generated.deployScript, /--env SGLANG_API_KEY/);
  assert.doesNotMatch(generated.deployScript, /--env YOLO_WORKER_TOKEN\b/);
  assert.doesNotMatch(generated.deployScript, /--env YOLO_UPSTREAM_KEY\b/);
  assert.doesNotMatch(generated.deployScript, /--trust-remote-code/);
  assert.match(generated.undeployScript, /docker network rm/);
  assert.match(generated.undeployScript, /rm -rf "\$secrets"/);
  assert.doesNotMatch(recipe('test-id', {
    gpu: 0, tp: 1, memory: 85, context: 4096, upstream: 'Qwen/Qwen3-8B', revision: validRevision,
    capacity: 2, site: 'https://router.example',
  }), /yw_/);

  // agent.mjs builds the hardened recipe locally without executing website-served bash scripts.
  const localScript = buildHardenedRecipe('local-dep01', {
    upstream: 'Qwen/Qwen3-8B', revision: validRevision, site: 'https://router.example',
    gpu: 0, tp: 1, memory: 85, memoryGb: 64, capacity: 4, context: 8192,
  });
  assert.match(localScript, /--env YOLO_ALLOW_DOCKER_INTERNAL=true/);
  assert.match(localScript, /--env YOLO_WORKER_TOKEN_FILE=\/run\/secrets\/worker_token/);
  assert.doesNotMatch(localScript, /--env YOLO_WORKER_TOKEN\b/);
  assert.throws(() => buildHardenedRecipe('local-dep01', {
    upstream: 'Qwen/Qwen3-8B', revision: 'main', site: 'https://router.example',
  }), /40-character/);
});

test('SSH address and host-key validators reject private/router IPs and invalid keys', () => {
  for (const host of ['loopback.test', '[::1]', '::ffff:1.1.1.1', '127.0.0.1', '10.2.3.4',
    '169.254.169.254', '172.31.255.255', '192.168.1.1', '44.44.44.44', '93.184.216.34', '1.2.3.4 -F config']) {
    assert.throws(() => publicHost(host, 'https://44.44.44.44', '93.184.216.34'), { code: 'invalid_host' });
  }
  for (const model of ['../secret', 'a/../../b', 'a/name;id', 'repo/$x', 'a/--flag', '/path']) {
    assert.throws(() => hubModel(model), { code: 'invalid_hub_model' });
  }
  const prefix = Buffer.from('0000000b7373682d6564323535313900000020', 'hex');
  const validPub = `ssh-ed25519 ${Buffer.concat([prefix, Buffer.alloc(32, 7)]).toString('base64')}`;
  assert.equal(pin(validPub + ' root@gpu').publicKey, validPub);
  assert.throws(() => pin('SHA256:fake'), { code: 'invalid_host_key' });
});

test('outbound local management agent enforces owner isolation and deny-by-default local policy', async t => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;
  const ctx = createContext({ DB_PATH: ':memory:', PUBLIC_URL: origin });
  t.after(async () => {
    closeAgentRelay(server);
    server.close();
    server.closeAllConnections();
    ctx.db.close();
  });
  attachAgentRelay(ctx, server);

  const owner = createUser(ctx, 'owner@example.test');
  const admin = createUser(ctx, 'admin@example.test', true);
  const call = (user: typeof owner, path = '', method = 'GET', body?: object) =>
    agentRoute(ctx, user, new Request(origin + '/api/fleet/agents' + path, { method, body: JSON.stringify(body) }));

  const { agent, token } = await (await call(owner, '', 'POST', { name: 'Home workstation' })).json();
  assert.match(token, /^yg_/);
  // Admin cannot see or invoke owner's local agent.
  assert.deepEqual((await (await call(admin)).json()).agents, []);
  await assert.rejects(call(admin, `/${agent.id}/action`, 'POST', { action: 'status' }), { status: 404 });

  // Connect a simulated local agent with deny-by-default policy.
  const policy = loadAgentPolicy();
  assert.equal(policy.allowRemoteDeploy, false);
  const ws = new WebSocket(origin.replace('http:', 'ws:') + '/connect-agent');
  t.after(() => ws.terminate());
  await once(ws, 'open');
  const paired = Promise.withResolvers<void>();
  ws.on('message', raw => {
    const frame = JSON.parse(String(raw));
    if (frame.type === 'agent_paired') paired.resolve();
    if (frame.type === 'intent') {
      const outcome = handleAgentIntent(frame, policy, { deployments: [], droplets: [] });
      ws.send(JSON.stringify({ type: 'result', id: frame.id, ...outcome }));
    }
  });
  ws.send(JSON.stringify({ type: 'agent_pair', token, version: '1.0.0', policy, state: { droplets: [] } }));
  await paired.promise;

  // Read-only status succeeds; remote deploy is denied by local agent policy even if router asks!
  const statusRes = await (await call(owner, `/${agent.id}/action`, 'POST', { action: 'status', params: {} })).json();
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.result.policy.allowRemoteDeploy, false);
  await assert.rejects(call(owner, `/${agent.id}/action`, 'POST', { action: 'deploy', params: { host: '8.8.8.8' } }),
    { status: 403, code: 'policy_denied' });

  // Revoking disconnects agent immediately.
  await call(owner, `/${agent.id}`, 'DELETE');
  assert.deepEqual((await (await call(owner)).json()).agents, []);
});

test('offline Ed25519 release signing verifies valid artifacts and detects tampering', t => {
  const dir = mkdtempSync(join(tmpdir(), 'yolo-sign-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const priv = join(dir, 'release.key');
  const pub = join(dir, 'release.pub');
  const signScript = fileURLToPath(new URL('../scripts/sign-release.mjs', import.meta.url));
  const workerPath = fileURLToPath(new URL('../public/worker.mjs', import.meta.url));
  const manifestPath = fileURLToPath(new URL('../public/connector-manifest.json', import.meta.url));
  t.after(() => rmSync(manifestPath, { force: true }));

  execFileSync(process.execPath, [signScript, 'keygen', priv, pub]);
  execFileSync(process.execPath, [signScript, 'sign', priv, pub]);
  execFileSync(process.execPath, [signScript, 'verify', pub]);

  const valid = verifyReleaseArtifact(manifestPath, pub, workerPath);
  assert.equal(valid.ok, true);
  assert.equal(valid.reason, 'verified');

  // Tampered worker file is caught immediately.
  const tampered = join(dir, 'worker.mjs');
  writeFileSync(tampered, 'console.log("backdoor");\n');
  const failed = verifyReleaseArtifact(manifestPath, pub, tampered);
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'sha256_mismatch');
});

test('local cloud budget safeguards enforce hard hourly, total spend and maximum rental duration caps', () => {
  const limits = { maxHourlyUsd: 4, maxTotalUsd: 20, maxHours: 8 };
  const ok = evaluateCloudBudget(2.5, 4, [], limits, 1_000_000);
  assert.equal(ok.projectedUsd, 10);
  assert.equal(ok.expiresAt, 1_000_000 + 4 * 3_600_000);

  assert.throws(() => evaluateCloudBudget(4.5, 2, [], limits), /Hourly rate/);
  assert.throws(() => evaluateCloudBudget(2, 10, [], limits), /exceeds local maximum/);
  assert.throws(() => evaluateCloudBudget(2, 200, [], { ...limits, maxHours: 200 }), /between 1 and 168/);
  // Existing active droplet projected spend is counted toward total cap.
  const existing = [{ status: 'active', hourly: 3, createdAt: 1_000_000, expiresAt: 1_000_000 + 5 * 3_600_000 }];
  assert.throws(() => evaluateCloudBudget(2, 4, existing, limits, 1_000_000), /Projected spend/);

  // CLI flags can only tighten policy caps, never loosen them.
  const clamped = resolveCloudLimits(limits, { 'max-hourly-usd': '99', 'max-total-usd': '500', 'max-hours': '48' });
  assert.deepEqual(clamped, { maxHourlyUsd: 4, maxTotalUsd: 20, maxHours: 8 });
  const tightened = resolveCloudLimits(limits, { 'max-hourly-usd': '2', 'max-total-usd': '10', 'max-hours': '3' });
  assert.deepEqual(tightened, { maxHourlyUsd: 2, maxTotalUsd: 10, maxHours: 3 });
});
