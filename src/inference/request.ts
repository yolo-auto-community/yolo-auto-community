import { HttpError, isObject } from '../http.ts';
import type { Model } from '../types.ts';

type Fields = Record<string, unknown>;

const parameters = [
  'messages', 'tools', 'tool_choice', 'parallel_tool_calls', 'functions', 'function_call', 'response_format',
  'temperature', 'top_p', 'top_k', 'min_p', 'presence_penalty', 'frequency_penalty', 'repetition_penalty',
  'seed', 'stop', 'logit_bias', 'logprobs', 'top_logprobs', 'verbosity',
];
const localFields = [
  'model', 'stream', 'stream_options', 'n', 'max_tokens', 'max_completion_tokens',
  'reasoning_effort', 'effort', 'reasoning_level', 'thinking', 'chat_template_kwargs',
  // Common SDK metadata is intentionally not passed to the inference service.
  'user', 'safety_identifier', 'metadata', 'prompt_cache_key', 'store',
];
const roles = ['system', 'developer', 'user', 'assistant', 'tool', 'function'];
const messageFields = [
  'role', 'name', 'content', 'tool_calls', 'tool_call_id', 'function_call', 'reasoning_content', 'reasoning', 'refusal',
];
const templateFields = ['enable_thinking', 'thinking', 'preserve_thinking', 'reasoning_effort'];
const levels = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function invalid(message: string): never {
  throw new HttpError(400, 'invalid_request', message);
}

function validateFields(value: unknown, fields: string[], label: string): asserts value is Fields {
  if (!isObject(value) || Object.keys(value).some(key => !fields.includes(key))) invalid(`Invalid or unsupported ${label}.`);
}

function checkSchema(value: unknown, depth = 0) {
  if (!value || typeof value !== 'object') return;
  if (depth > 64) invalid('Schema nesting is too deep.');
  for (const [key, nested] of Object.entries(value)) {
    if ((key === '$ref' || key === '$dynamicRef') && typeof nested === 'string' && !nested.startsWith('#')) {
      invalid('Only local schema references are supported.');
    }
    checkSchema(nested, depth + 1);
  }
}

function jsonBytes(value: unknown) {
  checkSchema(value);
  return Buffer.byteLength(JSON.stringify(value));
}

// Only inline images can be forwarded: a URL would ask the inference host to
// fetch a client-selected resource. Bound the vision budget even for unknown sizes.
function imageTokens(value: unknown) {
  if (!isObject(value) || typeof value.url !== 'string' || !/^data:image\/(png|jpeg|gif|webp);base64,/i.test(value.url)
    || Object.keys(value).some(key => key !== 'url' && key !== 'detail')
    || (value.detail != null && (typeof value.detail !== 'string' || !['auto', 'low', 'high'].includes(value.detail)))) {
    invalid('Images must be inline base64 PNG, JPEG, WebP or GIF data URLs.');
  }
  const start = value.url.indexOf(',') + 1;
  const data = Buffer.from(value.url.slice(start, start + 87_384), 'base64');
  if (!data.length) invalid('Empty image.');
  const budget = (w: number, h: number) => w && h ? Math.max(4, Math.min(16_384, Math.ceil(w / 32) * Math.ceil(h / 32))) : 16_384;
  if (data.length >= 24 && data.readUInt32BE(0) === 0x89504e47 && data.toString('ascii', 12, 16) === 'IHDR') {
    return budget(data.readUInt32BE(16), data.readUInt32BE(20));
  }
  if (data.length >= 10 && data.toString('ascii', 0, 4) === 'GIF8') return budget(data.readUInt16LE(6), data.readUInt16LE(8));
  if (data.length >= 30 && data.toString('ascii', 8, 12) === 'WEBP') {
    const format = data.toString('ascii', 12, 16);
    if (format === 'VP8X') return budget(data.readUIntLE(24, 3) + 1, data.readUIntLE(27, 3) + 1);
    if (format === 'VP8 ' && data.length >= 34) return budget(data.readUInt16LE(30) & 0x3fff, data.readUInt16LE(32) & 0x3fff);
    if (format === 'VP8L') {
      const bits = data.readUInt32LE(21);
      return budget((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
  }
  if (data.length >= 2 && data.readUInt16BE(0) === 0xffd8) {
    for (let i = 2; i + 8 < data.length && data[i] === 0xff;) {
      const marker = data[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return budget(data.readUInt16BE(i + 7), data.readUInt16BE(i + 5));
      }
      i += 2 + data.readUInt16BE(i + 2);
    }
  }
  return 16_384;
}

// A conservative admission estimate, never used as a billing multiplier.
function promptEstimate(body: Fields) {
  if (!Array.isArray(body.messages) || !body.messages.length) invalid('Expected a non-empty messages array.');
  let bytes = 0;
  let tokens = 64 + 4 * body.messages.length;
  for (const message of body.messages) {
    validateFields(message, messageFields, 'message field');
    const { role, content, tool_calls: calls, function_call: fn } = message;
    if (typeof role !== 'string' || !roles.includes(role)) invalid('Invalid message role.');
    if (role === 'tool' && !message.tool_call_id) invalid('A tool message requires tool_call_id.');
    if (calls != null && (role !== 'assistant' || !Array.isArray(calls) || !calls.length || calls.some(call =>
      !isObject(call) || typeof call.id !== 'string' || call.type !== 'function' || !isObject(call.function)
      || typeof call.function.name !== 'string' || typeof call.function.arguments !== 'string'))) invalid('Invalid tool calls.');
    if (fn != null && (role !== 'assistant' || !isObject(fn) || typeof fn.name !== 'string' || typeof fn.arguments !== 'string')) {
      invalid('Invalid function call.');
    }
    for (const [key, field] of Object.entries(message)) {
      if (key === 'content' || field == null) continue;
      if (key === 'tool_calls' || key === 'function_call') bytes += jsonBytes(field);
      else if (typeof field === 'string') bytes += Buffer.byteLength(field);
      else invalid('Invalid message field.');
    }
    if (typeof content === 'string') bytes += Buffer.byteLength(content);
    else if (Array.isArray(content) && content.length) {
      for (const part of content) {
        if (!isObject(part) || Object.keys(part).length !== 2) invalid('Invalid message content part.');
        if (part.type === 'text' && typeof part.text === 'string') bytes += Buffer.byteLength(part.text);
        else if (role === 'user' && part.type === 'image_url') tokens += imageTokens(part.image_url);
        else invalid('Unsupported message content part.');
      }
    } else if (content != null || role !== 'assistant' || !(calls || fn || message.refusal)) invalid('Missing or invalid message content.');
  }
  for (const key of ['tools', 'functions', 'response_format', 'tool_choice', 'function_call']) {
    if (body[key] != null) bytes += jsonBytes(body[key]);
  }
  return tokens + Math.ceil(bytes / 3.5);
}

function applyProfile(out: Fields, body: Fields, profile: Model['profile']) {
  const template = body.chat_template_kwargs ?? {};
  validateFields(template, templateFields, 'chat template option');
  for (const [key, value] of Object.entries(template)) {
    if (key !== 'reasoning_effort' && typeof value !== 'boolean') invalid('Thinking options must be boolean.');
  }
  const thinking = body.thinking;
  if (thinking != null && (!isObject(thinking) || Object.keys(thinking).length !== 1
    || (thinking.type !== 'enabled' && thinking.type !== 'disabled'))) invalid('Invalid thinking type.');
  const raw = body.reasoning_effort ?? body.effort ?? body.reasoning_level ?? template.reasoning_effort;
  const level = raw == null ? 'low' : typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!levels.includes(level)) invalid('Unsupported reasoning effort.');
  const disabled = level === 'off' || level === 'none' || template.enable_thinking === false
    || template.thinking === false || (isObject(thinking) && thinking.type === 'disabled');
  const low = level === 'low' || level === 'minimal';
  const max = level === 'xhigh' || level === 'max';
  if (profile === 'qwen') {
    delete out.verbosity;
    Object.assign(out, { temperature: 1, top_p: 0.95, top_k: 20, min_p: 0, repetition_penalty: 1, presence_penalty: 0 });
    out.chat_template_kwargs = { preserve_thinking: template.preserve_thinking ?? true, ...(disabled && { enable_thinking: false }) };
    if (!disabled) out.reasoning_effort = low ? 'low' : level === 'medium' ? 'medium' : 'xhigh';
  } else if (profile === 'deepseek') {
    out.temperature ??= 1;
    out.top_p ??= 0.95;
    out.chat_template_kwargs = disabled ? { thinking: false, enable_thinking: false }
      : { thinking: true, reasoning_effort: low ? 'low' : max ? 'max' : 'high' };
  } else if (raw != null || thinking != null || template.enable_thinking != null || template.thinking != null) {
    out.reasoning_effort = disabled ? 'none' : max ? 'xhigh' : level;
  }
}

export function upstreamRequestDetails(body: Fields, model: Model, contextLimit: number) {
  const out: Fields = { model: model.upstream, stream: true, stream_options: { include_usage: true } };
  for (const [key, value] of Object.entries(body)) {
    if (parameters.includes(key)) {
      if (value != null) out[key] = value;
    } else if (!localFields.includes(key)) invalid('Unsupported chat completion parameter.');
  }
  if (body.stream != null && typeof body.stream !== 'boolean') invalid('stream must be boolean.');
  if (body.stream_options != null && (!isObject(body.stream_options) || Object.entries(body.stream_options)
    .some(([key, value]) => key !== 'include_usage' || typeof value !== 'boolean'))) invalid('Unsupported stream option.');
  if (body.n != null && body.n !== 1) invalid('Only one completion per request is supported.');
  if (body.store != null && body.store !== false) invalid('Completion storage is not supported.');
  for (const key of ['temperature', 'top_p', 'top_k', 'min_p', 'presence_penalty', 'frequency_penalty', 'repetition_penalty', 'seed']) {
    if (out[key] != null && !Number.isFinite(out[key])) invalid(`Invalid ${key}.`);
  }
  for (const key of ['logprobs', 'parallel_tool_calls']) {
    if (out[key] != null && typeof out[key] !== 'boolean') invalid(`Invalid ${key}.`);
  }
  if (out.top_logprobs != null && (typeof out.top_logprobs !== 'number' || !Number.isInteger(out.top_logprobs)
    || out.top_logprobs < 0 || out.top_logprobs > 20)) invalid('top_logprobs must be between 0 and 20.');
  if (out.logit_bias != null && (!isObject(out.logit_bias) || Object.entries(out.logit_bias)
    .some(([id, bias]) => !/^\d+$/.test(id) || typeof bias !== 'number' || Math.abs(bias) > 100))) invalid('Invalid logit_bias.');
  if (out.stop != null && typeof out.stop !== 'string' && (!Array.isArray(out.stop) || out.stop.length > 4
    || out.stop.some(stop => typeof stop !== 'string'))) invalid('Invalid stop sequences.');
  if (out.verbosity != null && (typeof out.verbosity !== 'string' || !['low', 'medium', 'high'].includes(out.verbosity))) {
    invalid('Unsupported verbosity.');
  }
  if (out.tools != null && (!Array.isArray(out.tools) || out.tools.some(tool => !isObject(tool) || tool.type !== 'function'
    || !isObject(tool.function) || typeof tool.function.name !== 'string'))) invalid('Invalid function tools.');
  if (out.functions != null && (!Array.isArray(out.functions) || out.functions.some(fn => !isObject(fn) || typeof fn.name !== 'string'))) {
    invalid('Invalid functions.');
  }
  if (out.response_format != null && (!isObject(out.response_format) || typeof out.response_format.type !== 'string'
    || !['text', 'json_schema', 'json_object'].includes(out.response_format.type))) {
    invalid('Unsupported response format.');
  }
  if (body.max_tokens != null && body.max_completion_tokens != null) invalid('Specify only one completion limit.');
  const requested = body.max_completion_tokens ?? body.max_tokens;
  if (requested != null && (typeof requested !== 'number' || !Number.isSafeInteger(requested) || requested < 1)) {
    invalid('Completion limit must be a positive integer.');
  }
  const limit = Math.min(contextLimit, model.context);
  const estimate = promptEstimate(body);
  const available = limit - estimate;
  if (available < 1) throw new HttpError(413, 'context_limit_exceeded', `Prompt leaves no room for completion in the ${limit} token context.`);
  const maxTokens = Math.min(requested ?? available, available);
  const field = body.max_completion_tokens != null || (requested == null && model.profile === 'openai') ? 'max_completion_tokens' : 'max_tokens';
  out[field] = maxTokens;
  applyProfile(out, body, model.profile);
  try {
    return { payload: JSON.stringify(out), promptEstimate: estimate, maxTokens, contextLimit: limit };
  } catch (error) {
    if (error instanceof RangeError) invalid('Request nesting is too deep.');
    throw error;
  }
}

export function upstreamRequest(body: Fields, model: Model, contextLimit: number) {
  return upstreamRequestDetails(body, model, contextLimit).payload;
}
