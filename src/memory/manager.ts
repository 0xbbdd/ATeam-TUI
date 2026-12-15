import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { PluginRegistry } from "../plugins/registry.js";
import type {
  AgentRole,
  ReviewResult,
  TaskResult,
  TeamPlan
} from "../protocol/team.js";
import type {
  ListMemoriesFilter,
  MemoryKind,
  MemoryScope,
  SaveMemoryInput,
  SqliteRunStore,
  StoredMemory
} from "../storage/store.js";

export interface MemoryManagerOptions {
  pluginRegistry?: PluginRegistry;
  defaultRecallLimit?: number;
  defaultMaxChars?: number;
}

export interface MemoryRecallInput {
  query: string;
  cwd: string;
  sessionId?: string | undefined;
  role?: AgentRole | undefined;
  limit?: number | undefined;
  maxChars?: number | undefined;
}

export interface MemoryRecallHookPayload {
  readonly input: MemoryRecallInput;
  readonly memories: readonly StoredMemory[];
}

export interface MemoryConsolidationInput {
  runId: string;
  cwd: string;
  sessionId?: string | undefined;
  goal: string;
  plan: TeamPlan;
  results: readonly TaskResult[];
  reviews?: readonly ReviewResult[] | undefined;
  summary: string;
  candidates?: readonly SaveMemoryInput[] | undefined;
}

export interface MemoryConsolidateHookPayload {
  readonly input: MemoryConsolidationInput;
  readonly saved: readonly StoredMemory[];
}

const DEFAULT_RECALL_LIMIT = 8;
const DEFAULT_MAX_CHARS = 3_000;

/**
 * Manages durable agent memories across global, project, session, and role
 * scopes with FTS5 + substring recall and automatic lesson consolidation.
 */
export class MemoryManager {
  readonly #store: SqliteRunStore;
  readonly #pluginRegistry: PluginRegistry | undefined;
  readonly #defaultRecallLimit: number;
  readonly #defaultMaxChars: number;

  constructor(store: SqliteRunStore, options: MemoryManagerOptions = {}) {
    this.#store = store;
    this.#pluginRegistry = options.pluginRegistry;
    this.#defaultRecallLimit = Math.max(
      1,
      options.defaultRecallLimit ?? DEFAULT_RECALL_LIMIT
    );
    this.#defaultMaxChars = Math.max(
      400,
      options.defaultMaxChars ?? DEFAULT_MAX_CHARS
    );
  }

  remember(input: SaveMemoryInput): StoredMemory {
    return this.#store.saveMemory(input);
  }

  get(id: string): StoredMemory | null {
    return this.#store.getMemory(id);
  }

  list(filter: ListMemoriesFilter = {}): StoredMemory[] {
    return this.#store.listMemories(filter);
  }

  delete(id: string): boolean {
    return this.#store.deleteMemory(id);
  }

  async recall(input: MemoryRecallInput): Promise<StoredMemory[]> {
    const limit = Math.max(1, input.limit ?? this.#defaultRecallLimit);
    const maxChars = Math.max(200, input.maxChars ?? this.#defaultMaxChars);
    const projectRoot = resolve(input.cwd);
    const scopes: Array<{ scope: MemoryScope; scopeKey: string }> = [
      { scope: "project", scopeKey: projectRoot },
      { scope: "global", scopeKey: "" }
    ];
    if (input.sessionId) {
      scopes.unshift({ scope: "session", scopeKey: input.sessionId });
    }
    if (input.role) {
      scopes.push({ scope: "role", scopeKey: input.role });
    }

    const byId = new Map<string, StoredMemory>();

    // Always surface high-confidence preferences for the current project/global.
    const preferences = [
      ...this.#store.listMemories({
        scope: "project",
        scopeKey: projectRoot,
        kind: "preference",
        limit: 4
      }),
      ...this.#store.listMemories({
        scope: "global",
        scopeKey: "",
        kind: "preference",
        limit: 4
      })
    ];
    for (const pref of preferences) {
      byId.set(pref.id, pref);
    }

    // Search query-relevant memories across all active scopes.
    const searched = this.#store.searchMemories(input.query, {
      scopes,
      limit: limit * 2
    });
    for (const memory of searched) {
      byId.set(memory.id, memory);
    }

    // Also include recent session-scoped memories so intra-session facts stay fresh.
    if (input.sessionId) {
      const sessionMemories = this.#store.listMemories({
        scope: "session",
        scopeKey: input.sessionId,
        limit: 4
      });
      for (const memory of sessionMemories) {
        byId.set(memory.id, memory);
      }
    }

    const ranked = [...byId.values()].sort(
      (left, right) => scoreMemory(right) - scoreMemory(left)
    );

    let candidates: readonly StoredMemory[] = ranked.slice(0, limit);
    if (this.#pluginRegistry) {
      try {
        const hooked = await this.#pluginRegistry.runWaterfall<MemoryRecallHookPayload>(
          "memory/recall",
          { input, memories: candidates }
        );
        if (Array.isArray(hooked?.memories)) {
          candidates = hooked.memories;
        }
      } catch {
        // Plugin hook failures must never block orchestration.
      }
    }

    const selected: StoredMemory[] = [];
    let usedChars = 0;
    for (const memory of candidates) {
      const cost = memory.content.length + 40;
      if (selected.length > 0 && usedChars + cost > maxChars) break;
      selected.push(memory);
      usedChars += cost;
      if (selected.length >= limit) break;
    }

    this.#store.touchMemories(selected.map((memory) => memory.id));
    return selected;
  }

  async consolidateFromRun(
    input: MemoryConsolidationInput
  ): Promise<StoredMemory[]> {
    const projectRoot = resolve(input.cwd);
    const saved: StoredMemory[] = [];

    for (const candidate of input.candidates ?? []) {
      const trimmed = candidate.content.trim();
      if (trimmed.length === 0) continue;
      saved.push(
        this.#store.saveMemory({
          ...candidate,
          scopeKey:
            candidate.scopeKey ??
            (candidate.scope === "project"
              ? projectRoot
              : candidate.scope === "session"
                ? (input.sessionId ?? "")
                : ""),
          sourceRunId: candidate.sourceRunId ?? input.runId
        })
      );
    }

    // Automatically distill lessons from rejected reviews.
    for (const review of input.reviews ?? []) {
      if (review.approved) continue;
      const issueText =
        review.issues.length > 0
          ? review.issues.join("; ")
          : review.summary.trim();
      if (issueText.length === 0) continue;
      const content = `Avoid review issue (${review.taskId}): ${issueText}`.slice(
        0,
        400
      );
      saved.push(
        this.#store.saveMemory({
          scope: "project",
          scopeKey: projectRoot,
          kind: "lesson",
          memoryKey: `review-lesson:${shortHash(issueText)}`,
          content,
          tags: ["review", "lesson"],
          confidence: 0.75,
          sourceRunId: input.runId
        })
      );
    }

    // Capture concrete task blockers as project lessons for future runs.
    for (const result of input.results) {
      if (result.status !== "failed" && result.status !== "blocked") continue;
      const concrete = result.blockers
        .map((blocker) => blocker.trim())
        .filter(
          (blocker) =>
            blocker.length > 0 &&
            !blocker.startsWith("Dependency ") &&
            !blocker.startsWith("Timed out after ")
        );
      if (concrete.length === 0) continue;
      const detail = concrete.join("; ");
      const content = `Task blocker encountered (${result.taskId}): ${detail}`.slice(
        0,
        400
      );
      saved.push(
        this.#store.saveMemory({
          scope: "project",
          scopeKey: projectRoot,
          kind: "lesson",
          memoryKey: `blocker:${shortHash(detail)}`,
          content,
          tags: ["blocker", "lesson"],
          confidence: 0.65,
          sourceRunId: input.runId
        })
      );
    }

    if (this.#pluginRegistry) {
      try {
        await this.#pluginRegistry.runHooks<MemoryConsolidateHookPayload>(
          "memory/consolidate",
          { input, saved }
        );
      } catch {
        // Plugin hook failures must never fail run completion.
      }
    }

    return saved;
  }
}

export function formatMemoriesForPrompt(
  memories: readonly StoredMemory[] | undefined
): string {
  if (!memories || memories.length === 0) return "";
  const lines = memories.map(
    (memory) => `- [${memory.scope}/${memory.kind}] ${memory.content}`
  );
  return `Relevant memories:\n${lines.join("\n")}`;
}

export function formatDependencyResultsForPrompt(
  dependencyResults: Readonly<Record<string, TaskResult>> | undefined
): string {
  if (!dependencyResults) return "";
  const entries = Object.entries(dependencyResults);
  if (entries.length === 0) return "";
  const lines = entries.map(([taskId, result]) => {
    const parts = [`- ${taskId} (${result.status}): ${result.summary.trim() || "completed"}`];
    if (result.changedFiles.length > 0) {
      parts.push(`  changedFiles: ${result.changedFiles.join(", ")}`);
    }
    if (result.artifacts.length > 0) {
      parts.push(`  artifacts: ${result.artifacts.join(", ")}`);
    }
    return parts.join("\n");
  });
  return `Upstream dependency results (working memory):\n${lines.join("\n")}`;
}

const SCOPE_WEIGHT: Record<MemoryScope, number> = {
  session: 1.35,
  project: 1.25,
  role: 1.1,
  global: 1.0
};

const KIND_WEIGHT: Record<MemoryKind, number> = {
  preference: 1.2,
  decision: 1.15,
  lesson: 1.1,
  fact: 1.0
};

function scoreMemory(memory: StoredMemory): number {
  const scopeBoost = SCOPE_WEIGHT[memory.scope] ?? 1.0;
  const kindBoost = KIND_WEIGHT[memory.kind] ?? 1.0;
  const updatedMs = Date.parse(memory.updatedAt);
  const ageDays = Number.isFinite(updatedMs)
    ? Math.max(0, (Date.now() - updatedMs) / 86_400_000)
    : 30;
  const recencyBoost = 1 / (1 + ageDays / 30);
  return memory.confidence * scopeBoost * kindBoost + recencyBoost * 0.25;
}

function shortHash(value: string): string {
  return createHash("sha256")
    .update(value.trim().toLowerCase())
    .digest("hex")
    .slice(0, 12);
}
