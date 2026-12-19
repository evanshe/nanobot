import type { LLMUsage } from '../bus/usage.ts';
import type { ConfigObject } from '../config/decoder.ts';
import { object } from '../config/decoder.ts';
import type { Json } from '../config/decoder.ts';
const usageFields: Record<keyof LLMUsage, string> = { inputTokens: 'input_tokens', outputTokens: 'output_tokens', totalTokens: 'total_tokens', cacheReadTokens: 'cache_read_tokens', cacheWriteTokens: 'cache_write_tokens', reportedTokens: 'reported_tokens', estimatedTokens: 'estimated_tokens', generationMs: 'generation_ms', measuredOutputTokens: 'measured_output_tokens', ttftMs: 'ttft_ms', timedRequests: 'timed_requests', contextTokens: 'context_tokens', requestCount: 'request_count' };
export function storedGatewayUsage(value: Json | undefined): ConfigObject | null {
  if (!object(value) || Object.keys(value).length !== Object.keys(usageFields).length + 1 || Object.keys(value).some(name => name !== 'source' && !Object.values(usageFields).includes(name))) return null;
  const nullable = new Set(['cacheReadTokens', 'cacheWriteTokens', 'contextTokens']), result: Record<string, number | null> = {};
  for (const [name, field] of Object.entries(usageFields)) { const count = value[field]; if (!(count === null && nullable.has(name)) && (!Number.isSafeInteger(count) || Number(count) < 0)) return null; result[name] = count as number | null; }
  const usage = result as unknown as LLMUsage;
  if (usage.totalTokens < usage.inputTokens + usage.outputTokens || usage.reportedTokens + usage.estimatedTokens !== usage.totalTokens || (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) > usage.inputTokens || value.source !== (usage.estimatedTokens === 0 ? 'reported' : usage.reportedTokens === 0 ? 'estimated' : 'mixed')) return null;
  return gatewayUsage(usage);
}
/** Python LLMUsage.to_turn_dict boundary; zero counters remain observable. */
export function gatewayUsage(value: LLMUsage | null | undefined): ConfigObject | null {
  if (!value) return null;
  return { prompt_tokens: value.inputTokens, completion_tokens: value.outputTokens, total_tokens: value.totalTokens, request_count: value.requestCount, estimated_tokens: value.estimatedTokens,
    ...(value.contextTokens === null ? {} : { context_tokens: value.contextTokens }), ...(value.cacheReadTokens === null ? {} : { cached_tokens: value.cacheReadTokens }), ...(value.cacheWriteTokens === null ? {} : { cache_write_tokens: value.cacheWriteTokens }),
    ...(value.generationMs > 0 && value.measuredOutputTokens > 0 ? { generation_ms: value.generationMs, measured_completion_tokens: value.measuredOutputTokens } : {}), ...(value.timedRequests > 0 ? { ttft_ms: value.ttftMs, timed_requests: value.timedRequests } : {}) };
}
