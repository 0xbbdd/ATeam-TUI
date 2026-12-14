import type { EventSink, OrchestratorEvent } from "../protocol/events.js";
import type {
  ReviewResult,
  TaskResult,
  TaskSpec,
  TeamPlan
} from "../protocol/team.js";

export interface RunContext {
  runId: string;
  goal: string;
  cwd: string;
  signal: AbortSignal;
  emit(event: OrchestratorEvent): Promise<void>;
  now(): Date;
}

export interface Planner {
  createPlan(goal: string, context: RunContext): Promise<TeamPlan>;
  revisePlan?(
    goal: string,
    plan: TeamPlan,
    results: TaskResult[],
    context: RunContext
  ): Promise<TeamPlan>;
  finalize?(
    goal: string,
    plan: TeamPlan,
    results: TaskResult[],
    context: RunContext
  ): Promise<string>;
}

export type TaskPostExecuteHook = (
  result: TaskResult,
  scopedContext: RunContext
) => Promise<TaskResult>;

export interface TaskExecutor {
  executeTask(
    task: TaskSpec,
    context: RunContext,
    onProgress?: (text: string) => void,
    afterExecute?: TaskPostExecuteHook
  ): Promise<TaskResult>;
}

export interface Reviewer {
  reviewTask(
    task: TaskSpec,
    result: TaskResult,
    context: RunContext
  ): Promise<ReviewResult>;
}

export interface RunStore {
  createRun(runId: string, goal: string, cwd: string): Promise<void>;
  updateRun(runId: string, status: string, summary?: string): Promise<void>;
  savePlan(runId: string, plan: TeamPlan): Promise<void>;
  updateTask(runId: string, taskId: string, status: string): Promise<void>;
  saveResult(runId: string, result: TaskResult): Promise<void>;
  saveReview(runId: string, review: ReviewResult): Promise<void>;
}

export interface OrchestratorOptions {
  planner: Planner;
  executor: TaskExecutor;
  reviewer?: Reviewer;
  events: EventSink;
  store?: RunStore;
  maxConcurrency?: number;
  maxRetries?: number;
  now?: () => Date;
}

export interface RunResult {
  runId: string;
  status: "completed" | "failed" | "cancelled";
  summary: string;
  plan: TeamPlan;
  results: TaskResult[];
}
