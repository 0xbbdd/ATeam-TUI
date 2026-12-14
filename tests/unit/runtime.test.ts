import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  EventSink,
  OrchestratorEvent
} from "../../src/protocol/events.js";
import type { TaskResult, TaskSpec } from "../../src/protocol/team.js";
import type {
  Planner,
  Reviewer,
  RunContext,
  TaskExecutor
} from "../../src/orchestrator/contracts.js";
import { Orchestrator } from "../../src/orchestrator/orchestrator.js";
import { WorkspaceTaskExecutor } from "../../src/runtime.js";
import { WorkspaceManager } from "../../src/workspace/manager.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  );
});

describe("WorkspaceTaskExecutor", () => {
  it("fails a task when its timeout expires", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ateam-timeout-"));
    tempDirs.push(cwd);
    const task: TaskSpec = {
      id: "t1",
      role: "worker",
      title: "Slow task",
      instruction: "wait",
      dependsOn: [],
      workspace: "readonly",
      acceptance: ["done"],
      priority: "medium"
    };
    const blockedInner: TaskExecutor = {
      async executeTask(
        _task: TaskSpec,
        context: RunContext
      ): Promise<TaskResult> {
        await new Promise<void>((_resolve, reject) => {
          context.signal.addEventListener(
            "abort",
            () => reject(context.signal.reason),
            { once: true }
          );
        });
        throw new Error("unreachable");
      }
    };
    const events: EventSink = { emit: (_event: OrchestratorEvent) => undefined };
    const workspace = new WorkspaceManager(cwd, { mode: "readonly" });
    const executor = new WorkspaceTaskExecutor(blockedInner, workspace, 0.02);
    const controller = new AbortController();
    const context: RunContext = {
      runId: "run-1",
      goal: "test timeout",
      cwd,
      signal: controller.signal,
      emit: async (event) => events.emit(event),
      now: () => new Date()
    };

    const result = await executor.executeTask(task, context);
    expect(result.status).toBe("failed");
    expect(result.summary).toContain("timed out");
  });
  it("does not accept a late success after the timeout", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ateam-timeout-late-"));
    tempDirs.push(cwd);
    const task: TaskSpec = {
      id: "t1",
      role: "worker",
      title: "Slow success",
      instruction: "wait",
      dependsOn: [],
      workspace: "readonly",
      acceptance: ["done"],
      priority: "medium"
    };
    const lateInner: TaskExecutor = {
      async executeTask(): Promise<TaskResult> {
        await new Promise<void>((resolvePromise) => {
          setTimeout(resolvePromise, 40);
        });
        return {
          taskId: "t1",
          status: "done",
          summary: "late success",
          changedFiles: [],
          artifacts: [],
          tests: [],
          blockers: []
        };
      }
    };
    const events: EventSink = { emit: (_event: OrchestratorEvent) => undefined };
    const workspace = new WorkspaceManager(cwd, { mode: "readonly" });
    const executor = new WorkspaceTaskExecutor(lateInner, workspace, 0.01);
    const context: RunContext = {
      runId: "run-late",
      goal: "test timeout",
      cwd,
      signal: new AbortController().signal,
      emit: async (event) => events.emit(event),
      now: () => new Date()
    };

    const result = await executor.executeTask(task, context);
    expect(result.status).toBe("failed");
    expect(result.summary).toContain("timed out");
  });

  it("runs the reviewer inside the isolated workspace before releasing it", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ateam-review-ws-"));
    tempDirs.push(cwd);

    let workerCwd = "";
    let reviewerCwd = "";
    let fileVisibleDuringReview = false;
    const statuses: string[] = [];

    const task: TaskSpec = {
      id: "t1",
      role: "coder",
      title: "Edit in isolated workspace",
      instruction: "Create artifact.txt",
      dependsOn: [],
      workspace: "isolated",
      acceptance: ["artifact.txt exists"],
      priority: "high"
    };

    const planner: Planner = {
      createPlan: async () => ({
        version: 1,
        intent: "test isolated review",
        tasks: [task]
      })
    };

    const inner: TaskExecutor = {
      async executeTask(current, context) {
        workerCwd = context.cwd;
        await writeFile(join(context.cwd, "artifact.txt"), "created by worker");
        return {
          taskId: current.id,
          status: "done",
          summary: "created artifact.txt",
          changedFiles: ["artifact.txt"],
          artifacts: [],
          tests: [],
          blockers: []
        };
      }
    };

    const reviewer: Reviewer = {
      async reviewTask(current, _result, context) {
        reviewerCwd = context.cwd;
        fileVisibleDuringReview = existsSync(join(context.cwd, "artifact.txt"));
        return {
          taskId: current.id,
          approved: fileVisibleDuringReview,
          summary: fileVisibleDuringReview ? "verified in workspace" : "missing file",
          issues: []
        };
      }
    };

    const workspace = new WorkspaceManager(cwd, {
      mode: "isolated",
      cleanup: true
    });
    const orchestrator = new Orchestrator({
      planner,
      executor: new WorkspaceTaskExecutor(inner, workspace),
      reviewer,
      events: {
        emit(event) {
          if (event.type === "run.status") statuses.push(event.status);
        }
      }
    });

    const result = await orchestrator.run("verify isolated review", cwd);
    expect(result.status).toBe("completed");
    expect(workerCwd).not.toBe(cwd);
    expect(reviewerCwd).toBe(workerCwd);
    expect(fileVisibleDuringReview).toBe(true);
    // Cleaned up only after review finished.
    expect(existsSync(workerCwd)).toBe(false);
    // Run status transitioned reviewing -> executing before integrating.
    const reviewIdx = statuses.indexOf("reviewing");
    expect(reviewIdx).toBeGreaterThan(-1);
    expect(statuses[reviewIdx + 1]).toBe("executing");
  });

});
