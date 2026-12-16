import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryManager } from "../../src/memory/manager.js";
import { Orchestrator } from "../../src/orchestrator/orchestrator.js";
import type {
  Planner,
  Reviewer,
  RunContext,
  TaskExecutor
} from "../../src/orchestrator/contracts.js";
import { PLUGIN_API_VERSION, PluginRegistry } from "../../src/plugins/index.js";
import {
  SessionManager,
  compressHistoricalContent,
  estimateTokens,
  formatSessionContextForPrompt
} from "../../src/session/index.js";
import { SqliteRunStore } from "../../src/storage/store.js";

const tempDirs: string[] = [];
const stores: SqliteRunStore[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ateam-session-memory-"));
  tempDirs.push(dir);
  return dir;
}

function makeStore(dir: string): SqliteRunStore {
  const store = new SqliteRunStore(join(dir, "state.sqlite"));
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("SessionManager and MemoryManager", () => {
  it("migrates legacy v1 databases and persists sessions, messages, and memories", async () => {
    const dir = makeDir();
    const dbPath = join(dir, "legacy.sqlite");
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        goal TEXT NOT NULL,
        cwd TEXT NOT NULL,
        status TEXT NOT NULL,
        summary TEXT,
        plan_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO runs (id, goal, cwd, status, summary, plan_json, created_at, updated_at)
      VALUES ('old-run', 'Legacy goal', '/repo', 'completed', 'ok', NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      PRAGMA user_version = 1;
    `);
    legacy.close();

    const store = new SqliteRunStore(dbPath);
    stores.push(store);
    expect(store.getRun("old-run")?.sessionId).toBeNull();

    const sessions = new SessionManager(store);
    const created = sessions.createSession(dir, "Refactor auth");
    sessions.appendMessage({
      sessionId: created.id,
      kind: "user",
      content: "Inspect auth middleware"
    });
    sessions.appendMessage({
      sessionId: created.id,
      kind: "planner",
      content: "Found JWT validation in src/auth.ts"
    });

    const detail = sessions.getSessionDetail(created.id);
    expect(detail?.messages).toHaveLength(2);
    expect(detail?.messages[0]?.seq).toBe(1);
    expect(detail?.messages[1]?.seq).toBe(2);

    // Dedup upsert by memoryKey + English FTS5 & Chinese substring recall
    const memories = new MemoryManager(store);
    const first = memories.remember({
      scope: "project",
      scopeKey: dir,
      kind: "preference",
      memoryKey: "pkg-manager",
      content: "Always use pnpm instead of npm in this repository",
      tags: ["tooling", "build"]
    });
    const updated = memories.remember({
      scope: "project",
      scopeKey: dir,
      kind: "preference",
      memoryKey: "pkg-manager",
      content: "Always use pnpm check before pushing changes",
      tags: ["tooling", "ci"]
    });
    expect(updated.id).toBe(first.id);

    memories.remember({
      scope: "project",
      scopeKey: dir,
      kind: "decision",
      content: "认证服务统一使用 SQLite 存储会话记录",
      tags: ["架构"]
    });

    const englishHits = await memories.recall({
      query: "how to run pnpm checks",
      cwd: dir
    });
    expect(englishHits.some((m) => m.id === first.id)).toBe(true);

    const chineseHits = await memories.recall({
      query: "会话记录怎么存储",
      cwd: dir
    });
    expect(
      chineseHits.some((m) => m.content.includes("SQLite 存储会话记录"))
    ).toBe(true);

    // Deleting a session cleans up session-scoped memories as well.
    const sessionMem = memories.remember({
      scope: "session",
      scopeKey: created.id,
      kind: "fact",
      content: "Temporary session note"
    });
    expect(sessions.deleteSession(created.id)).toBe(true);
    expect(memories.get(sessionMem.id)).toBeNull();
  });

  it("compacts long session transcripts into rolling summary", () => {
    const dir = makeDir();
    const store = makeStore(dir);
    const sessions = new SessionManager(store, {
      recentMessageWindow: 4,
      compactionThreshold: 8
    });
    const session = sessions.createSession(dir, "Long chat");
    for (let i = 1; i <= 10; i += 1) {
      sessions.appendMessage({
        sessionId: session.id,
        kind: i % 2 === 1 ? "user" : "planner",
        content: `Turn ${i} content`
      });
    }

    const ctx = sessions.buildContext(session.id);
    expect(ctx?.summary).toContain("Turn 1 content");
    expect(ctx?.recentMessages).toHaveLength(4);
    expect(ctx?.recentMessages[0]?.content).toBe("Turn 7 content");
  });

  it("injects multi-turn session history, dependency working memory, and memories through Orchestrator", async () => {
    const dir = makeDir();
    const store = makeStore(dir);
    const registry = new PluginRegistry();
    await registry.activate({
      manifest: {
        id: "@test/memory-hook",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION
      },
      activate(ctx) {
        ctx.register({
          kind: "hook",
          id: "memory-recall-hook",
          event: "memory/recall",
          mode: "waterfall",
          handler: async (payload, next) => {
            const current = await next(payload);
            return current;
          }
        });
      }
    });

    const sessions = new SessionManager(store);
    const memories = new MemoryManager(store, { pluginRegistry: registry });
    memories.remember({
      scope: "project",
      scopeKey: dir,
      kind: "preference",
      content: "Prefer strict TypeScript without any"
    });

    const plannerContexts: RunContext[] = [];
    const workerContexts = new Map<string, RunContext>();
    let reviewCount = 0;

    const planner: Planner = {
      createPlan: vi.fn(async (goal, context) => {
        plannerContexts.push(context);
        return {
          version: 1 as const,
          intent: goal,
          tasks: [
            {
              id: "t1",
              role: "researcher" as const,
              title: "Inspect codebase",
              instruction: "Find entrypoints",
              dependsOn: [],
              workspace: "readonly" as const,
              acceptance: ["entrypoints listed"],
              priority: "high" as const
            },
            {
              id: "t2",
              role: "coder" as const,
              title: "Implement feature",
              instruction: "Apply fix based on research",
              dependsOn: ["t1"],
              workspace: "shared" as const,
              acceptance: ["tests pass"],
              priority: "high" as const
            }
          ]
        };
      }),
      finalize: vi.fn(async (goal) => `Completed: ${goal}`)
    };

    const executor: TaskExecutor = {
      executeTask: vi.fn(async (task, context) => {
        workerContexts.set(task.id, context);
        return {
          taskId: task.id,
          status: "done" as const,
          summary:
            task.id === "t1"
              ? "Found entry at src/index.ts"
              : "Implemented fix cleanly",
          changedFiles: task.id === "t2" ? ["src/index.ts"] : [],
          artifacts: [],
          tests: [],
          blockers: []
        };
      })
    };

    const reviewer: Reviewer = {
      reviewTask: vi.fn(async (task) => {
        if (task.id === "t2") {
          reviewCount += 1;
          if (reviewCount === 1) {
            return {
              taskId: task.id,
              approved: false,
              summary: "Missing edge-case test",
              issues: ["Add unit test for null input"]
            };
          }
        }
        return {
          taskId: task.id,
          approved: true,
          summary: "Approved",
          issues: []
        };
      })
    };

    const orchestrator = new Orchestrator({
      planner,
      executor,
      reviewer,
      events: { emit: () => undefined },
      store,
      sessions,
      memories,
      maxRetries: 1
    });

    const session = sessions.createSession(dir, "Feature work");
    const firstRun = await orchestrator.run("Add login endpoint", dir, {
      sessionId: session.id
    });
    expect(firstRun.status).toBe("completed");
    expect(firstRun.sessionId).toBe(session.id);

    // Downstream worker t2 must receive upstream t1's result as working memory.
    const t2Context = workerContexts.get("t2");
    expect(t2Context?.dependencyResults?.t1?.summary).toBe(
      "Found entry at src/index.ts"
    );

    // Rejected review on first attempt of t2 must be consolidated as a project lesson!
    const projectLessons = memories.list({
      scope: "project",
      scopeKey: dir,
      kind: "lesson"
    });
    expect(
      projectLessons.some((lesson) =>
        lesson.content.includes("Add unit test for null input")
      )
    ).toBe(true);

    // Second turn in the same session receives Turn 1's conversation history + memories.
    const secondRun = await orchestrator.run("Add logout endpoint", dir, {
      sessionId: session.id
    });
    expect(secondRun.status).toBe("completed");
    expect(plannerContexts[1]?.recentMessages?.some((m) =>
      m.content.includes("Add login endpoint")
    )).toBe(true);
    expect(plannerContexts[1]?.recentMessages?.some((m) =>
      m.content.includes("Completed: Add login endpoint")
    )).toBe(true);
    expect(plannerContexts[1]?.memories?.some((m) =>
      m.content.includes("Prefer strict TypeScript")
    )).toBe(true);

    await registry.dispose();
  });

  it("estimates tokens accurately and compresses long code blocks, diffs, and tool payloads", () => {
    const enTokens = estimateTokens("Implement authentication middleware with JWT verification");
    const zhTokens = estimateTokens("实现基于 SQLite 的会话上下文语义压缩与记忆召回功能");
    expect(enTokens).toBeGreaterThanOrEqual(8);
    expect(enTokens).toBeLessThanOrEqual(24);
    expect(zhTokens).toBeGreaterThanOrEqual(14);
    expect(zhTokens).toBeLessThanOrEqual(36);

    // Long fenced TypeScript block is compressed with head, tail, and omission count.
    const bigCode = [
      "Here is the file:",
      "```ts",
      ...Array.from({ length: 30 }, (_, i) => `export const line${i + 1} = ${i + 1};`),
      "```"
    ].join("\n");
    const compressedCode = compressHistoricalContent(bigCode);
    expect(compressedCode).toContain("```ts");
    expect(compressedCode).toContain("export const line1 = 1;");
    expect(compressedCode).toContain("export const line30 = 30;");
    expect(compressedCode).toContain("omitted from ts block");
    expect(estimateTokens(compressedCode)).toBeLessThan(estimateTokens(bigCode));

    // Verbose XML tool output & large JSON payloads are compressed cleanly.
    const bigToolPayload = `<tool_result>${Array.from({ length: 30 }, (_, i) => `row-${i}: ${"x".repeat(40)}`).join("\n")}</tool_result>`;
    const compressedTool = compressHistoricalContent(bigToolPayload);
    expect(compressedTool).toContain("tool output compressed");
    expect(compressedTool.length).toBeLessThan(bigToolPayload.length / 2);

    const bigJson = JSON.stringify(
      Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`key_${i}`, "value_".repeat(10)]))
    );
    const compressedJson = compressHistoricalContent(bigJson);
    expect(compressedJson).toContain("JSON object (40 keys:");
    expect(compressedJson).toContain("tokens omitted");

    // Raw git diff is collapsed to changed file headers + summary.
    const bigDiff = [
      "diff --git a/src/auth.ts b/src/auth.ts",
      ...Array.from({ length: 40 }, (_, i) => `+const authLine${i} = true;`)
    ].join("\n");
    const compressedDiff = compressHistoricalContent(bigDiff);
    expect(compressedDiff).toContain("diff --git a/src/auth.ts b/src/auth.ts");
    expect(compressedDiff).toContain("git diff compressed");
  });

  it("runs LLM semantic compaction with watermark tracking, focus hint, and graceful fallback", async () => {
    const dir = makeDir();
    const store = makeStore(dir);
    const summarizer = vi.fn(async (input) => {
      expect(input.messages.length).toBeGreaterThan(0);
      return [
        "### Goal & Context",
        `- Semantic summary (${input.focus ?? "auto"}) covering ${input.messages.length} turns`,
        "### Key Files & Artifacts",
        "- src/auth/jwt.ts"
      ].join("\n");
    });

    const sessions = new SessionManager(store, {
      recentMessageWindow: 3,
      compactionThreshold: 6,
      contextBudgetTokens: 2_000,
      compactionTriggerTokens: 800,
      summarizer
    });
    const session = sessions.createSession(dir, "Auth work");
    for (let i = 1; i <= 8; i += 1) {
      sessions.appendMessage({
        sessionId: session.id,
        kind: i % 2 === 1 ? "user" : "planner",
        content: `Turn ${i}: discuss src/auth/jwt.ts ${"detail ".repeat(40)}`
      });
    }

    // Auto-compaction via prepareContext uses LLM summarizer and persists watermark.
    const prepared = await sessions.prepareContext(session.id);
    expect(summarizer).toHaveBeenCalledTimes(1);
    expect(prepared?.summary).toContain("Semantic summary (auto)");
    expect(prepared?.session.compactedUpToSeq).toBe(5);
    expect(prepared?.recentMessages).toHaveLength(3);
    expect(prepared?.recentMessages[0]?.seq).toBe(6);
    expect(prepared?.usage.compactedMessages).toBe(5);

    // Calling prepareContext again immediately does NOT re-invoke the LLM.
    await sessions.prepareContext(session.id);
    expect(summarizer).toHaveBeenCalledTimes(1);

    // Manual force compaction with focus hint compacts remaining turns and reduces tokens.
    const manual = await sessions.compactSession(session.id, {
      force: true,
      keepRecent: 1,
      focus: "JWT verification"
    });
    expect(summarizer).toHaveBeenCalledTimes(2);
    expect(manual.strategy).toBe("llm");
    expect(manual.summary).toContain("JWT verification");
    expect(manual.compactedCount).toBe(2);
    expect(manual.retainedCount).toBe(1);
    expect(manual.tokensAfter).toBeLessThan(manual.tokensBefore);
    expect(manual.savedTokens).toBeGreaterThan(0);

    // Fallback path when LLM summarizer throws still succeeds with structured summary.
    sessions.appendMessage({
      sessionId: session.id,
      kind: "user",
      content: "Check src/session/manager.ts compaction"
    });
    sessions.appendMessage({
      sessionId: session.id,
      kind: "planner",
      content: "Updated src/session/manager.ts cleanly"
    });
    const fallbackResult = await sessions.compactSession(session.id, {
      force: true,
      keepRecent: 1,
      summarizer: async () => {
        throw new Error("LLM offline");
      }
    });
    expect(fallbackResult.strategy).toBe("fallback");
    expect(fallbackResult.summary).toContain("### Key Files & Artifacts");
    expect(fallbackResult.summary).toContain("src/session/manager.ts");

    // Prompt formatter compresses verbose blocks in historical recentMessages.
    const formatted = formatSessionContextForPrompt({
      conversationSummary: fallbackResult.summary,
      recentMessages: [
        {
          id: "m1",
          sessionId: session.id,
          runId: null,
          seq: 1,
          kind: "planner",
          taskId: null,
          content: `\`\`\`ts\n${Array.from({ length: 25 }, (_, i) => `const v${i} = ${i};`).join("\n")}\n\`\`\``,
          createdAt: new Date().toISOString()
        },
        {
          id: "m2",
          sessionId: session.id,
          runId: null,
          seq: 2,
          kind: "user",
          taskId: null,
          content: "Latest question",
          createdAt: new Date().toISOString()
        },
        {
          id: "m3",
          sessionId: session.id,
          runId: null,
          seq: 3,
          kind: "planner",
          taskId: null,
          content: "Latest reply",
          createdAt: new Date().toISOString()
        }
      ]
    });
    expect(formatted).toContain("Earlier session summary:");
    expect(formatted).toContain("omitted from ts block");
  });
});
