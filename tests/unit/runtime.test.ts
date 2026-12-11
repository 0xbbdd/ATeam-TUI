import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  EventSink,
  OrchestratorEvent
} from "../../src/protocol/events.js";
import type { TaskResult, TaskSpec } from "../../src/protocol/team.js";
import type { RunContext, TaskExecutor } from "../../src/orchestrator/contracts.js";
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

});
