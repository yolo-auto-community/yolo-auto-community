#!/usr/bin/env node
// Yolo Auto Community standalone outbound GPU connector (Node 24+, zero dependencies).
// Set YOLO_SITE, YOLO_WORKER_TOKEN (or YOLO_WORKER_TOKEN_FILE), YOLO_UPSTREAM (the /v1 base),
// and optionally YOLO_UPSTREAM_KEY (or YOLO_UPSTREAM_KEY_FILE) plus independent local resource
// policy env vars or YOLO_POLICY_FILE.
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

export const CONNECTOR_VERSION = '1.1.0';
const DEFAULT_MAX_TOKENS = 8192;
const MAX_CONSECUTIVE_MALFORMED = 20;
const DOCKER_INTERNAL_MODEL = /^yolo-[a-z0-9][a-z0-9-]{2,63}-model$/;

function parseBool(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw === 'boolean') return raw;
  const v = String(raw).trim().toLowerCase();
  if (v === 'true' || v === '1' || v === 'yes') return true;
  if (v === 'false' || v === '0' || v === 'no') return false;
  return fallback;
}

function parseIntBound(raw, fallback, min, max, name) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return n;
}

export function readSecretValue(env, envKey, fileEnvKey) {
  const file = env[fileEnvKey];
  if (typeof file === 'string' && file.trim()) {
    return readFileSync(file.trim(), 'utf8').trim();
  }
  return typeof env[envKey] === 'string' ? env[envKey].trim() : '';
}

export function validateEndpointUrl(raw, name, { allowDockerInternal = false } = {}) {
  const url = URL.parse(raw || '');
  if (!url || url.username || url.password || url.search || url.hash || url.href.includes('?') || url.href.includes('#')) {
    throw new Error(`Set ${name} to a clean URL without credentials, query or fragment.`);
  }
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:') {
    if (['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) return url;
    if (allowDockerInternal && DOCKER_INTERNAL_MODEL.test(url.hostname) && url.port === '8000' && /^\/v1\/?$/.test(url.pathname)) {
      return url;
    }
  }
  throw new Error(`Set ${name} to an HTTPS or HTTP loopback URL (or a paired yolo-<id>-model:8000/v1 container when YOLO_ALLOW_DOCKER_INTERNAL=true).`);
}

export function loadLocalPolicy(env = process.env) {
  let filePolicy = {};
  if (env.YOLO_POLICY_FILE) {
    const raw = JSON.parse(readFileSync(env.YOLO_POLICY_FILE, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('YOLO_POLICY_FILE must contain a JSON object.');
    }
    filePolicy = raw;
  }
  const pick = (envKey, fileKey) => env[envKey] !== undefined ? env[envKey] : filePolicy[fileKey];
  const maxTokensRaw = pick('YOLO_MAX_TOKENS', 'maxTokens');
  const explicitMaxTokens = maxTokensRaw !== undefined && maxTokensRaw !== null && maxTokensRaw !== '';
  const maxTokens = explicitMaxTokens
    ? parseIntBound(maxTokensRaw, DEFAULT_MAX_TOKENS, 1, 1_000_000, 'YOLO_MAX_TOKENS')
    : DEFAULT_MAX_TOKENS;
  // When YOLO_MAX_TOKENS is explicitly set, default to rejecting requests above it.
  // When using the built-in 8192 safety ceiling, default to clamping so large-context callers still work safely.
  const defaultMode = explicitMaxTokens ? 'reject' : 'clamp';
  const mode = String(pick('YOLO_MAX_TOKENS_MODE', 'maxTokensMode') ?? defaultMode).trim().toLowerCase();
  if (mode !== 'reject' && mode !== 'clamp') {
    throw new Error('YOLO_MAX_TOKENS_MODE must be reject or clamp.');
  }
  const pinnedRaw = pick('YOLO_MODEL', 'pinnedModel');
  const pinnedModel = typeof pinnedRaw === 'string' && pinnedRaw.trim() ? pinnedRaw.trim() : null;
  return {
    maxConcurrency: parseIntBound(pick('YOLO_MAX_CONCURRENCY', 'maxConcurrency'), 4, 1, 64, 'YOLO_MAX_CONCURRENCY'),
    maxRequestBytes: parseIntBound(pick('YOLO_MAX_REQUEST_BYTES', 'maxRequestBytes'), 4 * 1024 * 1024, 1024, 20_971_520, 'YOLO_MAX_REQUEST_BYTES'),
    maxResponseBytes: parseIntBound(pick('YOLO_MAX_RESPONSE_BYTES', 'maxResponseBytes'), 5 * 1024 * 1024, 4096, 50_000_000, 'YOLO_MAX_RESPONSE_BYTES'),
    maxTokens,
    maxTokensMode: mode,
    maxRpm: parseIntBound(pick('YOLO_MAX_RPM', 'maxRpm'), 120, 1, 100_000, 'YOLO_MAX_RPM'),
    requestTimeoutMs: parseIntBound(pick('YOLO_REQUEST_TIMEOUT_MS', 'requestTimeoutMs'), 300_000, 1_000, 3_600_000, 'YOLO_REQUEST_TIMEOUT_MS'),
    idleTimeoutMs: parseIntBound(pick('YOLO_IDLE_TIMEOUT_MS', 'idleTimeoutMs'), 45_000, 1_000, 600_000, 'YOLO_IDLE_TIMEOUT_MS'),
    allowTools: parseBool(pick('YOLO_ALLOW_TOOLS', 'allowTools'), true),
    allowImages: parseBool(pick('YOLO_ALLOW_IMAGES', 'allowImages'), true),
    verifyUpstreamModel: parseBool(pick('YOLO_VERIFY_UPSTREAM_MODEL', 'verifyUpstreamModel'), true),
    allowDockerInternal: parseBool(pick('YOLO_ALLOW_DOCKER_INTERNAL', 'allowDockerInternal'), false),
    pinnedModel,
  };
}

// A job never supplies a URL, headers, model override, arbitrary Jinja template, or executable
// tool. Only validated chat fields and inline image inputs (if permitted by local policy) may reach the GPU.
const allowed = new Set(['model', 'messages', 'stream', 'stream_options', 'max_tokens', 'max_completion_tokens',
  'temperature', 'top_p', 'top_k', 'min_p', 'presence_penalty', 'frequency_penalty', 'repetition_penalty',
  'seed', 'stop', 'logit_bias', 'logprobs', 'top_logprobs', 'verbosity', 'reasoning_effort', 'chat_template_kwargs',
  'tools', 'tool_choice', 'parallel_tool_calls', 'functions', 'function_call', 'response_format']);
const allowedRoles = new Set(['system', 'developer', 'user', 'assistant', 'tool', 'function']);
const allowedMessageFields = new Set([
  'role', 'name', 'content', 'tool_calls', 'tool_call_id', 'function_call', 'reasoning_content', 'reasoning', 'refusal',
]);
const allowedTemplateKeys = new Set(['enable_thinking', 'thinking', 'preserve_thinking', 'reasoning_effort']);
const allowedEfforts = new Set(['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function plainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function localReferences(value, depth = 0) {
  if (!value || typeof value !== 'object') return true;
  if (depth > 64) return false;
  for (const key in value) {
    if (['$ref', '$recursiveRef', '$dynamicRef'].includes(key) &&
      (typeof value[key] !== 'string' || !value[key].startsWith('#'))) return false;
    if (!localReferences(value[key], depth + 1)) return false;
  }
  return true;
}

function finiteInRange(value, min, max) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

export function validateAndApplyPolicy(body, model, policy) {
  if (!plainObject(body)) return { ok: false, status: 400 };
  if (body.model !== model || !Array.isArray(body.messages) || !body.messages.length || body.messages.length > 2048
    || Object.keys(body).some(k => !allowed.has(k))) return { ok: false, status: 400 };
  if (!policy.allowTools && (body.tools != null || body.functions != null || body.tool_choice != null || body.function_call != null)) {
    return { ok: false, status: 400 };
  }

  // Strictly validate chat_template_kwargs so a hostile router cannot inject custom Jinja templates.
  if (body.chat_template_kwargs != null) {
    if (!plainObject(body.chat_template_kwargs)) return { ok: false, status: 400 };
    for (const [k, v] of Object.entries(body.chat_template_kwargs)) {
      if (!allowedTemplateKeys.has(k)) return { ok: false, status: 400 };
      if (k === 'reasoning_effort') {
        if (typeof v !== 'string' || !allowedEfforts.has(v)) return { ok: false, status: 400 };
      } else if (typeof v !== 'boolean') {
        return { ok: false, status: 400 };
      }
    }
  }
  if (body.reasoning_effort != null && (typeof body.reasoning_effort !== 'string' || !allowedEfforts.has(body.reasoning_effort))) {
    return { ok: false, status: 400 };
  }
  if (body.verbosity != null && (typeof body.verbosity !== 'string' || !['low', 'medium', 'high'].includes(body.verbosity))) {
    return { ok: false, status: 400 };
  }
  if (body.stream != null && typeof body.stream !== 'boolean') return { ok: false, status: 400 };
  if (body.logprobs != null && typeof body.logprobs !== 'boolean') return { ok: false, status: 400 };
  if (body.parallel_tool_calls != null && typeof body.parallel_tool_calls !== 'boolean') return { ok: false, status: 400 };
  if (body.stream_options != null) {
    if (!plainObject(body.stream_options) || Object.entries(body.stream_options)
      .some(([k, v]) => k !== 'include_usage' || typeof v !== 'boolean')) return { ok: false, status: 400 };
  }
  if (body.temperature != null && !finiteInRange(body.temperature, 0, 2)) return { ok: false, status: 400 };
  if (body.top_p != null && !finiteInRange(body.top_p, 0, 1)) return { ok: false, status: 400 };
  if (body.top_k != null && (!Number.isInteger(body.top_k) || body.top_k < -1 || body.top_k > 1000)) return { ok: false, status: 400 };
  if (body.min_p != null && !finiteInRange(body.min_p, 0, 1)) return { ok: false, status: 400 };
  if (body.presence_penalty != null && !finiteInRange(body.presence_penalty, -2, 2)) return { ok: false, status: 400 };
  if (body.frequency_penalty != null && !finiteInRange(body.frequency_penalty, -2, 2)) return { ok: false, status: 400 };
  if (body.repetition_penalty != null && !finiteInRange(body.repetition_penalty, 0.1, 10)) return { ok: false, status: 400 };
  if (body.seed != null && !Number.isSafeInteger(body.seed)) return { ok: false, status: 400 };
  if (body.top_logprobs != null && (!Number.isInteger(body.top_logprobs) || body.top_logprobs < 0 || body.top_logprobs > 20)) {
    return { ok: false, status: 400 };
  }
  if (body.stop != null) {
    if (typeof body.stop === 'string') {
      if (body.stop.length > 256) return { ok: false, status: 400 };
    } else if (!Array.isArray(body.stop) || body.stop.length > 8 || body.stop.some(s => typeof s !== 'string' || s.length > 256)) {
      return { ok: false, status: 400 };
    }
  }
  if (body.logit_bias != null) {
    if (!plainObject(body.logit_bias)) return { ok: false, status: 400 };
    const entries = Object.entries(body.logit_bias);
    if (entries.length > 100 || entries.some(([id, bias]) => !/^\d+$/.test(id) || !finiteInRange(bias, -100, 100))) {
      return { ok: false, status: 400 };
    }
  }

  for (const message of body.messages) {
    if (!plainObject(message) || typeof message.role !== 'string' || !allowedRoles.has(message.role)
      || Object.keys(message).some(k => !allowedMessageFields.has(k))) return { ok: false, status: 400 };
    const content = message.content;
    if (typeof content === 'string' || (content == null && message.role === 'assistant')) continue;
    if (!Array.isArray(content) || !content.length) return { ok: false, status: 400 };
    for (const part of content) {
      if (!plainObject(part) || Object.keys(part).length !== 2) return { ok: false, status: 400 };
      if (part.type === 'text' && typeof part.text === 'string') continue;
      if (message.role !== 'user' || part.type !== 'image_url' || !plainObject(part.image_url)
        || typeof part.image_url.url !== 'string'
        || Object.keys(part.image_url).some(k => k !== 'url' && k !== 'detail')
        || !/^data:image\/(png|jpeg|gif|webp);base64,[a-z0-9+/]+=*$/i.test(part.image_url.url)) return { ok: false, status: 400 };
      if (!policy.allowImages) return { ok: false, status: 400 };
    }
  }
  if (body.tools != null && (!Array.isArray(body.tools) || body.tools.some(t => !plainObject(t) || t.type !== 'function'
    || !plainObject(t.function) || typeof t.function.name !== 'string'))) return { ok: false, status: 400 };
  if (body.functions != null && (!Array.isArray(body.functions) || body.functions.some(f => !plainObject(f) || typeof f.name !== 'string'))) {
    return { ok: false, status: 400 };
  }
  if (body.tool_choice != null && !['auto', 'none', 'required'].includes(body.tool_choice)
    && (!plainObject(body.tool_choice) || body.tool_choice.type !== 'function')) return { ok: false, status: 400 };
  if (body.response_format != null && (!plainObject(body.response_format)
    || !['text', 'json_object', 'json_schema'].includes(body.response_format.type))) return { ok: false, status: 400 };
  if (!localReferences(body.tools) || !localReferences(body.functions) || !localReferences(body.response_format)
    || !localReferences(body.tool_choice) || !localReferences(body.function_call)) return { ok: false, status: 400 };

  if (body.max_tokens != null && (!Number.isSafeInteger(body.max_tokens) || body.max_tokens < 1 || body.max_tokens > 16_777_216)) {
    return { ok: false, status: 400 };
  }
  if (body.max_completion_tokens != null
    && (!Number.isSafeInteger(body.max_completion_tokens) || body.max_completion_tokens < 1 || body.max_completion_tokens > 16_777_216)) {
    return { ok: false, status: 400 };
  }

  if (policy.maxTokens != null) {
    const requested = body.max_completion_tokens ?? body.max_tokens;
    if (requested == null) {
      // Enforce the GPU owner's local token ceiling when caller omitted an explicit cap.
      body.max_tokens = policy.maxTokens;
    } else if (requested > policy.maxTokens) {
      if (policy.maxTokensMode === 'reject') return { ok: false, status: 400 };
      if (body.max_completion_tokens != null) body.max_completion_tokens = policy.maxTokens;
      else body.max_tokens = policy.maxTokens;
    }
  }
  return { ok: true, payload: JSON.stringify(body) };
}

async function probeUpstreamModels(upstreamBase, headers) {
  const modelsUrl = new URL(upstreamBase);
  modelsUrl.pathname = '/v1/models';
  try {
    const res = await fetch(modelsUrl, {
      method: 'GET',
      headers: { accept: 'application/json', ...(headers.authorization ? { authorization: headers.authorization } : {}) },
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const data = await res.json();
    if (!data || !Array.isArray(data.data)) return null;
    return data.data.map(item => typeof item?.id === 'string' ? item.id : null).filter(Boolean);
  } catch {
    return null;
  }
}

export async function runWorker() {
  if (process.argv.includes('--version')) {
    console.log(`yolo-worker ${CONNECTOR_VERSION}`);
    return;
  }
  const policy = loadLocalPolicy(process.env);
  if (process.argv.includes('--print-policy')) {
    console.log(JSON.stringify({ version: CONNECTOR_VERSION, policy }, null, 2));
    return;
  }

  let site;
  let upstreamBase;
  try {
    site = validateEndpointUrl(process.env.YOLO_SITE, 'YOLO_SITE');
    upstreamBase = validateEndpointUrl(process.env.YOLO_UPSTREAM, 'YOLO_UPSTREAM', {
      allowDockerInternal: policy.allowDockerInternal,
    });
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  const token = readSecretValue(process.env, 'YOLO_WORKER_TOKEN', 'YOLO_WORKER_TOKEN_FILE');
  const key = readSecretValue(process.env, 'YOLO_UPSTREAM_KEY', 'YOLO_UPSTREAM_KEY_FILE');
  if (site.pathname !== '/' || !/^\/v1\/?$/.test(upstreamBase.pathname) || !/^yw_[\w-]{43}$/.test(token || '')) {
    console.error('Use the site origin, the upstream /v1 base and a worker token from the fleet console.');
    process.exit(1);
  }
  site.protocol = site.protocol === 'https:' ? 'wss:' : 'ws:';
  site.pathname = '/connect';
  const upstream = new URL(upstreamBase);
  upstream.pathname = '/v1/chat/completions';
  const headers = { 'content-type': 'application/json', accept: 'text/event-stream, application/json' };
  if (key) headers.authorization = `Bearer ${key}`;

  const shutdown = new AbortController();
  function stop() {
    shutdown.abort();
    setTimeout(() => process.exit(0), 3_000).unref();
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  const idLength = 36;
  const chunkSize = 64 * 1024;
  let backoff = 1_000;

  async function connect() {
    let upstreamModels = null;
    if (policy.verifyUpstreamModel) {
      upstreamModels = await probeUpstreamModels(upstreamBase, headers);
      if (policy.pinnedModel && upstreamModels && !upstreamModels.includes(policy.pinnedModel)) {
        console.error(`Local upstream does not advertise pinned model ${policy.pinnedModel}. Found: ${upstreamModels.join(', ') || 'none'}.`);
        return 4003;
      }
    }
    const socket = new WebSocket(site);
    const { promise, resolve } = Promise.withResolvers();
    const jobs = new Map();
    let model;
    let pendingBytes = 0;
    let rpmMinute = 0;
    let rpmCount = 0;
    let consecutiveMalformed = 0;
    let closed = false;
    let watchdog = setTimeout(disconnect, 15_000);
    const stopConnection = () => disconnect();
    shutdown.signal.addEventListener('abort', stopConnection, { once: true });

    function disconnect(code) {
      if (closed) return;
      closed = true;
      clearTimeout(watchdog);
      shutdown.signal.removeEventListener('abort', stopConnection);
      for (const job of jobs.values()) {
        clearTimeout(job.timer);
        clearTimeout(job.idleTimer);
        job.controller.abort();
        job.resume?.();
      }
      socket.close();
      resolve(code);
    }

    function send(frame) {
      if (closed || socket.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount > 34 * 1024 * 1024) return disconnect();
      socket.send(frame instanceof Uint8Array ? frame : JSON.stringify(frame));
    }

    async function run(id, body, bytes) {
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, policy.requestTimeoutMs);
      const job = { controller, credit: 0, timer, idleTimer: undefined };
      jobs.set(id, job);
      pendingBytes += bytes;
      let terminal = { type: 'error', id, status: 502 };
      try {
        job.idleTimer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, policy.idleTimeoutMs);
        const result = await fetch(upstream, {
          method: 'POST', body, headers, signal: controller.signal,
          redirect: 'error', credentials: 'omit',
        });
        clearTimeout(job.idleTimer);
        pendingBytes -= bytes;
        bytes = 0;
        if (!result.ok || !result.body) {
          terminal.status = result.status;
          await result.body?.cancel();
          return;
        }
        const sse = result.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() === 'text/event-stream';
        send({ type: 'start', id, sse });
        const reader = result.body.getReader();
        let chunk;
        let offset = 0;
        let responseBytes = 0;
        while (!controller.signal.aborted) {
          if (!job.credit) {
            const permit = Promise.withResolvers();
            job.resume = permit.resolve;
            await permit.promise;
            job.resume = undefined;
            continue;
          }
          if (!chunk || offset === chunk.length) {
            job.idleTimer = setTimeout(() => {
              timedOut = true;
              controller.abort();
            }, policy.idleTimeoutMs);
            const next = await reader.read();
            clearTimeout(job.idleTimer);
            if (next.done) {
              terminal = { type: 'end', id };
              break;
            }
            chunk = next.value;
            offset = 0;
            if (!chunk.length) continue;
            responseBytes += chunk.length;
            if (responseBytes > policy.maxResponseBytes) {
              controller.abort();
              break;
            }
          }
          const n = Math.min(chunkSize, chunk.length - offset);
          const packet = Buffer.allocUnsafe(idLength + n);
          packet.write(id, 0, idLength, 'ascii');
          packet.set(chunk.subarray(offset, offset + n), idLength);
          offset += n;
          job.credit--;
          send(packet);
        }
      } catch {
        // Never pass through provider exceptions, response headers or error bodies.
        controller.abort();
      } finally {
        clearTimeout(timer);
        clearTimeout(job.idleTimer);
        pendingBytes -= bytes;
        jobs.delete(id);
        send(timedOut ? { type: 'error', id, status: 504 }
          : controller.signal.aborted ? { type: 'error', id, status: 502 } : terminal);
      }
    }

    function recordMalformed(id, status = 400) {
      consecutiveMalformed++;
      send({ type: 'error', id, status });
      if (consecutiveMalformed >= MAX_CONSECUTIVE_MALFORMED) {
        console.error('Disconnecting after repeated malformed frames from router.');
        disconnect();
      }
    }

    function request(text) {
      // Drop pathologically huge WS frames immediately so a hostile router cannot exhaust worker RAM.
      const hardFrameLimit = Math.max(policy.maxRequestBytes * 2, 1024 * 1024) + idLength + 64;
      if (text.length > hardFrameLimit) return disconnect();
      const id = text.slice(1, 1 + idLength);
      if (!model || !/^[a-f0-9-]{36}$/.test(id) || jobs.has(id)) return disconnect();
      const minute = Math.floor(Date.now() / 60_000);
      if (minute !== rpmMinute) {
        rpmMinute = minute;
        rpmCount = 0;
      }
      // Count every incoming job frame (valid or rejected) against the local RPM budget.
      if (rpmCount >= policy.maxRpm) {
        return send({ type: 'error', id, status: 429 });
      }
      rpmCount++;
      const body = text.slice(1 + idLength);
      const bytes = Buffer.byteLength(body);
      if (bytes > policy.maxRequestBytes) {
        return send({ type: 'error', id, status: 413 });
      }
      if (jobs.size >= policy.maxConcurrency
        || pendingBytes + bytes > Math.min(64 * 1024 * 1024, policy.maxRequestBytes * Math.max(2, policy.maxConcurrency))) {
        return send({ type: 'error', id, status: 429 });
      }
      try {
        const parsed = JSON.parse(body);
        const checked = validateAndApplyPolicy(parsed, model, policy);
        if (checked.ok) {
          consecutiveMalformed = 0;
          return void run(id, checked.payload, Buffer.byteLength(checked.payload));
        }
        return recordMalformed(id, checked.status);
      } catch {
        // Malformed input is rejected locally, before opening an HTTP connection.
      }
      recordMalformed(id, 400);
    }

    socket.onopen = () => {
      const pairFrame = {
        type: 'pair',
        token,
        version: CONNECTOR_VERSION,
        ...(policy.pinnedModel ? { declaredModel: policy.pinnedModel } : {}),
        ...(upstreamModels ? { upstreamModels } : {}),
        policy: {
          maxConcurrency: policy.maxConcurrency,
          maxRequestBytes: policy.maxRequestBytes,
          maxTokens: policy.maxTokens,
          maxRpm: policy.maxRpm,
          requestTimeoutMs: policy.requestTimeoutMs,
          allowTools: policy.allowTools,
          allowImages: policy.allowImages,
          pinnedModel: policy.pinnedModel,
        },
      };
      send(pairFrame);
    };
    socket.onmessage = ({ data }) => {
      if (closed) return;
      if (typeof data !== 'string') return disconnect();
      if (data.startsWith('@')) return request(data);
      let frame;
      try { frame = JSON.parse(data); } catch { return disconnect(); }
      if (!frame || typeof frame !== 'object') return disconnect();
      if (frame.type === 'paired' && !model && typeof frame.model === 'string' && frame.model) {
        if (policy.pinnedModel && frame.model !== policy.pinnedModel) {
          console.error(`Router requested model ${frame.model}, but local policy pins ${policy.pinnedModel}.`);
          return disconnect(4003);
        }
        if (policy.verifyUpstreamModel && upstreamModels && upstreamModels.length && !upstreamModels.includes(frame.model)) {
          console.error(`Local upstream does not advertise router model ${frame.model}.`);
          return disconnect(4003);
        }
        model = frame.model;
        backoff = 1_000;
        console.log('Worker connected.');
      } else if (frame.type === 'ping' && model) {
        send({ type: 'pong' });
      } else {
        const job = jobs.get(frame.id);
        if (!job) return;
        if (frame.type === 'cancel') job.controller.abort();
        else if (frame.type === 'credit' && Number.isInteger(frame.count) && frame.count > 0 && frame.count + job.credit <= 8) {
          job.credit += frame.count;
        } else return disconnect();
        job.resume?.();
        return;
      }
      clearTimeout(watchdog);
      watchdog = setTimeout(disconnect, 55_000);
    };
    socket.onerror = () => disconnect();
    socket.onclose = event => disconnect(event.code);
    return promise;
  }

  while (!shutdown.signal.aborted) {
    const code = await connect();
    if (shutdown.signal.aborted) break;
    if (code === 4001) {
      console.error('Worker token rejected or revoked. Pair again from the fleet console.');
      process.exitCode = 1;
      break;
    }
    if (code === 4003) {
      console.error('Worker rejected due to model identity mismatch or suspended endpoint.');
      process.exitCode = 1;
      break;
    }
    if (code === 4008) {
      console.error('Community workers are currently paused by the operator. Retrying.');
    } else {
      console.error(code === 4009 ? 'This worker is already connected. Retrying.' : 'Worker disconnected. Reconnecting.');
    }
    await delay(backoff + Math.random() * 500, undefined, { signal: shutdown.signal }).catch(error => {
      if (!shutdown.signal.aborted) throw error;
    });
    backoff = Math.min(30_000, backoff * 2);
  }
}

// Execute when run directly as CLI or imported by examples/laptop/run.mjs with YOLO_WORKER_TOKEN set.
const isMain = process.argv[1] && new URL(import.meta.url).pathname.endsWith(process.argv[1].replaceAll('\\', '/').split('/').pop());
if (isMain || process.env.YOLO_WORKER_TOKEN || process.env.YOLO_WORKER_TOKEN_FILE) {
  await runWorker();
}
