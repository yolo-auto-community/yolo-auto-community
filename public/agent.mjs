#!/usr/bin/env node
// Yolo Auto Community standalone Local Management Agent (Node 24+, zero dependencies).
// Runs strictly in the model owner's environment. SSH private keys and DigitalOcean API tokens
// stay exclusively on the owner's machine and are NEVER transmitted to the central router.
// Recipes are generated locally from verified pinned digests and the local worker.mjs file,
// never downloaded as executable scripts from the router at deploy time.
import { spawn } from 'node:child_process';
import { createHash, randomUUID, verify } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { BlockList, isIPv4 } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const AGENT_VERSION = '1.1.0';
export const SGLANG_IMAGE = 'docker.io/lmsysorg/sglang:v1.0.1@sha256:a5e89fd879e37fe08dedf8f764c3a9af54a018350b5e316b73f4dea3942f1850';
export const NODE_IMAGE = 'docker.io/library/node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530';

const blocked = new BlockList();
for (const cidr of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.168.0.0/16', '198.18.0.0/15',
  '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4', '168.63.129.16/32']) {
  const [base, bits] = cidr.split('/');
  blocked.addSubnet(base, Number(bits));
}

export function defaultAgentPolicy() {
  return {
    allowRemoteDeploy: false,
    allowRemoteUndeploy: false,
    allowCloudStatus: true,
    allowCloudProvision: false,
    maxHourlyUsd: 5,
    maxTotalUsd: 50,
    maxHours: 8,
    allowedHosts: [],
  };
}

export function loadAgentPolicy(filePath) {
  const base = defaultAgentPolicy();
  if (!filePath) return base;
  const raw = JSON.parse(readFileSync(filePath, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Policy file must be a JSON object.');
  const num = (v, fb, min, max) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : fb;
  return {
    allowRemoteDeploy: raw.allowRemoteDeploy === true,
    allowRemoteUndeploy: raw.allowRemoteUndeploy === true,
    allowCloudStatus: raw.allowCloudStatus !== false,
    allowCloudProvision: raw.allowCloudProvision === true,
    maxHourlyUsd: num(raw.maxHourlyUsd, base.maxHourlyUsd, 0.01, 500),
    maxTotalUsd: num(raw.maxTotalUsd, base.maxTotalUsd, 0.1, 10000),
    maxHours: Math.floor(num(raw.maxHours, base.maxHours, 1, 168)),
    allowedHosts: Array.isArray(raw.allowedHosts) ? raw.allowedHosts.filter(h => typeof h === 'string' && isIPv4(h)) : [],
  };
}

// CLI flags can only tighten a loaded policy file, never raise ceilings above policy caps.
export function resolveCloudLimits(policy, flags = {}) {
  const clamp = (raw, policyMax, min, name, integer = false) => {
    if (raw === undefined || raw === null || raw === '') return policyMax;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < min || (integer && !Number.isInteger(n))) {
      throw new Error(`Invalid ${name}.`);
    }
    return Math.min(n, policyMax);
  };
  return {
    maxHourlyUsd: clamp(flags['max-hourly-usd'], policy.maxHourlyUsd, 0.01, '--max-hourly-usd'),
    maxTotalUsd: clamp(flags['max-total-usd'], policy.maxTotalUsd, 0.1, '--max-total-usd'),
    maxHours: clamp(flags['max-hours'], policy.maxHours, 1, '--max-hours', true),
  };
}

export function evaluateCloudBudget(hourlyRate, maxHours, existingDroplets, limits, now = Date.now()) {
  if (!Number.isFinite(hourlyRate) || hourlyRate <= 0) throw new Error('Invalid hourly rate.');
  if (!Number.isInteger(maxHours) || maxHours < 1 || maxHours > 168) {
    throw new Error('Maximum rental duration must be an integer between 1 and 168 hours.');
  }
  if (hourlyRate > limits.maxHourlyUsd) {
    throw new Error(`Hourly rate $${hourlyRate.toFixed(2)} exceeds local ceiling $${limits.maxHourlyUsd.toFixed(2)}/hr.`);
  }
  if (maxHours > limits.maxHours) {
    throw new Error(`Requested duration ${maxHours}h exceeds local maximum ${limits.maxHours}h.`);
  }
  const activeProjected = existingDroplets
    .filter(d => d.status !== 'removed' && d.status !== 'destroyed')
    .reduce((sum, d) => {
      const remainingHours = Math.max(0, (d.expiresAt - now) / 3_600_000);
      const elapsedHours = Math.max(0, (now - d.createdAt) / 3_600_000);
      return sum + (elapsedHours + remainingHours) * d.hourly;
    }, 0);
  const projected = activeProjected + hourlyRate * maxHours;
  if (projected > limits.maxTotalUsd) {
    throw new Error(`Projected spend $${projected.toFixed(2)} exceeds local total ceiling $${limits.maxTotalUsd.toFixed(2)}.`);
  }
  return { projectedUsd: Number(projected.toFixed(2)), expiresAt: now + maxHours * 3_600_000 };
}

export function buildHardenedRecipe(id, launch, workerPath = new URL('./worker.mjs', import.meta.url)) {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{2,63}$/.test(id)) {
    throw new Error('Deployment ID must be 3 to 64 lowercase alphanumeric or hyphen characters.');
  }
  const base = `#!/usr/bin/env bash
set -euo pipefail
umask 077
echo lock
mkdir -p "$HOME/.local/state/yolo-auto-community"
exec 9>"$HOME/.local/state/yolo-auto-community/${id}.lock"
flock -n 9
docker info >/dev/null
model=yolo-${id}-model
worker=yolo-${id}-worker
fetch=yolo-${id}-fetch
net=yolo-${id}-net
cache=yolo-${id}-cache
secrets="$HOME/.local/state/yolo-auto-community/${id}-secrets"
`;
  const stop = `echo stop
for service in "$worker" "$model" "$fetch"; do
  found=$(docker container ls --all --quiet --filter "name=^/$service$")
  if [ -n "$found" ]; then docker container rm -f "$service" >/dev/null; fi
done
if docker network inspect "$net" >/dev/null 2>&1; then
  docker network rm "$net" >/dev/null || true
fi
rm -rf "$secrets"
`;
  if (!launch) {
    return base + stop + `found=$(docker volume ls -q --filter "name=^$cache$")
if [ -n "$found" ]; then docker volume rm "$cache" >/dev/null; fi
echo done
`;
  }
  const parts = String(launch.upstream || '').split('/');
  if (parts.length !== 2 || parts.some(p => !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,95}$/.test(p) || /--|\.\.|[.-]$|\.git$/.test(p))) {
    throw new Error('Upstream must be a Hugging Face owner/repo identifier.');
  }
  const upstream = launch.upstream;
  const revision = typeof launch.revision === 'string' ? launch.revision.trim() : '';
  if (!/^[0-9a-f]{40}$/.test(revision)) {
    throw new Error('Pin an explicit 40-character lowercase hexadecimal Hugging Face commit SHA (--revision).');
  }
  const gpu = launch.gpu ?? 0;
  const tp = launch.tp ?? 1;
  const memory = launch.memory ?? 85;
  const memoryGb = launch.memoryGb ?? 64;
  const capacity = launch.capacity ?? 4;
  const context = launch.context ?? 8192;
  if (!Number.isInteger(gpu) || gpu < 0 || gpu > 15 || ![1, 2, 4, 8].includes(tp) || gpu + tp > 16) {
    throw new Error('Select 1, 2, 4 or 8 consecutive GPUs from device 0 through 15.');
  }
  if (!Number.isInteger(memory) || memory < 10 || memory > 95 || !Number.isInteger(memoryGb) || memoryGb < 4 || memoryGb > 2048) {
    throw new Error('Check VRAM percentage (10-95) and container RAM limit (4-2048 GiB).');
  }
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 64 || !Number.isInteger(context) || context < 128 || context > 16_777_216) {
    throw new Error('Check context length and worker capacity.');
  }
  const siteUrl = URL.parse(String(launch.site || ''));
  if (!siteUrl || siteUrl.pathname !== '/' || (siteUrl.protocol !== 'https:' && !['127.0.0.1', '[::1]', 'localhost'].includes(siteUrl.hostname))) {
    throw new Error('Set --site to an HTTPS origin (or loopback for local testing).');
  }
  const maxBytes = launch.maxRequestBytes ?? 4 * 1024 * 1024;
  const maxRpm = launch.maxRpm ?? 120;
  const allowTools = launch.allowTools !== false ? 'true' : 'false';
  const allowImages = launch.allowImages !== false ? 'true' : 'false';
  const maxTokens = launch.maxTokens ?? null;
  if (!Number.isInteger(maxBytes) || maxBytes < 1024 || maxBytes > 20_971_520) throw new Error('Invalid --max-request-bytes.');
  if (!Number.isInteger(maxRpm) || maxRpm < 1 || maxRpm > 100_000) throw new Error('Invalid --max-rpm.');
  if (maxTokens != null && (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 1_000_000)) throw new Error('Invalid --max-tokens.');
  const workerB64 = readFileSync(workerPath).toString('base64');
  const devices = Array.from({ length: tp }, (_, index) => gpu + index).join(',');
  const maxTokensLine = maxTokens ? `  --env YOLO_MAX_TOKENS=${maxTokens} \\\n` : '';

  return base + `if [ -z "\${YOLO_WORKER_TOKEN:-}" ]; then
  echo "Set YOLO_WORKER_TOKEN in your local environment before deploying." >&2
  exit 1
fi
echo pull
docker pull ${SGLANG_IMAGE} >/dev/null
docker pull ${NODE_IMAGE} >/dev/null
` + stop + `echo fetch
docker volume create "$cache" >/dev/null
docker run --rm --name "$fetch" \\
  --cap-drop ALL --security-opt no-new-privileges --pids-limit 256 --memory 8g \\
  --mount "type=volume,source=$cache,target=/root/.cache/huggingface" \\
  --env HF_HUB_DISABLE_TELEMETRY=1 \\
  --entrypoint python3 ${SGLANG_IMAGE} -c "from huggingface_hub import snapshot_download; snapshot_download(repo_id='${upstream}', revision='${revision}', allow_patterns=['*.safetensors','*.json','*.txt','*.model','*.tiktoken','*.jinja'])" >/dev/null
echo launch
docker network create --internal "$net" >/dev/null
mkdir -p "$secrets"
chmod 0700 "$secrets"
SGLANG_API_KEY=$(openssl rand -hex 32)
printf %s "$SGLANG_API_KEY" >"$secrets/model_sglang_key"
printf %s "$SGLANG_API_KEY" >"$secrets/worker_sglang_key"
printf %s "$YOLO_WORKER_TOKEN" >"$secrets/worker_token"
unset SGLANG_API_KEY YOLO_WORKER_TOKEN
if [ "$(id -u)" -eq 0 ]; then
  chmod 0400 "$secrets/model_sglang_key"
  chown 1000:1000 "$secrets/worker_sglang_key" "$secrets/worker_token"
  chmod 0400 "$secrets/worker_sglang_key" "$secrets/worker_token"
  worker_user="1000:1000"
else
  chmod 0444 "$secrets/model_sglang_key"
  chmod 0400 "$secrets/worker_sglang_key" "$secrets/worker_token"
  worker_user="$(id -u):$(id -g)"
fi
docker run -d --name "$model" --restart unless-stopped \\
  --network "$net" \\
  --gpus '"device=${devices}"' \\
  --shm-size 16g \\
  --read-only --tmpfs /tmp:rw,nosuid,size=4g --tmpfs /root/.triton:rw,nosuid,size=2g \\
  --tmpfs /root/.cache:rw,nosuid,size=4g --tmpfs /root/.nv:rw,nosuid,size=1g \\
  --cap-drop ALL --security-opt no-new-privileges --pids-limit 4096 --memory ${memoryGb}g \\
  --mount "type=volume,source=$cache,target=/root/.cache/huggingface,readonly" \\
  --mount "type=bind,source=$secrets/model_sglang_key,target=/run/secrets/sglang_key,readonly" \\
  --env HF_HUB_OFFLINE=1 --env TRANSFORMERS_OFFLINE=1 --env HF_HUB_DISABLE_TELEMETRY=1 \\
  --entrypoint /bin/sh ${SGLANG_IMAGE} -c 'exec python3 -m sglang.launch_server --host 0.0.0.0 --port 8000 --model-path "${upstream}" --revision "${revision}" --served-model-name "${upstream}" --api-key "$(cat /run/secrets/sglang_key)" --tp ${tp} --mem-fraction-static ${memory / 100} --context-length ${context} --max-running-requests ${capacity} --load-format safetensors' >/dev/null
echo warmup
deadline=$((SECONDS + 3600))
until docker exec "$model" python3 -c "import urllib.request; key=open('/run/secrets/sglang_key').read().strip(); req=urllib.request.Request('http://127.0.0.1:8000/v1/models', headers={'Authorization':'Bearer '+key}); urllib.request.urlopen(req, timeout=5)" >/dev/null 2>&1; do
  [ "$SECONDS" -lt "$deadline" ]
  [ "$(docker inspect -f '{{.State.Running}} {{.RestartCount}}' "$model")" = 'true 0' ]
  sleep 5
done
echo pair
file=$(mktemp)
trap 'rm -f "$file"' EXIT
printf %s '${workerB64}' | base64 -d >"$file"
chmod 0444 "$file"
YOLO_SITE=$(printf %s '${Buffer.from(siteUrl.origin).toString('base64')}' | base64 -d)
export YOLO_SITE
docker create --name "$worker" --restart unless-stopped --user "$worker_user" \\
  --read-only --tmpfs /tmp:rw,noexec,nosuid,size=64m \\
  --cap-drop ALL --security-opt no-new-privileges --pids-limit 128 --memory 512m \\
  --mount "type=bind,source=$secrets/worker_token,target=/run/secrets/worker_token,readonly" \\
  --mount "type=bind,source=$secrets/worker_sglang_key,target=/run/secrets/sglang_key,readonly" \\
  --env YOLO_SITE \\
  --env YOLO_WORKER_TOKEN_FILE=/run/secrets/worker_token \\
  --env YOLO_UPSTREAM_KEY_FILE=/run/secrets/sglang_key \\
  --env YOLO_ALLOW_DOCKER_INTERNAL=true \\
  --env "YOLO_UPSTREAM=http://$model:8000/v1" \\
  --env "YOLO_MODEL=${upstream}" \\
  --env YOLO_MAX_CONCURRENCY=${capacity} \\
  --env YOLO_MAX_REQUEST_BYTES=${maxBytes} \\
  --env YOLO_MAX_RPM=${maxRpm} \\
  --env YOLO_ALLOW_TOOLS=${allowTools} \\
  --env YOLO_ALLOW_IMAGES=${allowImages} \\
  --env YOLO_VERIFY_UPSTREAM_MODEL=true \\
${maxTokensLine}  ${NODE_IMAGE} node /worker.mjs >/dev/null
docker network connect "$net" "$worker"
docker cp "$file" "$worker:/worker.mjs"
docker start "$worker" >/dev/null
echo done
`;
}

export function verifyReleaseArtifact(manifestPath, publicKeyPath, artifactPath) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const pubKey = readFileSync(publicKeyPath, 'utf8');
  const bytes = readFileSync(artifactPath);
  const actualSha = createHash('sha256').update(bytes).digest('hex');
  const name = artifactPath.replaceAll('\\', '/').split('/').pop();
  const expectedSha = name === 'agent.mjs' ? manifest.agent : manifest.worker;
  if (!expectedSha || actualSha !== expectedSha) {
    return { ok: false, reason: 'sha256_mismatch', actualSha, expectedSha: expectedSha ?? null };
  }
  const payload = Buffer.from(JSON.stringify({
    version: manifest.version,
    worker: manifest.worker,
    agent: manifest.agent,
    signedAt: manifest.signedAt,
  }), 'utf8');
  const sigOk = verify(null, payload, pubKey, Buffer.from(manifest.signature, 'base64'));
  return { ok: sigOk, reason: sigOk ? 'verified' : 'invalid_signature', actualSha, expectedSha, version: manifest.version };
}

export function handleAgentIntent(intent, policy, state) {
  const { action } = intent;
  if (action === 'status') {
    return { ok: true, data: { version: AGENT_VERSION, policy, deployments: state.deployments ?? [], droplets: state.droplets ?? [] } };
  }
  if (action === 'cloud_status') {
    if (!policy.allowCloudStatus) return { ok: false, code: 'policy_denied', message: 'Local policy denies cloud status queries.' };
    return { ok: true, data: { droplets: state.droplets ?? [] } };
  }
  if (action === 'deploy') {
    if (!policy.allowRemoteDeploy) {
      return { ok: false, code: 'policy_denied', message: 'Local policy denies remote deploy intents. Run agent.mjs deploy locally or enable allowRemoteDeploy.' };
    }
    const host = intent.params?.host;
    if (typeof host !== 'string' || !policy.allowedHosts.includes(host)) {
      return { ok: false, code: 'policy_denied', message: 'Target host is not in the local agent allowedHosts list.' };
    }
    return { ok: false, code: 'interactive_required', message: 'Run agent.mjs deploy locally with YOLO_WORKER_TOKEN set in your shell.' };
  }
  if (action === 'undeploy') {
    if (!policy.allowRemoteUndeploy) {
      return { ok: false, code: 'policy_denied', message: 'Local policy denies remote undeploy intents.' };
    }
    return { ok: false, code: 'interactive_required', message: 'Run agent.mjs undeploy locally.' };
  }
  return { ok: false, code: 'policy_denied', message: 'Action not allowed by local agent policy.' };
}

function statePath() {
  return process.env.YOLO_AGENT_STATE || join(homedir(), '.config', 'yolo-agent', 'state.json');
}

function readState() {
  const file = statePath();
  if (!existsSync(file)) return { deployments: [], droplets: [] };
  return JSON.parse(readFileSync(file, 'utf8'));
}

function writeStateAtomic(state) {
  const file = statePath();
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.state.${process.pid}.${randomUUID()}.tmp`);
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, file);
}

async function withStateLock(fn) {
  const file = statePath();
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockFile = file + '.lock';
  let fd;
  const deadline = Date.now() + 5_000;
  while (fd === undefined) {
    try {
      fd = openSync(lockFile, 'wx', 0o600);
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        if (Date.now() - statSync(lockFile).mtimeMs > 60_000) unlinkSync(lockFile);
      } catch {}
      if (Date.now() >= deadline) throw new Error('Timed out waiting for local agent state lock.');
      await delay(50);
    }
  }
  try {
    return await fn();
  } finally {
    try { closeSync(fd); } catch {}
    try { unlinkSync(lockFile); } catch {}
  }
}

function parseArgs(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) flags[key] = true;
      else { flags[key] = next; i++; }
    } else pos.push(token);
  }
  return { pos, flags };
}

function validateHostAndKey(host, hostKey) {
  if (typeof host !== 'string' || !isIPv4(host) || blocked.check(host)) {
    throw new Error('Target host must be a public IPv4 address.');
  }
  const match = typeof hostKey === 'string' && hostKey.trim().match(/^ssh-ed25519[ \t]+([A-Za-z0-9+/]{68})(?:[ \t]+[^\r\n]*)?$/);
  if (!match || !match[1].startsWith('AAAAC3NzaC1lZDI1NTE5AAAAI')) {
    throw new Error('Provide an ssh-ed25519 host public key verified from your GPU console.');
  }
  return { host, hostKey: 'ssh-ed25519 ' + match[1] };
}

async function doApi(token, path, method = 'GET', body) {
  const res = await fetch(`https://api.digitalocean.com/v2/${path}`, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`DigitalOcean API returned HTTP ${res.status}.`);
  }
  return res.status === 204 ? {} : res.json();
}

// Reconcile local state against live DigitalOcean GPU Droplets tagged yolo-local-*
// so interrupted creations or stale state files can never orphan billable GPUs.
async function reconcileDroplets(token, state) {
  const res = await doApi(token, 'droplets?type=gpus&per_page=200');
  const live = (res.droplets || []).filter(d => Array.isArray(d.tags) && d.tags.some(t => String(t).startsWith('yolo-local-')));
  const liveIds = new Set(live.map(d => d.id));
  for (const d of live) {
    const marker = d.tags.find(t => String(t).startsWith('yolo-local-'));
    const existing = state.droplets.find(item => item.marker === marker || item.remote === d.id);
    if (existing) {
      existing.remote = d.id;
      existing.status = d.status || existing.status;
    } else {
      const createdAt = Date.parse(d.created_at) || Date.now();
      state.droplets.push({
        id: marker.slice('yolo-local-'.length),
        marker,
        name: d.name,
        size: d.size_slug || d.size?.slug || 'unknown',
        region: d.region?.slug || 'unknown',
        image: d.image?.id ?? null,
        hourly: Number(d.size?.price_hourly || 5),
        remote: d.id,
        status: d.status || 'active',
        createdAt,
        expiresAt: createdAt + 3_600_000,
        maxHours: 1,
        recovered: true,
      });
    }
  }
  for (const item of state.droplets) {
    if (item.status !== 'destroyed' && item.remote != null && !liveIds.has(item.remote)) {
      item.status = 'destroyed';
    }
  }
  return state;
}

async function reapExpiredDroplets(token) {
  return withStateLock(async () => {
    const state = readState();
    await reconcileDroplets(token, state);
    const now = Date.now();
    let reaped = 0;
    for (const d of state.droplets) {
      if (d.status !== 'destroyed' && d.remote && now >= d.expiresAt) {
        await doApi(token, `droplets/${d.remote}`, 'DELETE');
        d.status = 'destroyed';
        reaped++;
        console.log(`Auto-destroyed expired Droplet ${d.name} (${d.remote}).`);
      }
    }
    writeStateAtomic(state);
    return reaped;
  });
}

async function cloudCommand(sub, flags) {
  const token = process.env.DIGITALOCEAN_TOKEN?.trim();
  if (sub === 'status') {
    const state = token && !flags.offline
      ? await withStateLock(async () => {
          const s = readState();
          await reconcileDroplets(token, s);
          writeStateAtomic(s);
          return s;
        })
      : readState();
    const now = Date.now();
    for (const d of state.droplets) {
      const expired = d.status !== 'destroyed' && now >= d.expiresAt;
      console.log(`${d.id}  ${d.name}  ${d.size}  ${d.region}  $${d.hourly}/hr  status=${d.status}  expires=${new Date(d.expiresAt).toISOString()}${expired ? '  [EXPIRED]' : ''}`);
    }
    if (!state.droplets.length) console.log('No locally tracked Droplets.');
    return;
  }
  if (!token) throw new Error('Set DIGITALOCEAN_TOKEN locally (never send it to any website).');
  if (sub === 'catalog') {
    const [{ sizes }, { images }] = await Promise.all([
      doApi(token, 'sizes?per_page=200'),
      doApi(token, 'images?type=distribution&per_page=200'),
    ]);
    const gpus = (sizes || []).filter(s => s.available && (String(s.slug).startsWith('gpu-') || s.gpu_info?.count));
    console.log('GPU sizes:');
    for (const g of gpus) console.log(`  ${g.slug}\t$${g.price_hourly}/hr\tregions=${(g.regions || []).join(',')}`);
    const gpuImgs = (images || []).filter(i => /gpu|ubuntu/i.test(String(i.slug || i.name || '')));
    console.log('\nImages (pass slug or numeric ID to --image):');
    for (const img of gpuImgs.slice(0, 20)) console.log(`  ${img.slug || img.id}\tid=${img.id}\t${img.name}`);
    return;
  }
  if (sub === 'provision') {
    const policy = loadAgentPolicy(flags.policy);
    const limits = resolveCloudLimits(policy, flags);
    const requestedHours = flags['max-hours'] ? Number(flags['max-hours']) : limits.maxHours;
    if (!Number.isInteger(requestedHours) || requestedHours < 1) throw new Error('Invalid --max-hours.');
    const name = String(flags.name || '');
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) throw new Error('Invalid Droplet name.');
    if (flags.confirm !== `CREATE ${name}`) throw new Error(`Pass --confirm "CREATE ${name}" to authorize charges.`);
    const sizeSlug = String(flags.size || '');
    const region = String(flags.region || '');
    const imageRaw = String(flags.image || '').trim();
    const isNumImg = /^\d+$/.test(imageRaw) && Number(imageRaw) > 0;
    const isSlugImg = /^[a-z0-9][a-z0-9._-]{1,63}$/.test(imageRaw);
    if (!isNumImg && !isSlugImg) throw new Error('Pass a valid DigitalOcean --image slug or numeric ID from `agent.mjs cloud catalog`.');
    const imageRef = isNumImg ? Number(imageRaw) : imageRaw;
    const pubPath = String(flags['ssh-key-pub'] || '');
    if (!pubPath || !existsSync(pubPath)) throw new Error('Pass --ssh-key-pub <path-to-ed25519.pub>.');
    const pubKey = readFileSync(pubPath, 'utf8').trim().split(/\s+/, 2).join(' ');

    await withStateLock(async () => {
      const state = readState();
      await reconcileDroplets(token, state);
      const { sizes } = await doApi(token, 'sizes?per_page=200');
      const tier = (sizes || []).find(s => s.slug === sizeSlug && s.available && (s.regions || []).includes(region));
      if (!tier) throw new Error('Requested GPU size is unavailable in that region.');
      const imgRes = await doApi(token, `images/${encodeURIComponent(String(imageRef))}`);
      const imgRegions = imgRes?.image?.regions || [];
      if (!imgRes?.image || (Array.isArray(imgRegions) && imgRegions.length && !imgRegions.includes(region))) {
        throw new Error(`Image ${imageRef} is not available in region ${region}.`);
      }
      const budget = evaluateCloudBudget(Number(tier.price_hourly), requestedHours, state.droplets, limits);
      const keysRes = await doApi(token, 'account/keys?per_page=200');
      let sshKey = (keysRes.ssh_keys || []).find(k => String(k.public_key).trim().split(/\s+/, 2).join(' ') === pubKey);
      if (!sshKey) {
        const createdKey = await doApi(token, 'account/keys', 'POST', { name: `yolo-local-${randomUUID().slice(0, 8)}`, public_key: pubKey });
        sshKey = createdKey.ssh_key;
      }
      const localId = randomUUID();
      const marker = `yolo-local-${localId}`;
      const record = {
        id: localId, marker, name, size: sizeSlug, region, image: imageRef, hourly: Number(tier.price_hourly),
        remote: null, status: 'creating', createdAt: Date.now(), expiresAt: budget.expiresAt, maxHours: requestedHours,
      };
      state.droplets.push(record);
      writeStateAtomic(state);
      const created = await doApi(token, 'droplets', 'POST', {
        name, size: sizeSlug, region, image: imageRef, ssh_keys: [sshKey.id], tags: [marker], backups: false,
      });
      record.remote = created.droplet?.id ?? null;
      record.status = created.droplet?.status ?? 'active';
      writeStateAtomic(state);
      console.log(JSON.stringify({ created: record, projectedUsd: budget.projectedUsd }, null, 2));
    });
    return;
  }
  if (sub === 'destroy') {
    await withStateLock(async () => {
      const state = readState();
      await reconcileDroplets(token, state);
      const target = state.droplets.find(d => d.id === flags.id || d.name === flags.name);
      if (!target || !target.remote) throw new Error('Tracked Droplet not found.');
      if (flags.confirm !== target.name) throw new Error(`Pass --confirm ${target.name} to destroy.`);
      await doApi(token, `droplets/${target.remote}`, 'DELETE');
      target.status = 'destroyed';
      writeStateAtomic(state);
      console.log(`Destroyed Droplet ${target.name} (${target.remote}).`);
    });
    return;
  }
  if (sub === 'reap') {
    const reaped = await reapExpiredDroplets(token);
    console.log(`Reaped ${reaped} expired Droplet(s).`);
    return;
  }
  throw new Error('Usage: agent.mjs cloud <catalog|status|provision|destroy|reap>');
}

async function runLocalSsh(flags, script) {
  const { host, hostKey } = validateHostAndKey(flags.host, flags['host-key']);
  const user = String(flags.user || 'ubuntu');
  const port = Number(flags.port || 22);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('SSH --port must be an integer between 1 and 65535.');
  }
  const sshKeyPath = String(flags['ssh-key'] || '');
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) throw new Error('Invalid SSH username.');
  if (!sshKeyPath || !existsSync(sshKeyPath)) throw new Error('Pass --ssh-key <local-private-key-path>.');
  const knownFile = join(dirname(statePath()), `known-${randomUUID()}.hosts`);
  mkdirSync(dirname(knownFile), { recursive: true, mode: 0o700 });
  const hostEntry = port === 22 ? host : `[${host}]:${port}`;
  writeFileSync(knownFile, `${hostEntry} ${hostKey}\n`, { mode: 0o600 });
  const sshBin = process.platform === 'win32' ? 'ssh.exe' : '/usr/bin/ssh';
  const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const args = [
    '-4', '-T', '-F', nullDev,
    '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none',
    '-o', 'ForwardAgent=no', '-o', 'StrictHostKeyChecking=yes', '-o', 'HostKeyAlgorithms=ssh-ed25519',
    '-o', `GlobalKnownHostsFile=${nullDev}`, '-o', `UserKnownHostsFile=${knownFile}`,
    '-o', 'ClearAllForwardings=yes', '-o', 'ConnectTimeout=15',
    '-i', sshKeyPath, '-p', String(port), '-l', user, host, 'bash -se',
  ];
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(sshBin, args, { stdio: ['pipe', 'inherit', 'inherit'] });
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(new Error(`SSH exited with code ${code}`)));
      child.stdin.end(script);
    });
  } finally {
    try { unlinkSync(knownFile); } catch {}
  }
}

async function connectControlPlane(flags) {
  const siteRaw = process.env.YOLO_SITE;
  const token = process.env.YOLO_AGENT_TOKEN;
  const site = URL.parse(siteRaw || '');
  if (!site || site.pathname !== '/' || (site.protocol !== 'https:' && !['127.0.0.1', '[::1]', 'localhost'].includes(site.hostname))) {
    throw new Error('Set YOLO_SITE to an HTTPS origin (or loopback for local testing).');
  }
  if (!/^yg_[\w-]{43}$/.test(token || '')) throw new Error('Set YOLO_AGENT_TOKEN from the Fleet Local Agent console.');
  const policy = loadAgentPolicy(flags.policy || process.env.YOLO_AGENT_POLICY_FILE);
  site.protocol = site.protocol === 'https:' ? 'wss:' : 'ws:';
  site.pathname = '/connect-agent';

  const shutdown = new AbortController();
  process.once('SIGINT', () => shutdown.abort());
  process.once('SIGTERM', () => shutdown.abort());

  // Automatically enforce local rental expirations while the agent stays running.
  let reapTimer;
  if (process.env.DIGITALOCEAN_TOKEN?.trim() && !flags['no-auto-reap']) {
    reapTimer = setInterval(() => {
      void reapExpiredDroplets(process.env.DIGITALOCEAN_TOKEN.trim()).catch(err => {
        console.error('Periodic Droplet reap warning:', err.message);
      });
    }, 60_000).unref();
  }

  let backoff = 1000;
  try {
    while (!shutdown.signal.aborted) {
      const ws = new WebSocket(site);
      const code = await new Promise(resolve => {
        let settled = false;
        let watchdog = setTimeout(() => ws.close(), 15_000);
        const finish = closeCode => {
          if (settled) return;
          settled = true;
          clearTimeout(watchdog);
          shutdown.signal.removeEventListener('abort', stop);
          resolve(closeCode);
        };
        const stop = () => ws.close();
        shutdown.signal.addEventListener('abort', stop, { once: true });
        ws.onopen = () => {
          ws.send(JSON.stringify({
            type: 'agent_pair',
            token,
            version: AGENT_VERSION,
            policy,
            state: readState(),
          }));
        };
        ws.onmessage = ({ data }) => {
          if (typeof data !== 'string') return ws.close();
          let frame;
          try { frame = JSON.parse(data); } catch { return ws.close(); }
          clearTimeout(watchdog);
          watchdog = setTimeout(() => ws.close(), 55_000);
          if (frame.type === 'agent_paired') {
            backoff = 1000;
            console.log('Local management agent connected.');
          } else if (frame.type === 'ping') {
            ws.send(JSON.stringify({ type: 'pong' }));
          } else if (frame.type === 'intent' && typeof frame.id === 'string') {
            const outcome = handleAgentIntent(frame, policy, readState());
            ws.send(JSON.stringify({ type: 'result', id: frame.id, ...outcome }));
          }
        };
        ws.onerror = () => ws.close();
        ws.onclose = event => finish(event.code);
      });
      if (shutdown.signal.aborted) break;
      if (code === 4001) {
        console.error('Agent token rejected or revoked.');
        process.exitCode = 1;
        break;
      }
      await delay(backoff, undefined, { signal: shutdown.signal }).catch(() => {});
      backoff = Math.min(30_000, backoff * 2);
    }
  } finally {
    if (reapTimer) clearInterval(reapTimer);
  }
}

async function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  if (flags.version || pos[0] === 'version') {
    console.log(`yolo-agent ${AGENT_VERSION}`);
    return;
  }
  const cmd = pos[0];
  if (cmd === 'verify') {
    const result = verifyReleaseArtifact(String(flags.manifest), String(flags.pubkey), String(flags.file));
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (cmd === 'cloud') {
    await cloudCommand(pos[1], flags);
    return;
  }
  if (cmd === 'connect') {
    await connectControlPlane(flags);
    return;
  }
  if (cmd === 'deploy') {
    if (flags.script) {
      throw new Error('Executing arbitrary --script files is disabled. Pass --id, --upstream, --revision, and --site so agent.mjs builds the hardened recipe locally.');
    }
    const workerToken = process.env.YOLO_WORKER_TOKEN?.trim() || '';
    if (!/^yw_[\w-]{43}$/.test(workerToken)) {
      throw new Error('Set YOLO_WORKER_TOKEN in your local environment before running agent.mjs deploy.');
    }
    const script = buildHardenedRecipe(String(flags.id || ''), {
      upstream: String(flags.upstream || ''),
      revision: String(flags.revision || ''),
      site: String(flags.site || process.env.YOLO_SITE || ''),
      gpu: flags.gpu !== undefined ? Number(flags.gpu) : 0,
      tp: flags.tp !== undefined ? Number(flags.tp) : 1,
      memory: flags.memory !== undefined ? Number(flags.memory) : 85,
      memoryGb: flags['memory-gb'] !== undefined ? Number(flags['memory-gb']) : 64,
      capacity: flags.capacity !== undefined ? Number(flags.capacity) : 4,
      context: flags.context !== undefined ? Number(flags.context) : 8192,
      maxRequestBytes: flags['max-request-bytes'] !== undefined ? Number(flags['max-request-bytes']) : 4 * 1024 * 1024,
      maxRpm: flags['max-rpm'] !== undefined ? Number(flags['max-rpm']) : 120,
      maxTokens: flags['max-tokens'] !== undefined ? Number(flags['max-tokens']) : null,
      allowTools: flags['allow-tools'] !== 'false',
      allowImages: flags['allow-images'] !== 'false',
    });
    // Pass worker token strictly in the private SSH stdin stream (zero CLI argv / disk persistence).
    await runLocalSsh(flags, `YOLO_WORKER_TOKEN='${workerToken}'\n` + script);
    return;
  }
  if (cmd === 'undeploy') {
    if (flags.script) {
      throw new Error('Executing arbitrary --script files is disabled. Pass --id <deploymentId>.');
    }
    const script = buildHardenedRecipe(String(flags.id || ''));
    await runLocalSsh(flags, script);
    return;
  }
  console.log(`Yolo Auto Community Local Management Agent v${AGENT_VERSION}
Commands:
  agent.mjs --version
  agent.mjs verify --manifest <file> --pubkey <pem> --file <worker.mjs|agent.mjs>
  agent.mjs connect [--policy <policy.json>] [--no-auto-reap]
  agent.mjs deploy --id <deploy-id> --upstream <org/model> --revision <40-hex-sha> --site <https://...> \\
      --host <ipv4> --user <user> --host-key "<ssh-ed25519 ...>" --ssh-key <keyfile>
  agent.mjs undeploy --id <deploy-id> --host <ipv4> --user <user> --host-key "<ssh-ed25519 ...>" --ssh-key <keyfile>
  agent.mjs cloud <catalog|status|provision|destroy|reap>`);
}

const isMain = process.argv[1] && new URL(import.meta.url).pathname.endsWith(process.argv[1].replaceAll('\\', '/').split('/').pop());
if (isMain) {
  await main().catch(err => {
    console.error(err.message || err);
    process.exitCode = 1;
  });
}
