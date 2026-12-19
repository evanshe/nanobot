import type { LLMUsage } from '../bus/usage.ts';
import type { ConfigObject } from '../config/decoder.ts';
/** Python LLMUsage.to_turn_dict boundary; zero counters remain observable. */
export function gatewayUsage(value: LLMUsage | null | undefined): ConfigObject | null {
  if (!value) return null;
  return { prompt_tokens: value.inputTokens, completion_tokens: value.outputTokens, total_tokens: value.totalTokens, request_count: value.requestCount, estimated_tokens: value.estimatedTokens,
    ...(value.contextTokens === null ? {} : { context_tokens: value.contextTokens }), ...(value.cacheReadTokens === null ? {} : { cached_tokens: value.cacheReadTokens }), ...(value.cacheWriteTokens === null ? {} : { cache_write_tokens: value.cacheWriteTokens }),
    ...(value.generationMs > 0 && value.measuredOutputTokens > 0 ? { generation_ms: value.generationMs, measured_completion_tokens: value.measuredOutputTokens } : {}), ...(value.timedRequests > 0 ? { ttft_ms: value.ttftMs, timed_requests: value.timedRequests } : {}) };
}
