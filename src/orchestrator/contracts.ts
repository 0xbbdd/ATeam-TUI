import type { EventSink, OrchestratorEvent } from "../protocol/events.js";
import type {
  AgentRole,
  ReviewResult,
  TaskResult,
  TaskSpec,
  TeamPlan
} from "../protocol/team.js";
import type { MemoryManager } from "../memory/manager.js";
import type { WorkerMessageBus } from "./message-bus.js";
import type { TeamP2pMcpEndpoint } from "./p2p-mcp.js";
import type { ContextSummarizerInput } from "../session/compaction.js";
import type { SessionManager } from "../session/manager.js";
import type { StoredMemory, StoredSessionMessage } from "../storage/store.js";
import type { RecordUsageInput, RunBudgetTracker } from "./budget.js";
import type { RoleRegistry } from "./roles.js";
import type { SharedBoard } from "./shared-board.js";

export interface RunContext {
  runId: string;
  sessionId?: string;
  goal: string;
  cwd: string;
  signal: AbortSignal;
  emit(event: OrchestratorEvent): Promise<void>;
  now(): Date;
  conversationSummary?: string;
  ledgerSummary?: string;
  recentMessages?: readonly StoredSessionMessage[];
  dependencyResults?: Readonly<Record<string, TaskResult>>;
  memories?: readonly StoredMemory[];
  recallMemories?: (
    query: string,
    role?: AgentRole
  ) => Promise<readonly StoredMemory[]>;
  recordUsage?: (input: RecordUsageInput) => void;
  budget?: RunBudgetTracker;
  messageBus?: WorkerMessageBus;
  sharedBoard?: SharedBoard;
  p2pMcp?: TeamP2pMcpEndpoint;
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
  summarizeContext?(input: ContextSummarizerInput): Promise<string>;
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
  createRun(
    runId: string,
    goal: string,
    cwd: string,
    sessionId?: string
  ): Promise<void>;
  updateRun(runId: string, status: string, summary?: string): Promise<void>;
  savePlan(runId: string, plan: TeamPlan): Promise<void>;
  saveTask?(runId: string, task: TaskSpec): Promise<void>;
  updateTask(runId: string, taskId: string, status: string): Promise<void>;
  saveResult(runId: string, result: TaskResult): Promise<void>;
  saveReview(runId: string, review: ReviewResult): Promise<void>;
}

export type ReviewPolicy = "always" | "on_demand" | "never";

export interface OrchestratorOptions {
  planner: Planner;
  executor: TaskExecutor;
  reviewer?: Reviewer;
  events: EventSink;
  store?: RunStore;
  sessions?: SessionManager;
  memories?: MemoryManager;
  maxConcurrency?: number;
  maxRetries?: number;
  maxNestedDepth?: number;
  maxRecruitedTasks?: number;
  stallTimeoutMs?: number;
  runBudgetUSD?: number;
  reviewPolicy?: ReviewPolicy;
  fastPath?: boolean;
  selfManage?: boolean;
  messageBus?: WorkerMessageBus;
  sharedBoard?: SharedBoard;
  roles?: RoleRegistry;
  enableP2pMcp?: boolean;
  now?: () => Date;
}

export interface RunResult {
  runId: string;
  sessionId?: string;
  status: "completed" | "failed" | "cancelled";
  summary: string;
  plan: TeamPlan;
  results: TaskResult[];
}
