import { readFileSync } from 'node:fs';
import { HttpError } from '../http.ts';

// Updated to SGLang v1.0.1 (fixes CVE-2026-15978 / GHSA-cpqq-22v3-2wfm)
// and Node.js 24.22.3-bookworm-slim (includes November 2026 security updates).
export const image = 'docker.io/lmsysorg/sglang:v1.0.1@sha256:a5e89fd879e37fe08dedf8f764c3a9af54a018350b5e316b73f4dea3942f1850';
export const nodeImage = 'docker.io/library/node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530';

export const stages: Record<string, string> = {
  lock: 'Checking Docker and acquiring the deployment lock',
  pull: 'Pulling pinned SGLang v1.0.1 and Node 24.22.3 images',
  fetch: 'Fetching pinned Hugging Face model revision',
  stop: 'Removing prior paired containers and internal network',
  launch: 'Starting isolated offline SGLang inference container',
  warmup: 'Loading weights and waiting for authenticated local model health',
  pair: 'Starting non-root read-only outbound worker container',
  done: 'Deployment completed',
};

export function hubModel(model: string) {
  const parts = model.split('/');
  if (parts.length !== 2 || parts.some(part => !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,95}$/.test(part) || /--|\.\.|[.-]$|\.git$/.test(part))) {
    throw new HttpError(400, 'invalid_hub_model', 'Choose an endpoint with a public Hugging Face upstream such as Qwen/Qwen3-8B.');
  }
  return model;
}

export function hubRevision(revision: unknown): string {
  if (typeof revision !== 'string' || !/^[0-9a-f]{40}$/.test(revision.trim())) {
    throw new HttpError(400, 'invalid_revision', 'Pin an explicit 40-character lowercase hex Hugging Face commit SHA.');
  }
  return revision.trim();
}

export type Launch = {
  gpu: number;
  tp: number;
  memory: number;
  memoryGb?: number;
  context: number;
  upstream: string;
  revision: string;
  capacity: number;
  site: string;
  maxRequestBytes?: number;
  maxTokens?: number | null;
  maxRpm?: number;
  allowTools?: boolean;
  allowImages?: boolean;
};

// Hardened two-stage, two-network recipe intended to be executed locally by the
// model owner's machine (never by the central router).
// 1. Weight prefetch pulls an explicit pinned commit SHA into a volume.
// 2. Inference container runs on an --internal Docker network (zero outbound internet),
//    offline mode, read-only rootfs, dropped capabilities, PID/memory caps, and random API key.
// 3. Outbound worker runs non-root, read-only, dropped capabilities, with independent local policy.
// Note: YOLO_WORKER_TOKEN is read from the local host environment at runtime, never embedded in scripts.
export function recipe(id: string, launch?: Launch) {
  if (!/^[a-z0-9][a-z0-9-]{2,63}$/.test(id)) {
    throw new HttpError(400, 'invalid_deployment_id', 'Deployment ID must be 3 to 64 lowercase alphanumeric or hyphen characters.');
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
  const upstream = hubModel(launch.upstream);
  const revision = hubRevision(launch.revision);
  const { gpu, tp, memory, capacity, context, site } = launch;
  const memoryGb = launch.memoryGb ?? 64;
  if (!Number.isInteger(gpu) || gpu < 0 || gpu > 15 || ![1, 2, 4, 8].includes(tp) || gpu + tp > 16) {
    throw new HttpError(400, 'invalid_gpu', 'Select 1, 2, 4 or 8 consecutive GPUs from device 0 through 15.');
  }
  if (!Number.isInteger(memory) || memory < 10 || memory > 95 || !Number.isInteger(memoryGb) || memoryGb < 4 || memoryGb > 2048) {
    throw new HttpError(400, 'invalid_memory', 'Check VRAM percentage (10-95) and container RAM limit (4-2048 GiB).');
  }
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 64 || !Number.isInteger(context) || context < 128 || context > 16_777_216) {
    throw new HttpError(400, 'invalid_setting', 'Check context length and worker capacity.');
  }
  const siteUrl = URL.parse(site);
  if (!siteUrl || siteUrl.pathname !== '/' || (siteUrl.protocol !== 'https:' && !['127.0.0.1', '[::1]', 'localhost'].includes(siteUrl.hostname))) {
    throw new HttpError(400, 'invalid_site', 'Set site to an HTTPS origin (or loopback for local testing).');
  }
  const devices = Array.from({ length: tp }, (_, index) => gpu + index).join(',');
  const workerB64 = readFileSync(new URL('../../public/worker.mjs', import.meta.url)).toString('base64');
  const maxBytes = launch.maxRequestBytes ?? 4 * 1024 * 1024;
  const maxRpm = launch.maxRpm ?? 120;
  const allowTools = launch.allowTools !== false ? 'true' : 'false';
  const allowImages = launch.allowImages !== false ? 'true' : 'false';
  const maxTokensLine = launch.maxTokens ? `  --env YOLO_MAX_TOKENS=${launch.maxTokens} \\\n` : '';

  return base + `if [ -z "\${YOLO_WORKER_TOKEN:-}" ] && [ ! -t 0 ]; then
  IFS= read -r YOLO_WORKER_TOKEN || true
fi
if [ -z "\${YOLO_WORKER_TOKEN:-}" ]; then
  echo "Set YOLO_WORKER_TOKEN in your local environment or pass it on stdin before running this script." >&2
  exit 1
fi
echo pull
docker pull ${image} >/dev/null
docker pull ${nodeImage} >/dev/null
` + stop + `echo fetch
docker volume create "$cache" >/dev/null
docker run --rm --name "$fetch" \\
  --cap-drop ALL --security-opt no-new-privileges --pids-limit 256 --memory 8g \\
  --mount "type=volume,source=$cache,target=/root/.cache/huggingface" \\
  --env HF_HUB_DISABLE_TELEMETRY=1 \\
  --entrypoint python3 ${image} -c "from huggingface_hub import snapshot_download; snapshot_download(repo_id='${upstream}', revision='${revision}', allow_patterns=['*.safetensors','*.json','*.txt','*.model','*.tiktoken','*.jinja'])" >/dev/null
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
  --entrypoint /bin/sh ${image} -c 'exec python3 -m sglang.launch_server --host 0.0.0.0 --port 8000 --model-path "${upstream}" --revision "${revision}" --served-model-name "${upstream}" --api-key "$(cat /run/secrets/sglang_key)" --tp ${tp} --mem-fraction-static ${memory / 100} --context-length ${context} --max-running-requests ${capacity} --load-format safetensors' >/dev/null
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
${maxTokensLine}  ${nodeImage} node /worker.mjs >/dev/null
docker network connect "$net" "$worker"
docker cp "$file" "$worker:/worker.mjs"
docker start "$worker" >/dev/null
echo done
`;
}
