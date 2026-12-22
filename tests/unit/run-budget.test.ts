import { describe, expect, it, vi } from "vitest";
import { RunBudgetTracker } from "../../src/orchestrator/budget.js";
import { Orchestrator } from "../../src/orchestrator/orchestrator.js";
import type { Planner, TaskExecutor } from "../../src/orchestrator/contracts.js";
import type { OrchestratorEvent } from "../../src/protocol/events.js";
import type { TaskResult, TaskSpec, TeamPlan } from "../../src/protocol/team.js";
import { createTuiStore } from "../../src/tui/store.js";

function task(id: string, dependsOn: string[] = []): TaskSpec {
  return {
    id,
    role: "coder",
    title: `Task ${id}`,
    instruction: `Execute ${id}`,
    dependsOn,
    workspace: "shared",
    acceptance: [`${id} completes`],
    priority: "medium"
  };
}

function plan(tasks: TaskSpec[]): TeamPlan {
  return { version: 1, intent: "budget test", tasks };
}

function done(taskId: string): TaskResult {
  return {
    taskId,
    status: "done",
    summary: `${taskId} done`,
    changedFiles: [],
    artifacts: [],
    tests: [],
    blockers: []
  };
}

describe("RunBudgetTracker", () => {
  it("prices known models and estimates usage from prompt/response text", () => {
    const tracker = new RunBudgetTracker({ limitUSD: 200 });
    const priced = tracker.recordUsage({
      model: "claude-opus-4",
      inputTokens: 1_000_000,
      outputTokens: 1_000_000
    });
    expect(priced.snapshot.spentUSD).toBeCloseTo(90, 6);
    expect(priced.snapshot.estimated).toBe(false);

    const estimated = tracker.recordUsage({
      model: "gpt-5",
      promptText: "hello world, please inspect this repository",
      responseText: "the repository looks healthy"
    });
    expect(estimated.snapshot.estimated).toBe(true);
    expect(estimated.snapshot.records.at(-1)?.estimated).toBe(true);
    expect(estimated.snapshot.records.at(-1)?.inputTokens).toBeGreaterThan(0);
    expect(estimated.snapshot.spentUSD).toBeGreaterThan(90);
  });
});

describe("Orchestrator run budget", () => {
  it("emits a one-shot 80% warning and completes normally", async () => {
    const events: OrchestratorEvent[] = [];
    const planner: Planner = { createPlan: async () => plan([task("a")]) };
    const executor: TaskExecutor = {
      executeTask: async (current, context) => {
        context.recordUsage?.({ costUSD: 0.85 });
        return done(current.id);
      }
    };
    const orchestrator = new Orchestrator({
      planner,
      executor,
      runBudgetUSD: 1,
      events: { emit: (event) => void events.push(event) }
    });

    const result = await orchestrator.run("budget warning", "/work/repo");
    expect(result.status).toBe("completed");
    expect(
      events.some((event) => event.type === "run.budget" && event.warning === true)
    ).toBe(true);
    expect(events.some((event) => event.type === "run.error")).toBe(false);
  });

  it("aborts remaining work at 100% and reports a budget failure", async () => {
    const events: OrchestratorEvent[] = [];
    const planner: Planner = {
      createPlan: async () => plan([task("a"), task("b", ["a"])])
    };
    const executeTask = vi.fn(async (current: TaskSpec, context: Parameters<TaskExecutor["executeTask"]>[1]) => {
      context.recordUsage?.({ costUSD: 1 });
      return done(current.id);
    });
    const executor: TaskExecutor = { executeTask };
    const orchestrator = new Orchestrator({
      planner,
      executor,
      runBudgetUSD: 1,
      maxConcurrency: 1,
      events: { emit: (event) => void events.push(event) }
    });

    const result = await orchestrator.run("budget cutoff", "/work/repo");
    expect(executeTask).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("failed");
    expect(result.summary).toMatch(/budget exceeded/i);
    expect(result.summary).not.toBe("Run cancelled.");
    expect(
      events.some((event) => event.type === "run.budget" && event.exceeded === true)
    ).toBe(true);
    expect(events.some((event) => event.type === "run.error")).toBe(true);
  });
});

describe("TuiStore budget", () => {
  it("tracks run.budget and resets it on a new turn", async () => {
    const store = createTuiStore({ cwd: "/work/repo" });
    store.beginUserTurn("check budget");
    await store.events.emit({
      type: "run.budget",
      runId: "run-1",
      spentUSD: 0.8,
      limitUSD: 1,
      inputTokens: 120,
      outputTokens: 30,
      warning: true
    });

    expect(store.getSnapshot().budget).toMatchObject({
      spentUSD: 0.8,
      limitUSD: 1,
      warning: true,
      exceeded: false
    });

    store.beginUserTurn("next turn");
    expect(store.getSnapshot().budget).toBeNull();
  });
});
