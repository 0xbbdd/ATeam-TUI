import { describe, expect, it, vi } from "vitest";
import {
  Orchestrator,
  type Planner,
  type Reviewer,
  type TaskExecutor
} from "../../src/orchestrator/index.js";
import type { OrchestratorEvent } from "../../src/protocol/events.js";
import type { TaskResult, TaskSpec, TeamPlan } from "../../src/protocol/team.js";

function singleTaskPlan(reviewerRequired = false): TeamPlan {
  return {
    version: 1,
    mode: "delegate",
    intent: "Fix script permissions and verify output",
    tasks: [
      {
        id: "t1",
        role: "coder",
        title: "Make script executable and run check",
        instruction: "chmod +x script.py and run pytest",
        dependsOn: [],
        workspace: "shared",
        acceptance: ["script.py is executable", "pytest passes"],
        priority: "high"
      }
    ],
    finalization: {
      instruction: "Summarize changes",
      reviewerRequired
    }
  };
}

describe("Orchestrator fast-path & on-demand reviewer optimizations", () => {
  it("skips separate Reviewer and Finalizer cold-starts on clean single-task completion when fastPath + reviewPolicy=on_demand", async () => {
    const events: OrchestratorEvent[] = [];
    const createPlan = vi.fn(async () => singleTaskPlan(false));
    const finalize = vi.fn(async () => "should not be called");
    const reviewTask = vi.fn(async (task: TaskSpec) => ({
      taskId: task.id,
      approved: true,
      summary: "ok",
      issues: []
    }));
    const executeTask = vi.fn(
      async (task: TaskSpec): Promise<TaskResult> => ({
        taskId: task.id,
        status: "done",
        summary: "chmod +x applied and 5/5 tests passed",
        changedFiles: ["script.py"],
        artifacts: [],
        tests: [{ command: "pytest", status: "passed" }],
        blockers: []
      })
    );

    const orchestrator = new Orchestrator({
      planner: { createPlan, finalize } satisfies Planner,
      executor: { executeTask } satisfies TaskExecutor,
      reviewer: { reviewTask } satisfies Reviewer,
      events: { emit: (e) => { events.push(e); } },
      reviewPolicy: "on_demand",
      fastPath: true
    });

    const result = await orchestrator.run("fix script.py", "/repo");
    expect(result.status).toBe("completed");
    expect(result.summary).toBe("chmod +x applied and 5/5 tests passed");
    expect(createPlan).toHaveBeenCalledTimes(1);
    expect(executeTask).toHaveBeenCalledTimes(1);
    expect(reviewTask).not.toHaveBeenCalled();
    expect(finalize).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === "review.started")).toBe(false);
  });

  it("still invokes Reviewer under reviewPolicy=on_demand when reviewerRequired=true or on retry", async () => {
    const reviewTask = vi.fn(async (task: TaskSpec) => ({
      taskId: task.id,
      approved: true,
      summary: "verified",
      issues: []
    }));

    // Case 1: reviewerRequired = true forces review even with passing tests.
    const orchRequired = new Orchestrator({
      planner: { createPlan: async () => singleTaskPlan(true) },
      executor: {
        executeTask: async (task) => ({
          taskId: task.id,
          status: "done",
          summary: "done",
          changedFiles: ["a.ts"],
          artifacts: [],
          tests: [{ command: "pnpm test", status: "passed" }],
          blockers: []
        })
      },
      reviewer: { reviewTask },
      events: { emit: () => undefined },
      reviewPolicy: "on_demand",
      fastPath: true
    });
    await orchRequired.run("critical change", "/repo");
    expect(reviewTask).toHaveBeenCalledTimes(1);

    // Case 2: attempt > 0 (retry after initial failure) forces review.
    reviewTask.mockClear();
    let attempts = 0;
    const orchRetry = new Orchestrator({
      planner: { createPlan: async () => singleTaskPlan(false) },
      executor: {
        executeTask: async (task) => {
          attempts += 1;
          if (attempts === 1) {
            return {
              taskId: task.id,
              status: "failed",
              summary: "first try failed",
              changedFiles: [],
              artifacts: [],
              tests: [{ command: "pytest", status: "failed" }],
              blockers: ["assertion error"]
            };
          }
          return {
            taskId: task.id,
            status: "done",
            summary: "second try passed",
            changedFiles: ["a.py"],
            artifacts: [],
            tests: [{ command: "pytest", status: "passed" }],
            blockers: []
          };
        }
      },
      reviewer: { reviewTask },
      events: { emit: () => undefined },
      reviewPolicy: "on_demand",
      maxRetries: 1,
      fastPath: true
    });
    const retryRes = await orchRetry.run("fix flaky bug", "/repo");
    expect(retryRes.status).toBe("completed");
    expect(attempts).toBe(2);
    expect(reviewTask).toHaveBeenCalledTimes(1);
  });

  it("bypasses Planner and Finalizer cold-starts completely when directWorker=true", async () => {
    const createPlan = vi.fn(async () => singleTaskPlan(false));
    const finalize = vi.fn(async () => "planner finalize");
    const reviewTask = vi.fn(async (task: TaskSpec) => ({
      taskId: task.id,
      approved: true,
      summary: "ok",
      issues: []
    }));
    const executeTask = vi.fn(
      async (task: TaskSpec): Promise<TaskResult> => ({
        taskId: task.id,
        status: "done",
        summary: `Directly completed: ${task.instruction}`,
        changedFiles: ["out.txt"],
        artifacts: [],
        tests: [{ command: "test -f out.txt", status: "passed" }],
        blockers: []
      })
    );

    const orchestrator = new Orchestrator({
      planner: { createPlan, finalize },
      executor: { executeTask },
      reviewer: { reviewTask },
      events: { emit: () => undefined },
      reviewPolicy: "on_demand"
    });

    const result = await orchestrator.run("Create out.txt with hello", "/repo", {
      directWorker: true
    });
    expect(result.status).toBe("completed");
    expect(result.summary).toBe("Directly completed: Create out.txt with hello");
    expect(result.plan.tasks).toHaveLength(1);
    expect(createPlan).not.toHaveBeenCalled();
    expect(finalize).not.toHaveBeenCalled();
    expect(reviewTask).not.toHaveBeenCalled();
    expect(executeTask).toHaveBeenCalledTimes(1);
  });
});
