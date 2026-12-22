import type { HarnessUsage } from "../adapters/types.js";

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as UnknownRecord)
    : undefined;
}

function numberFrom(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim().length > 0) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function firstTokenCount(
  record: UnknownRecord,
  ...keys: string[]
): number | undefined {
  return numberFrom(...keys.map((key) => record[key]));
}

/**
 * Extracts token/cost usage from an ACP response, `_meta` payload, or
 * `usage_update` session notification. Accepts both camelCase and snake_case
 * fields so harness-specific extensions work without protocol changes.
 */
export function extractUsage(value: unknown): HarnessUsage | undefined {
  const root = asRecord(value);
  if (!root) return undefined;

  const usage =
    asRecord(root.usage) ??
    asRecord(root.tokenUsage) ??
    asRecord(root.token_usage) ??
    asRecord(root.tokens) ??
    root;
  const costObject =
    asRecord(root.cost) ?? asRecord(usage.cost) ?? asRecord(usage.costUSD);

  const inputTokens = firstTokenCount(
    usage,
    "inputTokens",
    "input_tokens",
    "promptTokens",
    "prompt_tokens",
    "promptTokenCount",
    "prompt_token_count",
    "used"
  );
  const outputTokens = firstTokenCount(
    usage,
    "outputTokens",
    "output_tokens",
    "completionTokens",
    "completion_tokens",
    "completionTokenCount",
    "completion_token_count"
  );
  const cachedInputTokens = firstTokenCount(
    usage,
    "cachedInputTokens",
    "cached_input_tokens",
    "cacheReadInputTokens",
    "cache_read_input_tokens",
    "cachedTokens",
    "cached_tokens"
  );
  const costUSD = numberFrom(
    usage.costUSD,
    usage.cost_usd,
    usage.totalCostUSD,
    usage.total_cost_usd,
    usage.totalCost,
    usage.total_cost,
    root.costUSD,
    root.cost_usd,
    root.totalCostUSD,
    root.total_cost_usd,
    costObject?.amount,
    costObject?.costUSD,
    costObject?.total
  );

  const result: HarnessUsage = {};
  if (inputTokens !== undefined) result.inputTokens = inputTokens;
  if (outputTokens !== undefined) result.outputTokens = outputTokens;
  if (cachedInputTokens !== undefined) {
    result.cachedInputTokens = cachedInputTokens;
  }
  if (costUSD !== undefined) result.costUSD = costUSD;
  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Returns the cumulative session cost reported by a `usage_update` (ACP v1/v2
 * both report `cost.amount` as a session total).
 */
export function extractCumulativeCostUSD(value: unknown): number | undefined {
  const root = asRecord(value);
  if (!root) return undefined;
  const cost = asRecord(root.cost);
  return numberFrom(cost?.amount);
}

/** Combines usage values from multiple updates, summing cost deltas. */
export function mergeUsage(
  base: HarnessUsage | undefined,
  extra: HarnessUsage | undefined
): HarnessUsage | undefined {
  if (!base) return extra ? { ...extra } : undefined;
  if (!extra) return base;

  const inputTokens = Math.max(base.inputTokens ?? 0, extra.inputTokens ?? 0);
  const outputTokens = Math.max(base.outputTokens ?? 0, extra.outputTokens ?? 0);
  const cachedInputTokens = Math.max(
    base.cachedInputTokens ?? 0,
    extra.cachedInputTokens ?? 0
  );
  const costUSD = (base.costUSD ?? 0) + (extra.costUSD ?? 0);

  return {
    ...(inputTokens > 0 ? { inputTokens } : {}),
    ...(outputTokens > 0 ? { outputTokens } : {}),
    ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
    ...(costUSD > 0 ? { costUSD } : {})
  };
}

/**
 * Overlays authoritative final-response usage on top of streamed usage
 * updates. Response fields win, preventing cumulative session totals from
 * being counted twice.
 */
export function overlayUsage(
  base: HarnessUsage | undefined,
  override: HarnessUsage | undefined
): HarnessUsage | undefined {
  if (!base) return override ? { ...override } : undefined;
  if (!override) return base;
  return { ...base, ...override };
}
