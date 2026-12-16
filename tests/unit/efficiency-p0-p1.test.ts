import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatBoundedTaskReports } from "../../src/orchestrator/agents.js";
import { Orchestrator } from "../../src/orchestrator/orchestrator.js";
import type { Planner, TaskExecutor } from "../../src/orchestrator/contracts.js";
import type { OrchestratorEvent } from "../../src/protocol/events.js";
import {
  ToolSearchEngine,
  repairDeferredArguments,
  type ToolContribution
} from "../../src/plugins/tool-search.js";
import {
  ConstraintLedger,
  MAX_LEDGER_TOKENS,
  estimateTokens,
  SessionManager
} from "../../src/session/index.js";
import { SqliteRunStore } from "../../src/storage/store.js";
import { createTuiStore } from "../../src/tui/store.js";

const tempDirs: string[] = [];

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "ateam-eff-p01-"));
  tempDirs.push(dir);
  return join(dir, "state.sqlite");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("P0 & P1 harness efficiency mechanisms", () => {
  it("P0: persists Constraint Ledger across compaction, honors supersession/expiry, and obeys 500-token cap", () => {
    const store = new SqliteRunStore(tempDb());
    try {
      const session = store.createSession({ cwd: "/work/repo", title: "Auth refactor" });
      const ledger = new ConstraintLedger(store);

      const c1 = ledger.recordConstraint(session.id, "Use session cookies");
      const c2 = ledger.recordConstraint(session.id, "Switch to stateless HS256 JWT tokens", {
        supersedesId: c1.id
      });
      ledger.recordCorrection(session.id, "Never modify public REST response shapes");
      ledger.recordConstraint(session.id, "Expired rule", {
        expiresAt: "2020-01-01T00:00:00.000Z"
      });
      const q1 = ledger.recordOpenQuestion(session.id, "Should refresh tokens rotate?");
      ledger.close(q1.id, "Yes, rotate on each use");

      const active = ledger.listActive(session.id);
      expect(active.map((e) => e.id)).toContain(c2.id);
      expect(active.map((e) => e.id)).not.toContain(c1.id);
      expect(active.map((e) => e.id)).not.toContain(q1.id);
      expect(active.some((e) => e.content === "Expired rule")).toBe(false);

      // Add many constraints to verify hard 500-token cap
      for (let i = 0; i < 40; i += 1) {
        ledger.recordConstraint(
          session.id,
          `Constraint #${i}: enforce strict lint, zero warnings, and deterministic fixtures across module ${i}`
        );
      }
      const promptBlock = ledger.formatForPrompt(session.id);
      expect(promptBlock).toContain("[CORRECTION]");
      expect(promptBlock).toContain("Never modify public REST response shapes");
      expect(estimateTokens(promptBlock)).toBeLessThanOrEqual(MAX_LEDGER_TOKENS + 40);
    } finally {
      store.close();
    }
  });

  it("P0: bounds huge worker <task-report> outputs to head/tail excerpts with pointer", () => {
    const huge = Array.from({ length: 800 }, (_, i) => `Detail line ${i}: verification payload value`).join("\n");
    const report = formatBoundedTaskReports([
      {
        taskId: "t1",
        status: "done",
        summary: huge,
        changedFiles: ["src/auth.ts"],
        artifacts: ["artifacts/report.md"],
        tests: [{ command: "pnpm test", status: "passed" }],
        blockers: []
      }
    ]);
    expect(report).toContain('<task-report id="t1" status="done">');
    expect(report).toContain("Detail line 0:");
    expect(report).toContain("Detail line 799:");
    expect(report).toContain("omitted ~");
    expect(report).toContain("changedFiles: src/auth.ts");
    expect(estimateTokens(report)).toBeLessThan(2_400);
  });

  it("P0: Stall Watchdog emits task.stalled non-intrusively and TuiStore clears it when output resumes", async () => {
    const events: OrchestratorEvent[] = [];
    const tuiStore = createTuiStore({ cwd: "/work/repo" });
    const planner: Planner = {
      createPlan: async () => ({
        version: 1,
        mode: "delegate",
        intent: "slow task",
        tasks: [
          {
            id: "t1",
            role: "researcher",
            title: "Run slow check",
            instruction: "Inspect",
            dependsOn: [],
            workspace: "readonly",
            acceptance: ["done"],
            priority: "high"
          }
        ]
      })
    };
    const executor: TaskExecutor = {
      executeTask: async (task, _ctx, onProgress) => {
        await new Promise((resolve) => setTimeout(resolve, 90));
        onProgress?.("Resumed progress!");
        return {
          taskId: task.id,
          status: "done",
          summary: "Finished after stall",
          changedFiles: [],
          artifacts: [],
          tests: [],
          blockers: []
        };
      }
    };

    const orchestrator = new Orchestrator({
      planner,
      executor,
      stallTimeoutMs: 40,
      events: {
        emit: (event) => {
          events.push(event);
          tuiStore.events.emit(event);
        }
      }
    });

    const result = await orchestrator.run("slow task", "/work/repo");
    expect(result.status).toBe("completed");
    expect(events.some((e) => e.type === "task.stalled" && e.taskId === "t1")).toBe(true);
    // Stall flag cleared once task resumed/finished
    expect(tuiStore.getSnapshot().workerSessions.find((w) => w.taskId === "t1")?.stalled).toBe(false);
  });

  it("P1: supports dual-watermark async background compaction + FTS on-demand history retrieval + crash recovery", async () => {
    const store = new SqliteRunStore(tempDb());
    try {
      const sessions = new SessionManager(store, {
        contextBudgetTokens: 1_000,
        softCompactionTriggerTokens: 350,
        compactionTriggerTokens: 850,
        recentMessageWindow: 2,
        compactionThreshold: 12
      });
      const session = sessions.createSession("/work/repo", "Long session");
      sessions.ledger.recordConstraint(session.id, "Keep API backwards-compatible");

      sessions.appendMessage({
        sessionId: session.id,
        kind: "user",
        content: "Earlier we configured Redis sentinel on port 26379 with TLS enabled."
      });
      for (let i = 0; i < 6; i += 1) {
        sessions.appendMessage({
          sessionId: session.id,
          kind: i % 2 === 0 ? "planner" : "user",
          content: `Turn ${i}: ${"detailed architecture discussion ".repeat(25)}`
        });
      }

      const scheduled = sessions.scheduleDualWatermarkCompaction(session.id);
      expect(["background", "blocking"]).toContain(scheduled.mode);
      if (scheduled.promise) await scheduled.promise;

      // Constraint ledger survived compaction intact
      expect(sessions.formatLedger(session.id)).toContain("Keep API backwards-compatible");

      // On-demand FTS retrieval still finds the archived Redis port from Turn 1
      const hits = sessions.searchHistory(session.id, "Redis 26379");
      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0]?.content).toContain("26379");

      // Crash recovery: active interrupted run marked failed; undelivered completed run surfaced once
      await store.createRun("run-interrupted", "Hung task", "/work/repo", session.id);
      await store.updateRun("run-interrupted", "executing");
      await store.createRun("run-done-undelivered", "Completed before exit", "/work/repo", session.id);
      await store.updateRun("run-done-undelivered", "completed", "All tests green");

      const report = store.recoverInterruptedRuns();
      expect(report.interruptedRuns.map((r) => r.id)).toEqual(["run-interrupted"]);
      expect(report.interruptedRuns[0]?.status).toBe("failed");
      expect(report.undeliveredCompletedRuns.map((r) => r.id)).toEqual(["run-done-undelivered"]);

      store.markRunDelivered("run-done-undelivered");
      expect(store.recoverInterruptedRuns().undeliveredCompletedRuns).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("P1: ToolSearchEngine defers over threshold, freezes prefix across mid-window changes, ranks via BM25, and repairs arguments", async () => {
    const executed = vi.fn(async (args: unknown) => args);
    const tools: ToolContribution[] = Array.from({ length: 10 }, (_, i) => ({
      kind: "tool",
      id: `github:tool-${i}`,
      name: i === 3 ? "mcp__github__create_pull_request" : `mcp__github__tool_${i}`,
      description:
        i === 3
          ? "Create a GitHub pull request with title, head branch, and base branch"
          : `Auxiliary github helper tool number ${i}`,
      execute: executed
    }));

    const engine = new ToolSearchEngine({ maxInlineTools: 4 });
    engine.syncTools(tools);
    const snap1 = engine.getWindowSnapshot();
    expect(snap1.mode).toBe("deferred");
    expect(snap1.inlineTools).toHaveLength(0);
    expect(snap1.catalogText).toContain("<deferred_tools");
    expect(snap1.catalogText).toContain("github");

    // Mid-window tool addition MUST keep frozen catalog byte-identical and emit a trailing notice
    engine.syncTools([
      ...tools,
      {
        kind: "tool",
        id: "slack:post",
        name: "mcp__slack__post_message",
        description: "Send a message to a Slack channel",
        execute: executed
      }
    ]);
    const snap2 = engine.getWindowSnapshot();
    expect(snap2.catalogText).toBe(snap1.catalogText);
    const notices = engine.consumeTrailingNotices();
    expect(notices[0]).toContain("mcp__slack__post_message");

    // BM25 search finds the PR tool #1
    const hits = engine.search("pull request branch", 3);
    expect(hits[0]?.name).toBe("mcp__github__create_pull_request");

    // Lossless argument repair coerces stringified primitives while preserving leading-zero strings
    expect(
      repairDeferredArguments({
        count: "42",
        draft: "true",
        badge: "007",
        tags: '["ci", "urgent"]'
      })
    ).toEqual({
      count: 42,
      draft: true,
      badge: "007",
      tags: ["ci", "urgent"]
    });

    await engine.invoke("mcp__github__create_pull_request", {
      number: "12",
      draft: "false"
    });
    expect(executed).toHaveBeenCalledWith({ number: 12, draft: false }, {});
  });
});
