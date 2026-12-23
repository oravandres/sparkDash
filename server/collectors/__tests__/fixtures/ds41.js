/** Shared ds41-fast /v1/models and /metrics fixtures for server and UI probe tests. */
export const DS41_PRIMARY = "DeepSeek-V4.1-Flash-1214";
export const DS41_ALIAS = "DeepSeek-V4.1-Flash-1017";

export function ds41Models(ids = [DS41_PRIMARY, DS41_ALIAS], ownedBy) {
  return {
    object: "list",
    data: ids.map((id) => ({
      id,
      object: "model",
      max_model_len: 1048576,
      ...(ownedBy === undefined ? {} : { owned_by: ownedBy }),
    })),
  };
}

export function ds41OlderMetrics(emitted) {
  return [
    "ds41_steps_total 100",
    "ds41_active_slots 4",
    "vllm:num_requests_running 4",
    "vllm:num_requests_waiting 0",
    "vllm:kv_cache_usage_perc 0.125",
    `ds41_emitted_tokens_total ${emitted}`,
    `vllm:generation_tokens_total ${emitted}`,
  ].join("\n");
}

export function ds41V0150Metrics({
  steps = 6449,
  draft = 42756,
  accepted = 32045,
  emitted = 54187,
  prefixHits = 17,
  prefixMisses = 1553,
  activeSlots = 0,
  slotsTotal = 64,
  queueDepth = 0,
  kvUsed = 0,
  kvPool = 8388608,
  reused = 529535,
  prefilled = 3771259,
  prompt = 4300814,
  ttftSum = 652.135755,
  ttftCount = 1572,
  e2eSum = 2446.044701,
  e2eCount = 1572,
  includePrefix = true,
  includePrefixLookups = true,
  includePrompt = true,
} = {}) {
  return [
    `ds41_steps_total ${steps}`,
    `ds41_draft_tokens_total ${draft}`,
    `ds41_accepted_tokens_total ${accepted}`,
    `ds41_emitted_tokens_total ${emitted}`,
    ...(includePrefixLookups ? [
      `ds41_prefix_cache_hits ${prefixHits}`,
      `ds41_prefix_cache_misses ${prefixMisses}`,
    ] : []),
    `ds41_active_slots ${activeSlots}`,
    `ds41_slots_total ${slotsTotal}`,
    `ds41_queue_depth ${queueDepth}`,
    `ds41_kv_used_tokens ${kvUsed}`,
    `ds41_kv_pool_tokens ${kvPool}`,
    `vllm:num_requests_running ${activeSlots}`,
    `vllm:num_requests_waiting ${queueDepth}`,
    `vllm:kv_cache_usage_perc ${kvPool > 0 ? kvUsed / kvPool : 0}`,
    `vllm:generation_tokens_total ${emitted}`,
    `vllm:spec_decode_num_draft_tokens_total ${draft}`,
    `vllm:spec_decode_num_accepted_tokens_total ${accepted}`,
    ...(includePrefix ? [
      `ds41_prefix_reused_tokens_total ${reused}`,
      `ds41_prefix_prefilled_tokens_total ${prefilled}`,
    ] : []),
    ...(includePrompt ? [`ds41_prompt_tokens_total ${prompt}`] : []),
    'ds41_time_to_first_token_seconds_bucket{le="0.25"} 1364',
    'ds41_time_to_first_token_seconds_bucket{le="0.5"} 1526',
    `ds41_time_to_first_token_seconds_bucket{le="+Inf"} ${ttftCount}`,
    `ds41_time_to_first_token_seconds_sum ${ttftSum}`,
    `ds41_time_to_first_token_seconds_count ${ttftCount}`,
    'ds41_request_duration_seconds_bucket{le="10"} 1485',
    'ds41_request_duration_seconds_bucket{le="20"} 1567',
    `ds41_request_duration_seconds_bucket{le="+Inf"} ${e2eCount}`,
    `ds41_request_duration_seconds_sum ${e2eSum}`,
    `ds41_request_duration_seconds_count ${e2eCount}`,
  ].join("\n");
}
