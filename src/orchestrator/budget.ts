import { estimateTokens } from "../session/compaction.js";

/**
 * Per-million-token pricing for a model family. Rates are expressed in USD and
 * intentionally kept small and explicit so callers can override them.
 */
export interface ModelPricing {
  inputPerMillionUSD: number;
  outputPerMillionUSD: number;
  cachedInputPerMillionUSD?: number;
}

/**
 * Normalized record of a single prompt/turn's usage. Optional source fields
 * are omitted when they were not supplied by the harness.
 */
export interface UsageRecord {
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  costUSD: number;
  estimated: boolean;
  promptText?: string;
  responseText?: string;
  label?: string;
}

export interface BudgetSnapshot {
  limitUSD?: number;
  warningThreshold: number;
  spentUSD: number;
  remainingUSD?: number;
  percentUsed?: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  warning: boolean;
  exceeded: boolean;
  estimated: boolean;
  records: readonly UsageRecord[];
}

export interface RecordUsageInput {
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  costUSD?: number;
  promptText?: string;
  responseText?: string;
  label?: string;
}

export interface RunBudgetTrackerOptions {
  limitUSD?: number;
  warningThreshold?: number;
  pricingOverrides?: Record<string, ModelPricing>;
}

export interface RecordUsageResult {
  snapshot: BudgetSnapshot;
  justCrossedWarning: boolean;
  justExceeded: boolean;
}

export const DEFAULT_MODEL_PRICING: Readonly<ModelPricing> = Object.freeze({
  inputPerMillionUSD: 1,
  outputPerMillionUSD: 3,
  cachedInputPerMillionUSD: 1
});

/**
 * Built-in pricing table. Entries are deliberately ordered from most specific
 * to most general so a model such as "claude-opus-4" resolves to the Opus rate
 * rather than the generic Claude rate.
 */
const BUILT_IN_PRICING_ENTRIES: ReadonlyArray<
  readonly [string, Readonly<ModelPricing>]
> = Object.freeze([
  ["opus", Object.freeze({ inputPerMillionUSD: 15, outputPerMillionUSD: 75, cachedInputPerMillionUSD: 1.5 })],
  ["sonnet", Object.freeze({ inputPerMillionUSD: 3, outputPerMillionUSD: 15, cachedInputPerMillionUSD: 0.3 })],
  ["haiku", Object.freeze({ inputPerMillionUSD: 0.8, outputPerMillionUSD: 4, cachedInputPerMillionUSD: 0.08 })],
  ["claude", Object.freeze({ inputPerMillionUSD: 3, outputPerMillionUSD: 15, cachedInputPerMillionUSD: 0.3 })],
  ["gpt-5", Object.freeze({ inputPerMillionUSD: 1.25, outputPerMillionUSD: 10, cachedInputPerMillionUSD: 0.125 })],
  ["codex", Object.freeze({ inputPerMillionUSD: 1.25, outputPerMillionUSD: 10, cachedInputPerMillionUSD: 0.125 })],
  ["gemini", Object.freeze({ inputPerMillionUSD: 1.25, outputPerMillionUSD: 5, cachedInputPerMillionUSD: 0.31 })],
  ["deepseek", Object.freeze({ inputPerMillionUSD: 0.28, outputPerMillionUSD: 1.1, cachedInputPerMillionUSD: 0.028 })],
  ["minimax", Object.freeze({ inputPerMillionUSD: 0.3, outputPerMillionUSD: 1.2, cachedInputPerMillionUSD: 0.03 })]
] as const);

export const BUILT_IN_MODEL_PRICING: Readonly<Record<string, ModelPricing>> =
  Object.freeze({
    opus: BUILT_IN_PRICING_ENTRIES[0]![1] as ModelPricing,
    sonnet: BUILT_IN_PRICING_ENTRIES[1]![1] as ModelPricing,
    haiku: BUILT_IN_PRICING_ENTRIES[2]![1] as ModelPricing,
    claude: BUILT_IN_PRICING_ENTRIES[3]![1] as ModelPricing,
    "gpt-5": BUILT_IN_PRICING_ENTRIES[4]![1] as ModelPricing,
    codex: BUILT_IN_PRICING_ENTRIES[5]![1] as ModelPricing,
    gemini: BUILT_IN_PRICING_ENTRIES[6]![1] as ModelPricing,
    deepseek: BUILT_IN_PRICING_ENTRIES[7]![1] as ModelPricing,
    minimax: BUILT_IN_PRICING_ENTRIES[8]![1] as ModelPricing,
    default: DEFAULT_MODEL_PRICING as ModelPricing
  });

function sanitizeRate(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

function normalizePricing(pricing: ModelPricing): ModelPricing {
  const input = sanitizeRate(pricing.inputPerMillionUSD, DEFAULT_MODEL_PRICING.inputPerMillionUSD);
  const output = sanitizeRate(pricing.outputPerMillionUSD, DEFAULT_MODEL_PRICING.outputPerMillionUSD);
  const cached = sanitizeRate(
    pricing.cachedInputPerMillionUSD,
    input
  );
  return {
    inputPerMillionUSD: input,
    outputPerMillionUSD: output,
    cachedInputPerMillionUSD: cached
  };
}

function findOverrideMatch(
  model: string,
  overrides: Readonly<Record<string, ModelPricing>>
): ModelPricing | undefined {
  const keys = Object.keys(overrides)
    .map((key) => key.trim().toLowerCase())
    .filter((key) => key.length > 0)
    .sort((a, b) => b.length - a.length);
  for (const key of keys) {
    if (model.includes(key)) {
      const original = overrides[key] ?? Object.entries(overrides).find(
        ([candidate]) => candidate.trim().toLowerCase() === key
      )?.[1];
      if (original) return normalizePricing(original);
    }
  }
  return undefined;
}

/**
 * Resolves model pricing using caller overrides first, then known family
 * prefixes, and finally the sensible $1.00 / $3.00 fallback.
 */
export function getModelPricing(
  model: string | undefined,
  pricingOverrides: Readonly<Record<string, ModelPricing>> = {}
): ModelPricing {
  const normalized = model?.trim().toLowerCase() ?? "";
  if (normalized.length > 0) {
    const override = findOverrideMatch(normalized, pricingOverrides);
    if (override) return override;
    for (const [prefix, pricing] of BUILT_IN_PRICING_ENTRIES) {
      if (normalized.includes(prefix)) return normalizePricing(pricing);
    }
  }
  return normalizePricing(DEFAULT_MODEL_PRICING);
}

function nonNegative(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function estimateTokenCount(
  explicit: number | undefined,
  text: string | undefined
): { tokens: number; estimated: boolean } {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 0) {
    return { tokens: nonNegative(explicit), estimated: false };
  }
  if (text !== undefined) {
    return { tokens: estimateTokens(text), estimated: true };
  }
  return { tokens: 0, estimated: false };
}

function computeCost(
  pricing: ModelPricing,
  inputTokens: number,
  outputTokens: number,
  cachedInputTokens: number
): number {
  const cached = Math.min(cachedInputTokens, inputTokens);
  const uncached = Math.max(0, inputTokens - cached);
  const cachedRate =
    pricing.cachedInputPerMillionUSD ?? pricing.inputPerMillionUSD;
  return (
    (uncached * pricing.inputPerMillionUSD +
      cached * cachedRate +
      outputTokens * pricing.outputPerMillionUSD) /
    1_000_000
  );
}

const COMPARISON_EPSILON = 1e-9;

/**
 * Tracks cumulative spend and token usage for a single orchestration run.
 * Warning and exceeded signals are intentionally one-shot so consumers can
 * alert exactly once per threshold crossing.
 */
export class RunBudgetTracker {
  readonly #limitUSD: number | undefined;
  readonly #warningThreshold: number;
  readonly #pricingOverrides: Record<string, ModelPricing>;
  readonly #records: UsageRecord[] = [];

  #spentUSD = 0;
  #inputTokens = 0;
  #outputTokens = 0;
  #cachedInputTokens = 0;
  #estimated = false;
  #warningEmitted = false;
  #exceededEmitted = false;

  constructor(options: RunBudgetTrackerOptions = {}) {
    if (
      options.limitUSD !== undefined &&
      (!Number.isFinite(options.limitUSD) || options.limitUSD < 0)
    ) {
      throw new RangeError("limitUSD must be a non-negative finite number");
    }
    const threshold = options.warningThreshold ?? 0.8;
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      throw new RangeError("warningThreshold must be between 0 and 1");
    }
    this.#limitUSD = options.limitUSD;
    this.#warningThreshold = threshold;
    this.#pricingOverrides = { ...(options.pricingOverrides ?? {}) };
  }

  get limitUSD(): number | undefined {
    return this.#limitUSD;
  }

  recordUsage(input: RecordUsageInput): RecordUsageResult {
    const model = input.model?.trim();
    const pricing = getModelPricing(model, this.#pricingOverrides);
    const inputEstimate = estimateTokenCount(
      input.inputTokens,
      input.promptText
    );
    const outputEstimate = estimateTokenCount(
      input.outputTokens,
      input.responseText
    );
    const cachedInputTokens = nonNegative(input.cachedInputTokens);
    const estimated = inputEstimate.estimated || outputEstimate.estimated;

    const costUSD =
      input.costUSD !== undefined && Number.isFinite(input.costUSD)
        ? nonNegative(input.costUSD)
        : computeCost(
            pricing,
            inputEstimate.tokens,
            outputEstimate.tokens,
            cachedInputTokens
          );

    const record: UsageRecord = {
      inputTokens: inputEstimate.tokens,
      outputTokens: outputEstimate.tokens,
      cachedInputTokens,
      costUSD,
      estimated,
      ...(model !== undefined && model.length > 0 ? { model } : {}),
      ...(input.promptText !== undefined ? { promptText: input.promptText } : {}),
      ...(input.responseText !== undefined
        ? { responseText: input.responseText }
        : {}),
      ...(input.label !== undefined ? { label: input.label } : {})
    };
    this.#records.push(record);

    this.#spentUSD += costUSD;
    this.#inputTokens += inputEstimate.tokens;
    this.#outputTokens += outputEstimate.tokens;
    this.#cachedInputTokens += cachedInputTokens;
    this.#estimated = this.#estimated || estimated;

    const warning = this.#isWarning();
    const exceeded = this.#isExceeded();
    const justCrossedWarning = warning && !this.#warningEmitted;
    const justExceeded = exceeded && !this.#exceededEmitted;
    if (justCrossedWarning) this.#warningEmitted = true;
    if (justExceeded) this.#exceededEmitted = true;

    return {
      snapshot: this.#snapshot(),
      justCrossedWarning,
      justExceeded
    };
  }

  getSnapshot(): BudgetSnapshot {
    return this.#snapshot();
  }

  isExceeded(): boolean {
    return this.#isExceeded();
  }

  #isWarning(): boolean {
    if (this.#limitUSD === undefined) return false;
    if (this.#limitUSD === 0) return true;
    return (
      this.#spentUSD + COMPARISON_EPSILON >=
      this.#limitUSD * this.#warningThreshold
    );
  }

  #isExceeded(): boolean {
    if (this.#limitUSD === undefined) return false;
    if (this.#limitUSD === 0) return true;
    return this.#spentUSD + COMPARISON_EPSILON >= this.#limitUSD;
  }

  #snapshot(): BudgetSnapshot {
    const limit = this.#limitUSD;
    return {
      warningThreshold: this.#warningThreshold,
      spentUSD: this.#spentUSD,
      inputTokens: this.#inputTokens,
      outputTokens: this.#outputTokens,
      cachedInputTokens: this.#cachedInputTokens,
      warning: this.#isWarning(),
      exceeded: this.#isExceeded(),
      estimated: this.#estimated,
      records: [...this.#records],
      ...(limit === undefined
        ? {}
        : {
            limitUSD: limit,
            remainingUSD: Math.max(0, limit - this.#spentUSD),
            percentUsed:
              limit === 0
                ? this.#spentUSD > 0
                  ? 1
                  : 0
                : Math.min(1, this.#spentUSD / limit)
          })
    };
  }
}
