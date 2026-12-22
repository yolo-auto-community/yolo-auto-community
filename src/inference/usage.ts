import { isObject } from '../http.ts';
import type { Usage } from '../types.ts';

function count(...values: unknown[]) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  }
}

// OpenAI includes cached input in prompt_tokens. Providers exposing separate
// cache-read and cache-creation counters exclude both from input_tokens.
export function reportedUsage(value: unknown): Usage | null {
  if (!isObject(value)) return null;
  const details = value.prompt_tokens_details ?? value.promptTokensDetails ?? value.input_tokens_details ?? value.inputTokensDetails;
  const read = count(value.cache_read_input_tokens, value.cacheReadInputTokens);
  const written = count(value.cache_creation_input_tokens, value.cacheCreationInputTokens);
  const cached = count(value.prompt_cache_hit_tokens, value.cache_hit_tokens, value.cacheHitTokens,
    value.cached_tokens, value.cachedTokens, read, isObject(details) ? details.cached_tokens ?? details.cachedTokens ?? details.cache_read_input_tokens : null) ?? 0;
  let prompt = count(value.prompt_tokens, value.promptTokens);
  const input = count(value.input_tokens, value.inputTokens);
  if (prompt == null && input != null) {
    prompt = read != null || written != null ? input + cached + (written ?? 0) : input;
  }
  let output = count(value.completion_tokens, value.completionTokens, value.output_tokens, value.outputTokens);
  const total = count(value.total_tokens, value.totalTokens);
  if (prompt == null && total != null && output != null && total >= output) prompt = total - output;
  if (output == null && total != null && prompt != null && total >= prompt) output = total - prompt;
  if (prompt == null || output == null || !Number.isSafeInteger(prompt + output)) return null;
  const cacheHitTokens = Math.min(prompt, cached);
  // Always compute totalTokens from prompt + output so a dishonest worker cannot inflate total_tokens independently.
  return { inputTokens: prompt - cacheHitTokens, cacheHitTokens, outputTokens: output, totalTokens: prompt + output };
}

// Enforce router-verified upper bounds on community worker usage reports so a
// dishonest worker cannot inflate token counts to exhaust another member's quota.
export function boundCommunityUsage(
  reported: Usage | null,
  promptEstimate: number,
  outputBytes: number,
  maxTokens: number,
  contextLimit: number,
): { usage: Usage | null; anomaly: boolean } {
  if (!reported) return { usage: null, anomaly: false };
  const maxPrompt = Math.min(contextLimit, Math.max(256, Math.ceil(promptEstimate * 1.6) + 128));
  const maxOutput = Math.min(Math.max(maxTokens, 32), Math.max(32, Math.ceil(outputBytes / 2) + 64));
  const reportedPrompt = reported.inputTokens + reported.cacheHitTokens;
  if (reportedPrompt <= maxPrompt && reported.outputTokens <= maxOutput) {
    return { usage: reported, anomaly: false };
  }
  const boundedPrompt = Math.min(reportedPrompt, maxPrompt);
  const boundedCache = Math.min(reported.cacheHitTokens, boundedPrompt);
  const boundedInput = boundedPrompt - boundedCache;
  const boundedOutput = Math.min(reported.outputTokens, maxOutput);
  return {
    usage: {
      inputTokens: boundedInput,
      cacheHitTokens: boundedCache,
      outputTokens: boundedOutput,
      totalTokens: boundedPrompt + boundedOutput,
    },
    anomaly: true,
  };
}

export function publicUsage(usage: Usage, value: unknown) {
  const details = isObject(value) ? value.completion_tokens_details ?? value.output_tokens_details : null;
  const reasoning = isObject(details) ? count(details.reasoning_tokens) : undefined;
  return {
    prompt_tokens: usage.inputTokens + usage.cacheHitTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.totalTokens,
    prompt_tokens_details: { cached_tokens: usage.cacheHitTokens },
    ...(reasoning != null && { completion_tokens_details: { reasoning_tokens: reasoning } }),
  };
}
