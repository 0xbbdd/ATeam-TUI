import { describe, expect, it } from "vitest";
import {
  TaskGraphValidationError,
  TaskScheduler,
  validateTaskGraph
} from "../../src/orchestrator/scheduler.js";
import type { TaskResult, TaskSpec } from "../../src/protocol/team.js";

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

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("TaskScheduler", () => {
  it("runs independent tasks in parallel up to the concurrency limit", async () => {
    const scheduler = new TaskScheduler({ maxConcurrency: 2 });
    const tasks = [task("a"), task("b"), task("c")];
    const gates = new Map(tasks.map((item) => [item.id, deferred<void>()]));
    const started: string[] = [];
    let active = 0;
    let maxActive = 0;

    const running = scheduler.schedule(tasks, async (current) => {
      started.push(current.id);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await gates.get(current.id)?.promise;
      active -= 1;
      return done(current.id);
    });

    await waitFor(() => started.length === 2);
    expect(started).toEqual(["a", "b"]);
    expect(maxActive).toBe(2);

    gates.get("a")?.resolve();
    await waitFor(() => started.includes("c"));
    expect(maxActive).toBe(2);

    gates.get("b")?.resolve();
    gates.get("c")?.resolve();

    const result = await running;
    expect(result.status).toBe("completed");
    expect(result.taskStatuses).toEqual({
      a: "completed",
      b: "completed",
      c: "completed"
    });
  });

  it("respects DAG dependencies and plan order", async () => {
    const scheduler = new TaskScheduler({ maxConcurrency: 3 });
    const gateA = deferred<void>();
    const started: string[] = [];

    const running = scheduler.schedule(
      [task("a"), task("b", ["a"]), task("c", ["a", "b"])],
      async (current) => {
        started.push(current.id);
        if (current.id === "a") await gateA.promise;
        return done(current.id);
      }
    );

    await waitFor(() => started.length === 1);
    expect(started).toEqual(["a"]);

    gateA.resolve();
    const result = await running;
    expect(started).toEqual(["a", "b", "c"]);
    expect(result.status).toBe("completed");
  });

  it("propagates failures transitively without executing blocked dependents", async () => {
    const scheduler = new TaskScheduler({ maxConcurrency: 2 });
    const started: string[] = [];
    const tasks = [task("a"), task("b", ["a"]), task("c", ["b"]), task("d")];

    const result = await scheduler.schedule(tasks, async (current) => {
      started.push(current.id);
      if (current.id === "a") {
        return {
          ...done("a"),
          status: "failed",
          summary: "a failed",
          blockers: ["boom"]
        };
      }
      return done(current.id);
    });

    expect(started.sort()).toEqual(["a", "d"]);
    expect(result.status).toBe("failed");
    expect(result.taskStatuses).toEqual({
      a: "failed",
      b: "blocked",
      c: "blocked",
      d: "completed"
    });
    expect(result.results.find((item) => item.taskId === "b")?.status).toBe(
      "blocked"
    );
  });

  it("cancels running and queued tasks when the scheduler is cancelled", async () => {
    const scheduler = new TaskScheduler({ maxConcurrency: 1, cancellationGraceMs: 20 });
    const started = deferred<void>();
    let receivedSignal: AbortSignal | undefined;

    const running = scheduler.schedule(
      [task("a"), task("b", ["a"])],
      async (current, signal) => {
        receivedSignal = signal;
        started.resolve();
        return new Promise<TaskResult>(() => undefined);
      }
    );

    await started.promise;
    scheduler.cancel(new Error("user cancelled"));
    const result = await running;

    expect(receivedSignal?.aborted).toBe(true);
    expect(result.status).toBe("cancelled");
    expect(result.taskStatuses).toEqual({
      a: "cancelled",
      b: "cancelled"
    });
  });

  it("rejects missing dependencies and cycles before execution", async () => {
    expect(() => validateTaskGraph([task("a", ["missing"])])).toThrow(
      TaskGraphValidationError
    );
    expect(() => validateTaskGraph([task("a", ["b"]), task("b", ["a"])])).toThrow(
      /cycle/i
    );

    const scheduler = new TaskScheduler();
    await expect(
      scheduler.schedule([task("a", ["b"])], async (current) => done(current.id))
    ).rejects.toMatchObject({ code: "missing_dependency" });
  });
  it("waits for an aborted executor to finish cleanup", async () => {
    const scheduler = new TaskScheduler({
      maxConcurrency: 1,
      cancellationGraceMs: 500
    });
    const started = deferred<void>();
    let executorActive = false;

    const running = scheduler.schedule([task("a")], async (_current, signal) => {
      executorActive = true;
      started.resolve();
      await new Promise<void>((resolvePromise) => {
        signal.addEventListener(
          "abort",
          () => {
            setTimeout(() => {
              executorActive = false;
              resolvePromise();
            }, 30);
          },
          { once: true }
        );
      });
      return done("a");
    });

    await started.promise;
    scheduler.cancel(new Error("cancel"));
    const result = await running;
    expect(result.status).toBe("cancelled");
    expect(executorActive).toBe(false);
  });

});
