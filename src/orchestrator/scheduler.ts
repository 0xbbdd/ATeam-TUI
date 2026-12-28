import type { TaskResult, TaskSpec } from "../protocol/team.js";

export type SchedulerTaskStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "blocked"
  | "cancelled";

export type SchedulerStatus = "completed" | "failed" | "cancelled";

/**
 * Executes one task. The supplied signal belongs to the whole schedule and is
 * aborted when the scheduler is cancelled or when its external signal aborts.
 */
export type ScheduledTaskExecutor = (
  task: TaskSpec,
  signal: AbortSignal,
  onProgress?: (text: string) => void
) => Promise<TaskResult>;

export interface TaskSchedulerOptions {
  maxConcurrency?: number;
  signal?: AbortSignal;
  cancellationGraceMs?: number;
}

export interface TaskSchedulerRunOptions {
  signal?: AbortSignal;
  onTaskStart?: (task: TaskSpec) => void | Promise<void>;
  onTaskProgress?: (task: TaskSpec, text: string) => void | Promise<void>;
  onTaskFinish?: (task: TaskSpec, result: TaskResult) => void | Promise<void>;
}

export interface TaskSchedulerResult {
  status: SchedulerStatus;
  results: TaskResult[];
  taskStatuses: Record<string, SchedulerTaskStatus>;
}

export class TaskGraphValidationError extends Error {
  readonly code: "duplicate_task" | "missing_dependency" | "cycle";

  constructor(
    code: "duplicate_task" | "missing_dependency" | "cycle",
    message: string
  ) {
    super(message);
    this.name = "TaskGraphValidationError";
    this.code = code;
  }
}

/**
 * Validates a task DAG without executing it. IDs must be unique, every
 * dependency must exist, and the graph must be acyclic.
 */
export function validateTaskGraph(tasks: readonly TaskSpec[]): void {
  const byId = new Map<string, TaskSpec>();

  for (const task of tasks) {
    if (byId.has(task.id)) {
      throw new TaskGraphValidationError(
        "duplicate_task",
        `Duplicate task id: ${task.id}`
      );
    }
    byId.set(task.id, task);
  }

  for (const task of tasks) {
    for (const dependency of task.dependsOn) {
      if (!byId.has(dependency)) {
        throw new TaskGraphValidationError(
          "missing_dependency",
          `Task ${task.id} depends on unknown task ${dependency}`
        );
      }
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const stack: string[] = [];

  const visit = (taskId: string): void => {
    if (visiting.has(taskId)) {
      const cycleStart = stack.indexOf(taskId);
      const cycle = [...stack.slice(cycleStart), taskId].join(" -> ");
      throw new TaskGraphValidationError(
        "cycle",
        `Task dependency cycle detected: ${cycle}`
      );
    }
    if (visited.has(taskId)) return;

    visiting.add(taskId);
    stack.push(taskId);
    const task = byId.get(taskId);
    if (!task) {
      throw new TaskGraphValidationError(
        "missing_dependency",
        `Unknown task id while validating graph: ${taskId}`
      );
    }

    for (const dependency of task.dependsOn) {
      visit(dependency);
    }

    stack.pop();
    visiting.delete(taskId);
    visited.add(taskId);
  };

  for (const task of tasks) {
    visit(task.id);
  }
}

const DEFAULT_MAX_CONCURRENCY = 4;

/**
 * Deterministic task DAG scheduler.
 *
 * Ready tasks are launched in plan order up to maxConcurrency. A task only
 * starts after all dependencies returned a `done` result. Dependencies of a
 * failed, blocked, or cancelled task are marked blocked and are never executed.
 */
export class TaskScheduler {
  readonly #maxConcurrency: number;
  readonly #baseSignal: AbortSignal | undefined;
  readonly #cancellationGraceMs: number;
  readonly #activeControllers = new Set<AbortController>();

  constructor(options: TaskSchedulerOptions = {}) {
    const maxConcurrency = options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new RangeError("maxConcurrency must be a positive integer");
    }
    this.#maxConcurrency = maxConcurrency;
    this.#baseSignal = options.signal;
    this.#cancellationGraceMs = options.cancellationGraceMs ?? 2_000;
    if (!Number.isFinite(this.#cancellationGraceMs) || this.#cancellationGraceMs < 0) {
      throw new RangeError("cancellationGraceMs must be a non-negative number");
    }
  }

  /**
   * Cancels every schedule currently managed by this scheduler instance.
   */
  cancel(reason: unknown = new Error("Task schedule cancelled")): void {
    for (const controller of this.#activeControllers) {
      controller.abort(reason);
    }
  }

  async schedule(
    tasks: readonly TaskSpec[],
    execute: ScheduledTaskExecutor,
    options: TaskSchedulerRunOptions = {}
  ): Promise<TaskSchedulerResult> {
    validateTaskGraph(tasks);

    const controller = new AbortController();
    const unlinkSignals: Array<() => void> = [];

    const linkSignal = (signal: AbortSignal | undefined): void => {
      if (!signal) return;
      if (signal.aborted) {
        controller.abort(signal.reason);
        return;
      }
      const onAbort = (): void => controller.abort(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      unlinkSignals.push(() => signal.removeEventListener("abort", onAbort));
    };

    linkSignal(options.signal);
    linkSignal(this.#baseSignal);
    this.#activeControllers.add(controller);

    const signal = controller.signal;
    const states = new Map<string, SchedulerTaskStatus>(
      tasks.map((task) => [task.id, "queued"])
    );
    const results = new Map<string, TaskResult>();
    const running = new Map<string, Promise<void>>();

    const cancelledResult = (task: TaskSpec, reason?: unknown): TaskResult => ({
      taskId: task.id,
      status: "cancelled",
      summary: abortMessage(reason),
      changedFiles: [],
      artifacts: [],
      tests: [],
      blockers: []
    });

    const recordResult = async (
      task: TaskSpec,
      result: TaskResult
    ): Promise<void> => {
      results.set(task.id, result);
      states.set(task.id, stateFromResult(result.status));
      await options.onTaskFinish?.(task, result);
    };

    const runTask = (task: TaskSpec): Promise<void> => {
      states.set(task.id, "running");
      const execution = (async () => {
        try {
          if (signal.aborted) {
            await recordResult(task, cancelledResult(task, signal.reason));
            return;
          }

          await options.onTaskStart?.(task);

          if (signal.aborted) {
            await recordResult(task, cancelledResult(task, signal.reason));
            return;
          }

          let result: TaskResult;
          try {
            result = await raceTaskWithAbort(
              task,
              execute(task, signal, (text) => {
                // Progress is intentionally fire-and-forget; execution ordering
                // must not depend on an event sink.
                void Promise.resolve(options.onTaskProgress?.(task, text)).catch(
                  () => undefined
                );
              }),
              signal,
              () => cancelledResult(task, signal.reason),
              this.#cancellationGraceMs
            );
          } catch (error) {
            result = failedResult(task, error);
          }

          await recordResult(task, result);
        } finally {
          running.delete(task.id);
        }
      })();

      running.set(task.id, execution);
      return execution;
    };

    try {
      while (true) {
        if (signal.aborted) {
          // Cancellation wins over dependency-failure propagation: work that
          // never started was cancelled by the caller, not blocked by a task.
          for (const task of tasks) {
            if (states.get(task.id) !== "queued") continue;
            await recordResult(task, cancelledResult(task, signal.reason));
          }
        } else {
          // Failure propagation is transitive. Process blocked tasks repeatedly
          // because one blocked task can make another dependent task blocked.
          let changed = true;
          while (changed) {
            changed = false;
            for (const task of tasks) {
              if (states.get(task.id) !== "queued") continue;
              const blockers = task.dependsOn.filter((dependency) => {
                const state = states.get(dependency);
                return (
                  state === "failed" ||
                  state === "blocked" ||
                  state === "cancelled"
                );
              });
              if (blockers.length === 0) continue;

              await recordResult(task, {
                taskId: task.id,
                status: "blocked",
                summary: `Blocked by unsuccessful dependencies: ${blockers.join(", ")}`,
                changedFiles: [],
                artifacts: [],
                tests: [],
                blockers: blockers.map(
                  (dependency) => `Dependency ${dependency} did not complete successfully`
                )
              });
              changed = true;
            }
          }

          for (const task of tasks) {
            if (running.size >= this.#maxConcurrency) break;
            if (states.get(task.id) !== "queued") continue;
            if (!dependenciesCompleted(task, states)) continue;
            void runTask(task);
          }
        }

        if (running.size === 0) break;
        await Promise.race(running.values());
      }

      const taskStatuses: Record<string, SchedulerTaskStatus> = {};
      for (const task of tasks) {
        taskStatuses[task.id] = states.get(task.id) ?? "queued";
      }

      const status: SchedulerStatus = signal.aborted
        ? "cancelled"
        : Object.values(taskStatuses).some(
              (taskStatus) =>
                taskStatus === "failed" ||
                taskStatus === "blocked" ||
                taskStatus === "cancelled"
            )
          ? "failed"
          : "completed";

      return {
        status,
        results: tasks.flatMap((task) => {
          const result = results.get(task.id);
          return result ? [result] : [];
        }),
        taskStatuses
      };
    } finally {
      if (running.size > 0) {
        controller.abort(new Error("Task scheduler exited with running tasks"));
        for (const pending of running.values()) {
          void pending.catch(() => undefined);
        }
      }
      this.#activeControllers.delete(controller);
      for (const unlink of unlinkSignals) unlink();
    }
  }

  /**
   * Alias for callers that prefer `run` terminology.
   */
  run(
    tasks: readonly TaskSpec[],
    execute: ScheduledTaskExecutor,
    options: TaskSchedulerRunOptions = {}
  ): Promise<TaskSchedulerResult> {
    return this.schedule(tasks, execute, options);
  }
}

function dependenciesCompleted(
  task: TaskSpec,
  states: ReadonlyMap<string, SchedulerTaskStatus>
): boolean {
  return task.dependsOn.every((dependency) => states.get(dependency) === "completed");
}

function stateFromResult(status: TaskResult["status"]): SchedulerTaskStatus {
  switch (status) {
    case "done":
      return "completed";
    case "failed":
      return "failed";
    case "blocked":
      return "blocked";
    case "cancelled":
      return "cancelled";
  }
}

function failedResult(task: TaskSpec, error: unknown): TaskResult {
  const message = errorMessage(error);
  return {
    taskId: task.id,
    status: "failed",
    summary: `Task execution failed: ${message}`,
    changedFiles: [],
    artifacts: [],
    tests: [],
    blockers: [message]
  };
}

function raceTaskWithAbort(
  taskSpec: TaskSpec,
  task: Promise<TaskResult>,
  signal: AbortSignal,
  cancelled: () => TaskResult,
  cancellationGraceMs: number
): Promise<TaskResult> {
  if (signal.aborted) {
    // Observe late rejection so a cancelled executor cannot create an
    // unhandled rejection after the scheduler has moved on.
    void task.catch(() => undefined);
    return Promise.resolve(cancelled());
  }

  return new Promise<TaskResult>((resolve) => {
    let settled = false;
    let graceTimer: NodeJS.Timeout | undefined;
    const finish = (result: TaskResult): void => {
      if (settled) return;
      settled = true;
      if (graceTimer) clearTimeout(graceTimer);
      signal.removeEventListener("abort", onAbort);
      resolve(signal.aborted ? cancelled() : result);
    };
    const onAbort = (): void => {
      graceTimer = setTimeout(() => finish(cancelled()), cancellationGraceMs);
      graceTimer.unref?.();
    };

    signal.addEventListener("abort", onAbort, { once: true });
    task.then(
      (result) => finish(result),
      (error: unknown) => finish(failedResult(taskSpec, error))
    );
  });
}

function abortMessage(reason: unknown): string {
  if (reason instanceof Error && reason.message.length > 0) {
    return reason.message;
  }
  return "Task schedule cancelled";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
