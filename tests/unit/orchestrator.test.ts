import { describe, expect, it, vi } from "vitest";
import { Orchestrator } from "../../src/orchestrator/orchestrator.js";
import type { Planner, Reviewer, TaskExecutor } from "../../src/orchestrator/contracts.js";
import type { OrchestratorEvent } from "../../src/protocol/events.js";
import type {
  TaskResult,
  TaskSpec,
  TeamPlan
} from "../../src/protocol/team.js";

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

function failed(taskId: string): TaskResult {
  return {
    taskId,
    status: "failed",
    summary: `${taskId} failed`,
    changedFiles: [],
    artifacts: [],
    tests: [],
    blockers: ["failure"]
  };
}

function plan(tasks: TaskSpec[]): TeamPlan {
  return {
    version: 1,
    intent: "test goal",
    tasks,
    finalization: {
      instruction: "finish",
      reviewerRequired: true
    }
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("Orchestrator", () => {
  it("retries failed tasks, reviews successful work, and finalizes", async () => {
    const events: OrchestratorEvent[] = [];
    const createPlan = vi.fn(async () => plan([task("a"), task("b", ["a"])]));
    const revisePlan = vi.fn();
    const finalize = vi.fn(async () => "all work completed");
    const planner: Planner = { createPlan, revisePlan, finalize };

    let attempts = 0;
    const executor: TaskExecutor = {
      executeTask: vi.fn(async (current, _context, onProgress) => {
        attempts += 1;
        onProgress?.(`starting ${current.id}`);
        return attempts === 1 ? failed(current.id) : done(current.id);
      })
    };
    const reviewer: Reviewer = {
      reviewTask: vi.fn(async (current) => ({
        taskId: current.id,
        approved: true,
        summary: "looks good",
        issues: []
      }))
    };

    const orchestrator = new Orchestrator({
      planner,
      executor,
      reviewer,
      events: {
        emit: (event) => {
          events.push(event);
        }
      },
      maxRetries: 1
    });

    const result = await orchestrator.run("test goal", "/tmp/project");

    expect(result.status).toBe("completed");
    expect(result.summary).toBe("all work completed");
    expect(attempts).toBe(3);
    expect(reviewer.reviewTask).toHaveBeenCalledTimes(2);
    expect(finalize).toHaveBeenCalledOnce();
    expect(revisePlan).not.toHaveBeenCalled();

    const eventTypes = events.map((event) => event.type);
    expect(eventTypes).toContain("run.started");
    expect(eventTypes).toContain("run.status");
    expect(eventTypes).toContain("plan.created");
    expect(eventTypes).toContain("task.started");
    expect(eventTypes).toContain("task.output");
    expect(eventTypes).toContain("task.finished");
    expect(eventTypes).toContain("review.finished");
    expect(eventTypes).toContain("run.finished");
  });

  it("revises the plan after failed results and executes the revision", async () => {
    const firstPlan = plan([task("a")]);
    const revisedPlan = plan([task("b")]);
    const createPlan = vi.fn(async () => firstPlan);
    const revisePlan = vi.fn(async () => revisedPlan);
    const finalize = vi.fn(async () => "revised work completed");
    const planner: Planner = { createPlan, revisePlan, finalize };
    const executor: TaskExecutor = {
      executeTask: vi.fn(async (current) =>
        current.id === "a" ? failed(current.id) : done(current.id)
      )
    };

    const orchestrator = new Orchestrator({
      planner,
      executor,
      events: { emit: () => undefined },
      maxRetries: 0
    });

    const result = await orchestrator.run("test goal", "/tmp/project");

    expect(result.status).toBe("completed");
    expect(revisePlan).toHaveBeenCalledOnce();
    expect(executor.executeTask).toHaveBeenCalledTimes(2);
    expect(result.plan).toEqual(revisedPlan);
  });

  it("supports cancellation through Orchestrator.run options", async () => {
    const abort = new AbortController();
    const started = vi.fn();
    const createPlan = vi.fn(async () => plan([task("a")]));
    const planner: Planner = { createPlan };
    const executor: TaskExecutor = {
      executeTask: vi.fn(async (current, context) => {
        started();
        return new Promise<TaskResult>((_resolve, reject) => {
          context.signal.addEventListener(
            "abort",
            () => reject(new Error("aborted")),
            { once: true }
          );
        });
      })
    };

    const orchestrator = new Orchestrator({
      planner,
      executor,
      events: { emit: () => undefined },
      maxRetries: 3
    });

    const running = orchestrator.run("test goal", "/tmp/project", {
      signal: abort.signal
    });
    await waitFor(() => started.mock.calls.length > 0);
    abort.abort(new Error("user cancelled"));

    const result = await running;
    expect(result.status).toBe("cancelled");
    expect(result.results).toEqual([
      expect.objectContaining({ taskId: "a", status: "cancelled" })
    ]);
  });

  it("returns failed without executing an invalid dependency graph", async () => {
    const events: OrchestratorEvent[] = [];
    const executor: TaskExecutor = {
      executeTask: vi.fn(async (current) => done(current.id))
    };
    const planner: Planner = {
      createPlan: async () => plan([task("a", ["missing"])])
    };

    const orchestrator = new Orchestrator({
      planner,
      executor,
      events: {
        emit: (event) => {
          events.push(event);
        }
      }
    });

    const result = await orchestrator.run("test goal", "/tmp/project");

    expect(result.status).toBe("failed");
    expect(executor.executeTask).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === "run.error")).toBe(true);
    expect(events.filter((event) => event.type === "run.error")).toHaveLength(1);
  });
});
