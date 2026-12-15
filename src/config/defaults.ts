import { teamConfigSchema, type TeamConfig } from "./schema.js";

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

/**
 * Canonical defaults. Consumers should treat this object as immutable and use
 * createDefaultConfig() when they need a mutable copy.
 */
export const defaultConfig: TeamConfig = deepFreeze(
  teamConfigSchema.parse({
    version: 1,
    harnesses: [],
    planner: { harness: "agy" },
    workers: {
      coder: { harness: "codex" },
      researcher: { harness: "codex" }
    },
    reviewer: { harness: "codex" },
    defaultWorker: { harness: "codex" },
    orchestration: {
      maxConcurrency: 4,
      maxRetries: 2,
      maxNestedDepth: 1,
      taskTimeoutSeconds: 1_800,
      runBudgetUSD: 20
    },
    workspace: {
      mode: "isolated",
      autoMerge: false,
      cleanup: false
    },
    permissions: {
      defaultPolicy: "confirm",
      autoApproveReadOnly: true,
      allowedPaths: [],
      deniedPaths: []
    },
    ui: {
      theme: "system"
    }
  })
);

export const DEFAULT_CONFIG = defaultConfig;
export const DEFAULT_TEAM_CONFIG = defaultConfig;

export function createDefaultConfig(): TeamConfig {
  return structuredClone(defaultConfig);
}
