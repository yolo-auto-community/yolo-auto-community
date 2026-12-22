import { HttpError, isObject } from '../http.ts';
import type { Usage } from '../types.ts';
import { checkSize } from './events.ts';
import { publicUsage, reportedUsage } from './usage.ts';

type Fields = Record<string, unknown>;
type FunctionCall = { name?: string; arguments?: string };
type Tool = { index?: number; id?: string; type?: 'function'; function?: FunctionCall };
type Message = {
  role?: 'assistant'; content?: string | null; reasoning_content?: string; reasoning?: string; refusal?: string;
  function_call?: FunctionCall; tool_calls?: Tool[];
};
type Logprobs = { content?: Fields[]; refusal?: Fields[] };
type Choice = { index: number; finish_reason: string | null; logprobs: Logprobs | null };
type Delta = Choice & { delta: Message };
type Complete = Choice & { message: Message };

function index(value: unknown, fallback: number) {
  if (value == null) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid index');
  return value;
}

function functionCall(value: unknown) {
  if (!isObject(value)) throw new Error('Invalid function call');
  const fn: FunctionCall = {};
  if (typeof value.name === 'string') fn.name = value.name;
  if (typeof value.arguments === 'string') fn.arguments = value.arguments;
  return fn;
}

function message(value: unknown) {
  if (!isObject(value) || value.error != null) throw new Error('Invalid inference message');
  const out: Message = {};
  if (value.role != null) out.role = 'assistant';
  if (value.content !== undefined) {
    if (value.content !== null && typeof value.content !== 'string') throw new Error('Invalid assistant content');
    out.content = value.content;
  }
  const extra = isObject(value.provider_specific_fields) ? value.provider_specific_fields : null;
  for (const key of ['reasoning_content', 'reasoning', 'refusal'] as const) {
    if (typeof value[key] === 'string') out[key] = value[key];
  }
  if (extra && out.reasoning == null && out.reasoning_content == null) {
    const reasoning = extra.reasoning_content ?? extra.reasoning;
    if (typeof reasoning === 'string') out.reasoning_content = reasoning;
  }
  if (value.function_call != null) out.function_call = functionCall(value.function_call);
  if (Array.isArray(value.tool_calls)) {
    out.tool_calls = value.tool_calls.map((tool, i) => {
      if (!isObject(tool)) throw new Error('Invalid tool call');
      const call: Tool = { index: index(tool.index, i) };
      if (typeof tool.id === 'string') call.id = tool.id;
      if (tool.type === 'function') call.type = 'function';
      if (tool.function != null) call.function = functionCall(tool.function);
      return call;
    });
  }
  return out;
}

function token(value: unknown) {
  if (!isObject(value) || typeof value.token !== 'string' || typeof value.logprob !== 'number') throw new Error('Invalid logprob');
  const bytes = Array.isArray(value.bytes) && value.bytes.every(Number.isInteger) ? value.bytes : null;
  return { token: value.token, bytes, logprob: value.logprob };
}

function choice(value: unknown, position: number): Delta {
  if (!isObject(value) || value.error != null) throw new Error('Invalid inference choice');
  const reason = value.finish_reason ?? null;
  if (reason !== null && (typeof reason !== 'string' || !['stop', 'length', 'tool_calls', 'function_call', 'content_filter'].includes(reason))) {
    throw new Error('Invalid finish reason');
  }
  const delta = message(value.delta ?? value.message ?? (reason ? {} : null));
  const logprobs: Logprobs | null = isObject(value.logprobs) ? {} : null;
  if (logprobs && isObject(value.logprobs)) {
    for (const key of ['content', 'refusal'] as const) {
      const list = value.logprobs[key];
      if (!Array.isArray(list)) continue;
      logprobs[key] = list.map(item => ({ ...token(item), top_logprobs: Array.isArray(item.top_logprobs) ? item.top_logprobs.map(token) : [] }));
    }
  }
  return { index: index(value.index, position), delta, finish_reason: reason, logprobs };
}

function mergeFunction(target: FunctionCall, part: FunctionCall) {
  if (part.name != null) target.name = (target.name ?? '') + part.name;
  if (part.arguments != null) target.arguments = (target.arguments ?? '') + part.arguments;
}

function deltaBytes(deltas: Delta[]): number {
  let total = 0;
  for (const { delta } of deltas) {
    for (const key of ['content', 'reasoning_content', 'reasoning', 'refusal'] as const) {
      const part = delta[key];
      if (typeof part === 'string') total += Buffer.byteLength(part);
    }
    if (delta.function_call) total += Buffer.byteLength(JSON.stringify(delta.function_call));
    if (delta.tool_calls) total += Buffer.byteLength(JSON.stringify(delta.tool_calls));
  }
  return total;
}

// Only JSON callers retain deltas. Streaming callers keep a stable public ID,
// byte counters for usage verification and the most recent counters.
export class Completion {
  id = `chatcmpl-${crypto.randomUUID()}`;
  created = Math.floor(Date.now() / 1000);
  usage: Usage | null = null;
  rawUsage: unknown = null;
  counts?: Fields;
  seenChoice = false;
  bytes = 0;
  outputBytes = 0;
  choices = new Map<number, { result: Complete; tools: Map<number, Tool> }>();

  chunk(event: Fields, model: string, expectedUpstream?: string) {
    if (expectedUpstream && typeof event.model === 'string' && event.model.trim()
      && event.model !== expectedUpstream && event.model !== model) {
      throw new HttpError(502, 'worker_model_mismatch', 'The community worker returned an unexpected model identity.');
    }
    const usage = reportedUsage(event.usage);
    if (usage) {
      this.usage = usage;
      this.rawUsage = event.usage;
      this.counts = publicUsage(usage, event.usage);
    }
    const choices = Array.isArray(event.choices) ? event.choices.map(choice) : [];
    if (choices.length) {
      this.seenChoice = true;
      this.outputBytes += deltaBytes(choices);
    } else if (event.usage == null) throw new Error('Missing completion choices');
    return { id: this.id, object: 'chat.completion.chunk', created: this.created, model, choices, usage: usage ? this.counts : null };
  }

  collect(deltas: Delta[]) {
    for (const { index, delta, finish_reason, logprobs } of deltas) {
      let state = this.choices.get(index);
      if (!state) {
        state = { result: { index, message: { role: 'assistant', content: null }, logprobs: null, finish_reason: null }, tools: new Map() };
        this.choices.set(index, state);
        this.bytes += 100;
      }
      const { result, tools } = state;
      const target = result.message;
      result.finish_reason = finish_reason ?? result.finish_reason;
      for (const key of ['content', 'reasoning_content', 'reasoning', 'refusal'] as const) {
        const part = delta[key];
        if (part == null) continue;
        this.bytes += Buffer.byteLength(part);
        target[key] = (target[key] ?? '') + part;
      }
      if (delta.function_call) {
        this.bytes += Buffer.byteLength(JSON.stringify(delta.function_call));
        mergeFunction(target.function_call ??= {}, delta.function_call);
      }
      if (delta.tool_calls) {
        this.bytes += Buffer.byteLength(JSON.stringify(delta.tool_calls));
        for (const part of delta.tool_calls) {
          const call: Tool = tools.get(part.index!) ?? { type: 'function' };
          if (part.id) call.id = part.id;
          if (part.function) mergeFunction(call.function ??= {}, part.function);
          tools.set(part.index!, call);
        }
      }
      if (logprobs) {
        this.bytes += Buffer.byteLength(JSON.stringify(logprobs));
        result.logprobs ??= {};
        for (const key of ['content', 'refusal'] as const) {
          if (logprobs[key]) {
            const list: Fields[] = result.logprobs[key] ??= [];
            for (const item of logprobs[key]) list.push(item);
          }
        }
      }
      checkSize(this.bytes);
    }
  }

  response(model: string, overrideUsage?: Usage | null) {
    const choices = Array.from(this.choices.values(), ({ result, tools }) => {
      if (tools.size) result.message.tool_calls = [...tools].sort(([a], [b]) => a - b).map(([, tool]) => tool);
      return result;
    }).sort((a, b) => a.index - b.index);
    const usageOut = overrideUsage ? publicUsage(overrideUsage, this.rawUsage) : this.counts;
    const text = JSON.stringify({ id: this.id, object: 'chat.completion', created: this.created, model, choices, usage: usageOut });
    checkSize(Buffer.byteLength(text));
    return new Response(text, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  }
}
