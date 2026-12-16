import type { EventSink, OrchestratorEvent } from "../protocol/events.js";

export interface ConsoleLike {
  log(message?: unknown): void;
  error(message?: unknown): void;
}

export class ConsoleEventSink implements EventSink {
  readonly #console: ConsoleLike;
  readonly #json: boolean;

  constructor(consoleLike: ConsoleLike = console, json = false) {
    this.#console = consoleLike;
    this.#json = json;
  }

  emit(event: OrchestratorEvent): void {
    if (this.#json) {
      this.#console.log(JSON.stringify(event));
      return;
    }

    switch (event.type) {
      case "run.started":
        this.#console.log(`\n[run ${event.runId}] ${event.goal}`);
        break;
      case "run.status":
        this.#console.log(`[run ${event.runId}] ${event.status}`);
        break;
      case "planner.output":
        process.stdout.write(event.text);
        break;
      case "plan.created":
        this.#console.log("[planner] task graph:");
        for (const task of event.tasks) {
          const deps =
            task.dependsOn.length > 0 ? ` <- ${task.dependsOn.join(",")}` : "";
          this.#console.log(
            `  - ${task.id} [${task.role}/${task.workspace}] ${task.title}${deps}`
          );
        }
        break;
      case "task.status":
        this.#console.log(`[${event.taskId}] ${event.status}`);
        break;
      case "task.started":
        this.#console.log(`[${event.taskId}] ${event.role} started`);
        break;
      case "task.output":
        process.stdout.write(event.text);
        break;
      case "task.finished":
        this.#console.log(
          `\n[${event.taskId}] ${event.result.status}: ${event.result.summary}`
        );
        for (const artifact of event.result.artifacts) {
          if (artifact.startsWith("workspace:")) {
            this.#console.log(`[${event.taskId}] ${artifact}`);
          }
        }
        break;
      case "review.finished":
        this.#console.log(
          `[review ${event.taskId}] ${event.approved ? "approved" : "changes requested"}: ${event.summary}`
        );
        break;
      case "run.finished":
        if (event.summary.trim().length > 0) {
          this.#console.log(`\nplanner: ${event.summary.trim()}\n`);
        }
        break;
      case "run.error":
        this.#console.error(`[run ${event.runId}] error: ${event.message}`);
        break;
    }
  }
}

export class CallbackEventSink implements EventSink {
  readonly #callback: (event: OrchestratorEvent) => void | Promise<void>;

  constructor(callback: (event: OrchestratorEvent) => void | Promise<void>) {
    this.#callback = callback;
  }

  emit(event: OrchestratorEvent): void | Promise<void> {
    return this.#callback(event);
  }
}
