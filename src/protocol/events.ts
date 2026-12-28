import type { AgentRole, TaskResult, TaskSpec } from "./team.js";
import type { SharedBoardSnapshot } from "../orchestrator/shared-board.js";

export type RunStatus =
  | "idle"
  | "planning"
  | "awaiting_approval"
  | "executing"
  | "reviewing"
  | "integrating"
  | "completed"
  | "failed"
  | "cancelled";

export type TaskStatus =
  | "queued"
  | "assigned"
  | "running"
  | "waiting_input"
  | "blocked"
  | "reviewing"
  | "completed"
  | "failed"
  | "cancelled";

export type OrchestratorEvent =
  | { type: "run.started"; runId: string; goal: string }
  | { type: "run.status"; runId: string; status: RunStatus }
  | { type: "planner.output"; runId: string; text: string }
  | { type: "plan.created"; runId: string; tasks: TaskSpec[] }
  | { type: "task.status"; runId: string; taskId: string; status: TaskStatus }
  | { type: "task.started"; runId: string; taskId: string; role: AgentRole }
  | { type: "task.output"; runId: string; taskId: string; text: string }
  | {
      type: "worker.message";
      runId: string;
      messageId: string;
      fromTaskId: string;
      toTaskId: string;
      body: string;
    }
  | {
      type: "board.updated";
      runId: string;
      snapshot: SharedBoardSnapshot;
    }
  | {
      type: "team.recruited";
      runId: string;
      parentTaskId: string;
      taskId: string;
      role: AgentRole;
      title: string;
      depth: number;
    }
  | {
      type: "team.retired";
      runId: string;
      taskId: string;
      summary: string;
      withdrawnClaims: number;
    }
  | {
      type: "task.stalled";
      runId: string;
      taskId: string;
      idleMs: number;
      reason: string;
    }
  | { type: "task.finished"; runId: string; taskId: string; result: TaskResult }
  | {
      type: "tool.started";
      runId: string;
      taskId?: string;
      toolCallId: string;
      title?: string;
    }
  | {
      type: "tool.finished";
      runId: string;
      taskId?: string;
      toolCallId: string;
      status: "completed" | "failed" | "cancelled";
    }
  | { type: "review.started"; runId: string; taskId: string }
  | { type: "review.finished"; runId: string; taskId: string; approved: boolean; summary: string; issues?: string[] }
  | {
      type: "run.budget";
      runId: string;
      spentUSD: number;
      limitUSD?: number;
      inputTokens: number;
      outputTokens: number;
      warning?: boolean;
      exceeded?: boolean;
    }
  | { type: "run.finished"; runId: string; status: RunStatus; summary: string }
  | { type: "run.error"; runId: string; message: string };

export interface EventSink {
  emit(event: OrchestratorEvent): void | Promise<void>;
}

export class CompositeEventSink implements EventSink {
  readonly #sinks: EventSink[];

  constructor(sinks: EventSink[]) {
    this.#sinks = sinks;
  }

  async emit(event: OrchestratorEvent): Promise<void> {
    await Promise.all(this.#sinks.map((sink) => sink.emit(event)));
  }
}
