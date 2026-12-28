import { randomUUID } from "node:crypto";
import type { EventSink, OrchestratorEvent, RunStatus, TaskStatus } from "../protocol/events.js";
import type {
  ReviewResult,
  TaskResult,
  TaskSpec,
  TeamPlan
} from "../protocol/team.js";
import { isDirectReplyPlan, teamPlanSchema } from "../protocol/team.js";
import type { MemoryManager } from "../memory/manager.js";
import type { SessionManager } from "../session/manager.js";
import type {
  OrchestratorOptions,
  Planner,
  ReviewPolicy,
  Reviewer,
  RunContext,
  RunResult,
  RunStore,
  TaskExecutor
} from "./contracts.js";
import {
  TaskScheduler,
  TaskGraphValidationError,
  validateTaskGraph
} from "./scheduler.js";
import type { TaskSchedulerResult } from "./scheduler.js";
import { RunBudgetTracker, type RecordUsageInput } from "./budget.js";
import {
  WorkerMessageBus,
  parseWorkerPeerDirectives
} from "./message-bus.js";
import {
  TeamP2pMcpServer,
  type AwaitRecruitResponse,
  type RecruitRequest,
  type RecruitResponse,
  type RetireResponse,
  type TeamRecruiter
} from "./p2p-mcp.js";
import type { RoleRegistry } from "./roles.js";
import { SharedBoard } from "./shared-board.js";

export interface OrchestratorRunOptions {
  runId?: string;
  sessionId?: string;
  signal?: AbortSignal;
  /** Skip Planner cold-start and execute a single bounded coder worker directly. */
  directWorker?: boolean;
  /** Override fast-path single-task finalization for this run. */
  fastPath?: boolean;
  /** Enable SMAT-inspired self-managing mode (SharedBoard + bounded team_recruit/team_retire). */
  selfManage?: boolean;
  /** Override review policy for this run. */
  reviewPolicy?: ReviewPolicy;
  /** Enable or disable the local TeamP2pMcpServer for this run. Defaults to auto (enabled when plan.tasks.length > 1 or selfManage is true). */
  enableP2pMcp?: boolean;
}

/**
 * Structural equivalent of the ACP server's AcpRunInput. Keeping this local
 * avoids making the orchestration core depend on the ACP transport layer.
 */
export interface RunGoalInput {
  runId: string;
  sessionId?: string;
  goal: string;
  cwd: string;
  signal: AbortSignal;
  emit(event: OrchestratorEvent): void | Promise<void>;
}

export interface RunGoalOutput {
  status: "completed" | "failed" | "cancelled";
  summary: string;
}

const DEFAULT_MAX_CONCURRENCY = 4;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_STALL_TIMEOUT_MS = 90_000;

/**
 * Deterministic Planner -> Worker(s) -> Reviewer orchestration core.
 *
 * The planner only produces a plan. The scheduler owns DAG execution, and the
 * executor is only invoked for a task after all of its dependencies succeeded.
 */
export class Orchestrator {
  readonly #planner: Planner;
  readonly #executor: TaskExecutor;
  readonly #reviewer: Reviewer | undefined;
  readonly #events: EventSink;
  readonly #store: RunStore | undefined;
  readonly #sessions: SessionManager | undefined;
  readonly #memories: MemoryManager | undefined;
  readonly #maxConcurrency: number;
  readonly #maxRetries: number;
  readonly #maxNestedDepth: number;
  readonly #maxRecruitedTasks: number | undefined;
  readonly #stallTimeoutMs: number;
  readonly #runBudgetUSD: number | undefined;
  readonly #reviewPolicy: ReviewPolicy;
  readonly #fastPath: boolean;
  readonly #selfManage: boolean;
  readonly #now: () => Date;
  readonly #providedMessageBus: WorkerMessageBus | undefined;
  readonly #providedSharedBoard: SharedBoard | undefined;
  readonly #roles: RoleRegistry | undefined;
  readonly #enableP2pMcp: boolean | undefined;

  constructor(options: OrchestratorOptions) {
    const maxConcurrency = options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
    const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new RangeError("maxConcurrency must be a positive integer");
    }
    if (!Number.isInteger(maxRetries) || maxRetries < 0) {
      throw new RangeError("maxRetries must be a non-negative integer");
    }

    this.#planner = options.planner;
    this.#executor = options.executor;
    this.#reviewer = options.reviewer;
    this.#events = options.events;
    this.#store = options.store;
    this.#sessions = options.sessions;
    this.#memories = options.memories;
    this.#maxConcurrency = maxConcurrency;
    this.#maxRetries = maxRetries;
    this.#maxNestedDepth = Math.max(0, options.maxNestedDepth ?? 2);
    this.#maxRecruitedTasks = options.maxRecruitedTasks;
    this.#stallTimeoutMs = Math.max(0, options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS);
    this.#runBudgetUSD = options.runBudgetUSD;
    this.#reviewPolicy = options.reviewPolicy ?? "always";
    this.#fastPath = options.fastPath ?? false;
    this.#selfManage = options.selfManage ?? false;
    this.#now = options.now ?? (() => new Date());
    this.#providedMessageBus = options.messageBus;
    this.#providedSharedBoard = options.sharedBoard;
    this.#roles = options.roles;
    this.#enableP2pMcp = options.enableP2pMcp;
  }

  /**
   * Run a complete orchestration. `cwd` is the execution workspace passed to
   * Planner, Worker and Reviewer through RunContext.
   */
  async run(
    goal: string,
    cwd: string,
    options: OrchestratorRunOptions = {}
  ): Promise<RunResult> {
    const signal = options.signal ?? new AbortController().signal;
    const runId = options.runId ?? randomUUID();
    return this.#run(goal, cwd, runId, signal, this.#events, options.sessionId, {
      ...(options.directWorker !== undefined ? { directWorker: options.directWorker } : {}),
      ...(options.fastPath !== undefined ? { fastPath: options.fastPath } : {}),
      ...(options.selfManage !== undefined ? { selfManage: options.selfManage } : {}),
      ...(options.reviewPolicy !== undefined ? { reviewPolicy: options.reviewPolicy } : {}),
      ...(options.enableP2pMcp !== undefined ? { enableP2pMcp: options.enableP2pMcp } : {})
    });
  }

  /**
   * AcpRunService-compatible facade. This allows ATeamAcpAgent to consume the
   * orchestrator directly while still emitting events through the ACP sink.
   */
  async runGoal(input: RunGoalInput): Promise<RunGoalOutput> {
    const combinedSink: EventSink = {
      emit: async (event) => {
        await Promise.all([
          Promise.resolve(this.#events.emit(event)),
          Promise.resolve(input.emit(event))
        ]);
      }
    };

    const result = await this.#run(
      input.goal,
      input.cwd,
      input.runId,
      input.signal,
      combinedSink,
      input.sessionId
    );
    return { status: result.status, summary: result.summary };
  }

  async #run(
    goal: string,
    cwd: string,
    runId: string,
    signal: AbortSignal,
    events: EventSink,
    requestedSessionId?: string,
    runOverrides?: {
      directWorker?: boolean;
      fastPath?: boolean;
      selfManage?: boolean;
      reviewPolicy?: ReviewPolicy;
      enableP2pMcp?: boolean;
    }
  ): Promise<RunResult> {
    const effectiveFastPath = runOverrides?.fastPath ?? this.#fastPath;
    const effectiveDirectWorker = runOverrides?.directWorker ?? false;
    const effectiveSelfManage = runOverrides?.selfManage ?? this.#selfManage;
    const effectiveReviewPolicy = runOverrides?.reviewPolicy ?? this.#reviewPolicy;
    const effectiveEnableP2pMcp = runOverrides?.enableP2pMcp ?? this.#enableP2pMcp;
    let activeSessionId = requestedSessionId;
    let conversationSummary: string | undefined;
    let recentMessages: RunContext["recentMessages"];

    const runController = new AbortController();
    const onExternalAbort = (): void => runController.abort(signal.reason);
    if (signal.aborted) runController.abort(signal.reason);
    else signal.addEventListener("abort", onExternalAbort, { once: true });
    const runSignal = runController.signal;
    const budget =
      this.#runBudgetUSD === undefined
        ? undefined
        : new RunBudgetTracker({ limitUSD: this.#runBudgetUSD });
    let budgetExceeded = false;
    let budgetEventChain: Promise<void> = Promise.resolve();
    const budgetSummary = (): string => {
      const snapshot = budget?.getSnapshot();
      if (!snapshot || snapshot.limitUSD === undefined) {
        return "Run budget exceeded.";
      }
      return `Run budget exceeded: spent $${snapshot.spentUSD.toFixed(2)} of $${snapshot.limitUSD.toFixed(2)} limit.`;
    };

    if (this.#sessions && requestedSessionId) {
      const session = this.#sessions.ensureSession(requestedSessionId, cwd, goal);
      activeSessionId = session.id;
      const summarizer = this.#planner.summarizeContext
        ? this.#planner.summarizeContext.bind(this.#planner)
        : undefined;
      const snapshot = await this.#sessions.prepareContext(session.id, {
        signal: runSignal,
        ...(summarizer ? { summarizer } : {})
      });
      if (snapshot?.summary) conversationSummary = snapshot.summary;
      if (snapshot && snapshot.recentMessages.length > 0) {
        recentMessages = snapshot.recentMessages;
      }
    }

    const recalledMemories = this.#memories
      ? await this.#memories
          .recall({
            query: goal,
            cwd,
            sessionId: activeSessionId,
            role: "planner"
          })
          .catch(() => [])
      : undefined;

    let ledgerSummary: string | undefined;
    if (this.#sessions && activeSessionId) {
      const formattedLedger = this.#sessions.formatLedger(activeSessionId);
      if (formattedLedger.length > 0) ledgerSummary = formattedLedger;
      const compactionSchedule = this.#sessions.scheduleDualWatermarkCompaction(
        activeSessionId,
        {
          signal: runSignal,
          ...(this.#planner.summarizeContext
            ? { summarizer: (input) => this.#planner.summarizeContext!(input) }
            : {})
        }
      );
      if (compactionSchedule.mode === "blocking" && compactionSchedule.promise) {
        await compactionSchedule.promise.catch(() => undefined);
        const refreshed = await this.#sessions.prepareContext(activeSessionId, {
          signal: runSignal
        });
        if (refreshed?.summary) conversationSummary = refreshed.summary;
        if (refreshed && refreshed.recentMessages.length > 0) {
          recentMessages = refreshed.recentMessages;
        }
      }
    }

    const messageBus =
      this.#providedMessageBus ??
      new WorkerMessageBus({
        onMessage: (message) => {
          try {
            const store = this.#store as
              | (RunStore & { saveWorkerMessage?: (value: typeof message) => unknown })
              | undefined;
            store?.saveWorkerMessage?.(message);
          } catch {
            // Message persistence must not break live worker coordination.
          }
          void Promise.resolve(
            events.emit({
              type: "worker.message",
              runId,
              messageId: message.id,
              fromTaskId: message.fromTaskId,
              toTaskId: message.toTaskId,
              body: message.body
            })
          ).catch(() => undefined);
        }
      });

    const sharedBoard =
      this.#providedSharedBoard ?? new SharedBoard({ now: () => this.#now() });
    const unsubscribeBoard = sharedBoard.subscribe((snapshot) => {
      void Promise.resolve(
        events.emit({
          type: "board.updated",
          runId,
          snapshot
        })
      ).catch(() => undefined);
    });

    let runStatus: RunResult["status"] = "failed";
    let summary = "";
    let failureReported = false;
    let context!: RunContext;
    context = {
      runId,
      ...(activeSessionId === undefined ? {} : { sessionId: activeSessionId }),
      goal,
      cwd,
      signal: runSignal,
      emit: async (event) => {
        if (this.#sessions && activeSessionId) {
          try {
            this.#sessions.recordEvent(activeSessionId, event);
          } catch {
            // Session recording must not disrupt live orchestration events.
          }
        }
        await events.emit(event);
      },
      now: () => this.#now(),
      ...(budget ? { budget } : {}),
      ...(budget
        ? {
            recordUsage: (input: RecordUsageInput) => {
              const result = budget.recordUsage(input);
              const snapshot = result.snapshot;
              const budgetEvent: OrchestratorEvent = {
                type: "run.budget",
                runId,
                spentUSD: snapshot.spentUSD,
                ...(snapshot.limitUSD === undefined
                  ? {}
                  : { limitUSD: snapshot.limitUSD }),
                inputTokens: snapshot.inputTokens,
                outputTokens: snapshot.outputTokens,
                ...(result.justCrossedWarning ? { warning: true } : {}),
                ...(result.justExceeded ? { exceeded: true } : {})
              };
              const exceeded = result.justExceeded;
              const message = exceeded ? budgetSummary() : undefined;
              budgetEventChain = budgetEventChain.then(async () => {
                await context.emit(budgetEvent);
                if (message !== undefined) {
                  await context.emit({ type: "run.error", runId, message });
                }
              });
              budgetEventChain.catch(() => undefined);
              if (message !== undefined) {
                budgetExceeded = true;
                failureReported = true;
                runController.abort(new Error(message));
              }
            }
          }
        : {}),
      messageBus,
      sharedBoard,
      ...(conversationSummary === undefined ? {} : { conversationSummary }),
      ...(ledgerSummary === undefined ? {} : { ledgerSummary }),
      ...(recentMessages === undefined ? {} : { recentMessages }),
      ...(recalledMemories === undefined ? {} : { memories: recalledMemories }),
      ...(this.#memories
        ? {
            recallMemories: (query, role) =>
              this.#memories!.recall({
                query,
                cwd,
                sessionId: activeSessionId,
                role
              })
          }
        : {})
    };

    let plan: TeamPlan = { version: 1, intent: goal, tasks: [] };
    let results: TaskResult[] = [];
    const collectedReviews: ReviewResult[] = [];
    let p2pMcpServer: TeamP2pMcpServer | undefined;

    // Bounded dynamic recruitment state for Self-Managing Team Mode (P1).
    const maxRecruitedLimit =
      this.#maxRecruitedTasks ?? Math.max(this.#maxConcurrency * 4, 16);
    const taskDepths = new Map<string, number>();
    const retiredTasks = new Set<string>();
    let recruitedSeq = 0;
    let activeRecruitedCount = 0;
    const recruitSlotQueue: Array<() => void> = [];
    const acquireRecruitSlot = (): Promise<void> => {
      if (activeRecruitedCount < this.#maxConcurrency) {
        activeRecruitedCount += 1;
        return Promise.resolve();
      }
      return new Promise<void>((resolveSlot) => {
        recruitSlotQueue.push(() => {
          activeRecruitedCount += 1;
          resolveSlot();
        });
      });
    };
    const releaseRecruitSlot = (): void => {
      activeRecruitedCount = Math.max(0, activeRecruitedCount - 1);
      const next = recruitSlotQueue.shift();
      if (next) next();
    };
    interface RecruitedTaskEntry {
      spec: TaskSpec;
      status: AwaitRecruitResponse["status"];
      result?: TaskResult;
      promise: Promise<TaskResult>;
    }
    const recruitedEntries = new Map<string, RecruitedTaskEntry>();
    const sharedReviewCounter = { active: 0 };
    const recruitSeenDirectives = new Map<string, Set<string>>();
    const drainedRecruitedIds = new Set<string>();

    const recruiter: TeamRecruiter | undefined = effectiveSelfManage
      ? {
          listRoles: () => {
            if (!this.#roles) {
              return [
                {
                  id: "worker",
                  scope: "builtin",
                  defaultWorkspace: "isolated",
                  whenToUse: "General bounded task execution"
                },
                {
                  id: "coder",
                  scope: "builtin",
                  defaultWorkspace: "isolated",
                  whenToUse: "Code implementation and testing"
                },
                {
                  id: "researcher",
                  scope: "builtin",
                  defaultWorkspace: "readonly",
                  whenToUse: "Read-only investigation"
                }
              ];
            }
            return this.#roles
              .list()
              .filter((r) => r.id !== "planner")
              .map((r) => ({
                id: r.id,
                scope: r.scope,
                defaultWorkspace: r.defaultWorkspace,
                whenToUse: r.whenToUse
              }));
          },
          recruit: async (req: RecruitRequest): Promise<RecruitResponse> => {
            if (runSignal.aborted) {
              return { ok: false, status: "rejected", reason: "Run has been cancelled." };
            }
            if (budgetExceeded) {
              return { ok: false, status: "rejected", reason: budgetSummary() };
            }
            const callerDepth = taskDepths.get(req.callerTaskId) ?? 0;
            const nextDepth = callerDepth + 1;
            if (nextDepth > this.#maxNestedDepth) {
              return {
                ok: false,
                status: "rejected",
                reason: `Recruitment depth limit reached (${nextDepth} > maxNestedDepth=${this.#maxNestedDepth}).`
              };
            }
            if (recruitedEntries.size >= maxRecruitedLimit) {
              return {
                ok: false,
                status: "rejected",
                reason: `Recruited teammate limit reached (${maxRecruitedLimit}).`
              };
            }
            if (req.role === "planner") {
              return {
                ok: false,
                status: "rejected",
                reason: 'Cannot recruit the built-in "planner" role.'
              };
            }
            if (req.customRole && this.#roles) {
              try {
                this.#roles.registerEphemeral(req.customRole);
              } catch (error) {
                return {
                  ok: false,
                  status: "rejected",
                  reason: `Invalid customRole: ${errorMessage(error)}`
                };
              }
            }

            const roleTemplate = this.#roles?.resolve(req.role);
            const taskId = `r${++recruitedSeq}`;
            taskDepths.set(taskId, nextDepth);

            const spec: TaskSpec = {
              id: taskId,
              role: req.role,
              title: req.title,
              instruction: req.instruction,
              dependsOn: [],
              workspace: req.workspace ?? roleTemplate?.defaultWorkspace ?? "isolated",
              acceptance:
                req.acceptance && req.acceptance.length > 0
                  ? [...req.acceptance]
                  : [`Complete recruited task: ${req.title}`],
              priority: "medium"
            };
            plan.tasks.push(spec);
            await this.#store?.saveTask?.(runId, spec);
            messageBus.registerPeer({
              taskId: spec.id,
              role: spec.role,
              title: spec.title,
              status: "queued"
            });
            void Promise.resolve(
              context.emit({
                type: "team.recruited",
                runId,
                parentTaskId: req.callerTaskId,
                taskId: spec.id,
                role: spec.role,
                title: spec.title,
                depth: nextDepth
              })
            ).catch(() => undefined);

            const entry: RecruitedTaskEntry = {
              spec,
              status: activeRecruitedCount < this.#maxConcurrency ? "running" : "queued",
              promise: Promise.resolve({
                taskId,
                status: "done",
                summary: "",
                changedFiles: [],
                artifacts: [],
                tests: [],
                blockers: []
              })
            };
            const willQueue = activeRecruitedCount >= this.#maxConcurrency;

            entry.promise = (async (): Promise<TaskResult> => {
              await acquireRecruitSlot();
              try {
                entry.status = "running";
                messageBus.updatePeerStatus(spec.id, "running");
                await this.#store?.updateTask(runId, spec.id, "running");
                await context.emit({
                  type: "task.started",
                  runId,
                  taskId: spec.id,
                  role: spec.role
                });
                await context.emit({
                  type: "task.status",
                  runId,
                  taskId: spec.id,
                  status: "running"
                });

                const taskResult = await this.#executeTaskWithRetries(
                  spec,
                  plan,
                  context,
                  runSignal,
                  sharedReviewCounter,
                  collectedReviews,
                  recruitSeenDirectives,
                  effectiveReviewPolicy
                );

                deliverPeerDirectives(
                  spec.id,
                  taskResult.summary,
                  context,
                  recruitSeenDirectives
                );
                sharedBoard.withdrawAllByOwner(
                  spec.id,
                  taskResult.status === "done" ? "completed" : "withdrawn",
                  `Task ${spec.id} finished (${taskResult.status})`
                );

                entry.result = taskResult;
                entry.status = retiredTasks.has(spec.id)
                  ? "retired"
                  : taskResult.status;
                const taskStatus = taskStatusFromResult(taskResult);
                messageBus.updatePeerStatus(spec.id, taskStatus);
                await this.#store?.saveResult(runId, taskResult);
                await this.#store?.updateTask(runId, spec.id, taskStatus);
                await context.emit({
                  type: "task.finished",
                  runId,
                  taskId: spec.id,
                  result: taskResult
                });
                await context.emit({
                  type: "task.status",
                  runId,
                  taskId: spec.id,
                  status: taskStatus
                });
                return taskResult;
              } catch (error) {
                const failed: TaskResult = {
                  taskId: spec.id,
                  status: runSignal.aborted ? "cancelled" : "failed",
                  summary: "",
                  changedFiles: [],
                  artifacts: [],
                  tests: [],
                  blockers: [errorMessage(error)]
                };
                sharedBoard.withdrawAllByOwner(spec.id, "withdrawn", "Task errored");
                entry.result = failed;
                entry.status = failed.status;
                const failedStatus = taskStatusFromResult(failed);
                messageBus.updatePeerStatus(spec.id, failedStatus);
                await this.#store?.saveResult(runId, failed).catch(() => undefined);
                await this.#store?.updateTask(runId, spec.id, failedStatus).catch(() => undefined);
                await this.#safeEmit(context, {
                  type: "task.finished",
                  runId,
                  taskId: spec.id,
                  result: failed
                });
                await this.#safeEmit(context, {
                  type: "task.status",
                  runId,
                  taskId: spec.id,
                  status: failedStatus
                });
                return failed;
              } finally {
                releaseRecruitSlot();
              }
            })();

            recruitedEntries.set(taskId, entry);
            return {
              ok: true,
              taskId,
              status: willQueue ? "queued" : "recruited",
              role: spec.role,
              depth: nextDepth,
              activeWorkers: activeRecruitedCount
            };
          },
          awaitTask: async (
            taskId: string,
            waitMs = 0
          ): Promise<AwaitRecruitResponse> => {
            const entry = recruitedEntries.get(taskId);
            if (!entry) {
              return { found: false, taskId, status: "failed" };
            }
            if (!entry.result && waitMs > 0 && !runSignal.aborted) {
              let timer: NodeJS.Timeout | undefined;
              let onAbort: (() => void) | undefined;
              try {
                await Promise.race([
                  entry.promise.then(() => undefined),
                  new Promise<void>((resolveWait) => {
                    timer = setTimeout(resolveWait, waitMs);
                    timer.unref?.();
                    onAbort = () => resolveWait();
                    runSignal.addEventListener("abort", onAbort, { once: true });
                  })
                ]);
              } finally {
                if (timer) clearTimeout(timer);
                if (onAbort) runSignal.removeEventListener("abort", onAbort);
              }
            }
            return {
              found: true,
              taskId,
              status: entry.status,
              ...(entry.result ? { result: entry.result } : {})
            };
          },
          retire: async (
            taskId: string,
            retireSummary: string,
            withdrawClaims = true
          ): Promise<RetireResponse> => {
            retiredTasks.add(taskId);
            const withdrawnClaims = withdrawClaims
              ? sharedBoard.withdrawAllByOwner(taskId, "completed", "Retired cleanly")
              : 0;
            if (retireSummary.trim().length > 0) {
              try {
                sharedBoard.postNote({
                  authorTaskId: taskId,
                  kind: "discovery",
                  topic: `Retired ${taskId}`,
                  content: retireSummary.trim()
                });
              } catch {
                // Non-fatal if board note limit is reached.
              }
            }
            const entry = recruitedEntries.get(taskId);
            if (entry) entry.status = "retired";
            void Promise.resolve(
              context.emit({
                type: "team.retired",
                runId,
                taskId,
                summary: retireSummary.trim(),
                withdrawnClaims
              })
            ).catch(() => undefined);
            return {
              ok: true,
              taskId,
              withdrawnClaims,
              summary: retireSummary.trim()
            };
          }
        }
      : undefined;

    const drainRecruitedTasks = async (): Promise<TaskResult[]> => {
      const drained: TaskResult[] = [];
      while (true) {
        const pending: Array<[string, RecruitedTaskEntry]> = [];
        for (const [id, entry] of recruitedEntries.entries()) {
          if (!drainedRecruitedIds.has(id)) pending.push([id, entry]);
        }
        if (pending.length === 0) break;
        for (const [id] of pending) drainedRecruitedIds.add(id);
        const batch = await Promise.all(pending.map(([, entry]) => entry.promise));
        drained.push(...batch);
      }
      return drained;
    };

    const ensureP2pMcpStarted = async (taskCount: number): Promise<void> => {
      const shouldStart =
        effectiveSelfManage ||
        effectiveEnableP2pMcp === true ||
        (effectiveEnableP2pMcp !== false && taskCount > 1);
      if (!shouldStart || p2pMcpServer) return;
      const server = new TeamP2pMcpServer({
        runId,
        messageBus,
        sharedBoard,
        ...(recruiter ? { recruiter } : {}),
        now: () => this.#now()
      });
      const started = await server.start();
      p2pMcpServer = server;
      context.p2pMcp = {
        url: started.url,
        token: started.token,
        hasSharedBoard: true,
        ...(recruiter ? { hasRecruitment: true } : {})
      };
    };

    let runCreated = false;
    try {
      await this.#store?.createRun(runId, goal, cwd, activeSessionId);
      runCreated = true;
      await context.emit({ type: "run.started", runId, goal });

      if (effectiveDirectWorker) {
        plan = buildDirectWorkerPlan(goal);
      } else {
        await this.#setRunStatus(context, "planning");
        const planned = await awaitWithAbort(
          this.#planner.createPlan(goal, context),
          runSignal
        );
        plan = teamPlanSchema.parse(planned);
      }

      if (isDirectReplyPlan(plan)) {
        await this.#store?.savePlan(runId, plan);
        runStatus = "completed";
        summary = plan.directReply!.trim();
      } else {
        this.#registerSynthesizedRoles(plan);
        validateTaskGraph(plan.tasks);

        await this.#store?.savePlan(runId, plan);
        await context.emit({ type: "plan.created", runId, tasks: plan.tasks });
        for (const task of plan.tasks) {
          taskDepths.set(task.id, 0);
        }
        this.#registerPeers(plan, messageBus);
        await ensureP2pMcpStarted(plan.tasks.length);
        await this.#setRunStatus(context, "executing");

        let scheduled = await this.#schedule(
          plan,
          context,
          sharedReviewCounter,
          collectedReviews,
          effectiveReviewPolicy
        );
        let recruitedResults = await drainRecruitedTasks();
        results = [...scheduled.results, ...recruitedResults];

        const hasFailedResult = (batch: readonly TaskResult[]): boolean =>
          batch.some(
            (r) =>
              r.status === "failed" ||
              r.status === "blocked" ||
              r.status === "cancelled"
          );

        // A revision is only attempted after the first plan actually produced a
        // failed/blocked result. A successful first plan is finalized directly.
        if (
          (scheduled.status === "failed" ||
            (!runSignal.aborted && hasFailedResult(recruitedResults))) &&
          !effectiveDirectWorker &&
          this.#planner.revisePlan
        ) {
          await this.#setRunStatus(context, "planning");
          const revised = await awaitWithAbort(
            this.#planner.revisePlan(goal, plan, results, context),
            runSignal
          );
          plan = teamPlanSchema.parse(revised);
          if (isDirectReplyPlan(plan)) {
            await this.#store?.savePlan(runId, plan);
            runStatus = "completed";
            summary = plan.directReply!.trim();
          } else {
            this.#registerSynthesizedRoles(plan);
            validateTaskGraph(plan.tasks);
            await this.#store?.savePlan(runId, plan);
            await context.emit({ type: "plan.created", runId, tasks: plan.tasks });
            this.#registerPeers(plan, messageBus);
            await ensureP2pMcpStarted(plan.tasks.length);
            await this.#setRunStatus(context, "executing");
            scheduled = await this.#schedule(
              plan,
              context,
              sharedReviewCounter,
              collectedReviews,
              effectiveReviewPolicy
            );
            recruitedResults = await drainRecruitedTasks();
            results = [...scheduled.results, ...recruitedResults];
          }
        }

        if (!isDirectReplyPlan(plan)) {
          runStatus =
            scheduled.status === "cancelled" || runSignal.aborted
              ? "cancelled"
              : scheduled.status === "failed" || hasFailedResult(recruitedResults)
                ? "failed"
                : "completed";

          if (runStatus === "cancelled") {
            summary = "Run cancelled.";
          } else {
            await this.#setRunStatus(context, "integrating");
            summary = await this.#finalize(
              plan,
              results,
              context,
              effectiveFastPath || effectiveDirectWorker
            );
          }
        }
      }
    } catch (error) {
      if (budgetExceeded) {
        runStatus = "failed";
        summary = budgetSummary();
      } else if (runSignal.aborted) {
        runStatus = "cancelled";
        summary = "Run cancelled.";
      } else {
        runStatus = "failed";
        summary = `Orchestration failed: ${errorMessage(error)}`;
        await this.#safeEmit(context, {
          type: "run.error",
          runId,
          message: errorMessage(error)
        });
        failureReported = true;
      }
    } finally {
      signal.removeEventListener("abort", onExternalAbort);
      unsubscribeBoard();
      if (p2pMcpServer) {
        await p2pMcpServer.close().catch(() => undefined);
        delete context.p2pMcp;
      }
    }

    if (budgetExceeded) {
      runStatus = "failed";
      summary = budgetSummary();
    }
    await budgetEventChain.catch(() => undefined);

    if (runStatus === "failed" && !failureReported) {
      await this.#safeEmit(context, {
        type: "run.error",
        runId,
        message: summary
      });
    }

    if (this.#memories && runStatus !== "cancelled") {
      try {
        await this.#memories.consolidateFromRun({
          runId,
          cwd,
          sessionId: activeSessionId,
          goal,
          plan,
          results,
          reviews: collectedReviews,
          summary
        });
      } catch {
        // Memory consolidation failures must not overwrite run outcome.
      }
    }

    if (runCreated) {
      await this.#store?.updateRun(runId, runStatus, summary);
    }
    await context.emit({ type: "run.status", runId, status: runStatus });
    await context.emit({
      type: "run.finished",
      runId,
      status: runStatus,
      summary
    });
    if (
      this.#store &&
      "markRunDelivered" in this.#store &&
      typeof (this.#store as { markRunDelivered?: (id: string) => unknown }).markRunDelivered === "function"
    ) {
      try {
        (this.#store as { markRunDelivered: (id: string) => unknown }).markRunDelivered(runId);
      } catch {
        // Watermark failure must not overwrite run outcome.
      }
    }

    return {
      runId,
      ...(activeSessionId === undefined ? {} : { sessionId: activeSessionId }),
      status: runStatus,
      summary,
      plan,
      results
    };
  }

  async #schedule(
    plan: TeamPlan,
    context: RunContext,
    reviewCounter: { active: number },
    collectedReviews: ReviewResult[],
    reviewPolicy: ReviewPolicy
  ): Promise<TaskSchedulerResult> {
    const scheduler = new TaskScheduler({ maxConcurrency: this.#maxConcurrency });
    const { runId } = context;
    const completedResults = new Map<string, TaskResult>();
    const seenDirectives = new Map<string, Set<string>>();

    return scheduler.schedule(
      plan.tasks,
      (task, taskSignal) => {
        const dependencyResults: Record<string, TaskResult> = {};
        for (const depId of task.dependsOn) {
          const depResult = completedResults.get(depId);
          if (depResult) dependencyResults[depId] = depResult;
        }
        const taskContext: RunContext =
          Object.keys(dependencyResults).length > 0
            ? { ...context, dependencyResults }
            : context;
        return this.#executeTaskWithRetries(
          task,
          plan,
          taskContext,
          taskSignal,
          reviewCounter,
          collectedReviews,
          seenDirectives,
          reviewPolicy
        );
      },
      {
        signal: context.signal,
        onTaskStart: async (task) => {
          context.messageBus?.updatePeerStatus(task.id, "running");
          await this.#store?.updateTask(runId, task.id, "assigned");
          await context.emit({
            type: "task.started",
            runId,
            taskId: task.id,
            role: task.role
          });
          await this.#store?.updateTask(runId, task.id, "running");
          await context.emit({
            type: "task.status",
            runId,
            taskId: task.id,
            status: "running"
          });
        },
        onTaskFinish: async (task, result) => {
          deliverPeerDirectives(task.id, result.summary, context, seenDirectives);
          context.sharedBoard?.withdrawAllByOwner(
            task.id,
            result.status === "done" ? "completed" : "withdrawn",
            `Task ${task.id} finished (${result.status})`
          );
          completedResults.set(task.id, result);
          const taskStatus = taskStatusFromResult(result);
          context.messageBus?.updatePeerStatus(task.id, taskStatus);
          await this.#store?.saveResult(runId, result);
          await this.#store?.updateTask(runId, task.id, taskStatus);
          await context.emit({
            type: "task.finished",
            runId,
            taskId: task.id,
            result
          });
          await context.emit({
            type: "task.status",
            runId,
            taskId: task.id,
            status: taskStatus
          });
        }
      }
    );
  }

  async #executeTaskWithRetries(
    task: TaskSpec,
    plan: TeamPlan,
    parentContext: RunContext,
    taskSignal: AbortSignal,
    reviewCounter: { active: number },
    collectedReviews: ReviewResult[],
    seenDirectives: Map<string, Set<string>>,
    reviewPolicy: ReviewPolicy
  ): Promise<TaskResult> {
    const context: RunContext = {
      ...parentContext,
      signal: taskSignal
    };
    let lastResult: TaskResult | undefined;
    let currentAttempt = 0;

    const reviewInContext = async (
      candidate: TaskResult,
      reviewContext: RunContext
    ): Promise<TaskResult> => {
      if (taskSignal.aborted) {
        return cancelledTaskResult(task, taskSignal.reason);
      }

      const normalized = normalizeResult(task, candidate);
      if (
        normalized.status !== "done" ||
        !this.#reviewer ||
        shouldSkipReview(task, normalized, plan, currentAttempt, reviewPolicy)
      ) {
        return normalized;
      }

      reviewCounter.active += 1;
      if (reviewCounter.active === 1) {
        await this.#setRunStatus(context, "reviewing");
      }
      await this.#store?.updateTask(parentContext.runId, task.id, "reviewing");
      await context.emit({
        type: "task.status",
        runId: parentContext.runId,
        taskId: task.id,
        status: "reviewing"
      });
      await context.emit({
        type: "review.started",
        runId: parentContext.runId,
        taskId: task.id
      });

      try {
        const review = await this.#review(task, normalized, reviewContext);
        collectedReviews.push(review);
        await this.#store?.saveReview(parentContext.runId, review);
        await context.emit({
          type: "review.finished",
          runId: parentContext.runId,
          taskId: task.id,
          approved: review.approved,
          summary: review.summary,
          ...(review.issues.length > 0 ? { issues: review.issues } : {})
        });

        if (review.approved) {
          return normalized;
        }
        return rejectedReviewResult(task, normalized, review);
      } finally {
        reviewCounter.active -= 1;
        if (reviewCounter.active === 0 && !taskSignal.aborted) {
          await this.#setRunStatus(context, "executing");
        }
      }
    };

    for (let attempt = 0; attempt <= this.#maxRetries; attempt += 1) {
      currentAttempt = attempt;
      if (taskSignal.aborted) {
        return cancelledTaskResult(task, taskSignal.reason);
      }

      const attemptTask: TaskSpec =
        attempt > 0 && lastResult
          ? buildRetryTaskSpec(task, attempt, this.#maxRetries, lastResult)
          : task;

      if (attempt > 0) {
        await this.#store?.updateTask(parentContext.runId, task.id, "running");
        await context.emit({
          type: "task.started",
          runId: parentContext.runId,
          taskId: task.id,
          role: task.role
        });
        await context.emit({
          type: "task.output",
          runId: parentContext.runId,
          taskId: task.id,
          text: `Retry ${attempt}/${this.#maxRetries} for task ${task.id}${
            lastResult?.blockers?.length
              ? ` — addressing: ${lastResult.blockers.slice(0, 2).join("; ")}`
              : ""
          }`
        });
      }

      try {
        let reviewedInScope = false;
        let lastActivityAt = Date.now();
        let stallReported = false;
        let stallTimer: ReturnType<typeof setInterval> | undefined;
        if (this.#stallTimeoutMs > 0) {
          const checkInterval = Math.max(25, Math.min(5_000, Math.floor(this.#stallTimeoutMs / 2)));
          stallTimer = setInterval(() => {
            if (taskSignal.aborted || stallReported) return;
            const idleMs = Date.now() - lastActivityAt;
            if (idleMs >= this.#stallTimeoutMs) {
              stallReported = true;
              void context
                .emit({
                  type: "task.stalled",
                  runId: parentContext.runId,
                  taskId: task.id,
                  idleMs,
                  reason: `No progress for ${Math.round(idleMs / 1000)}s`
                })
                .catch(() => undefined);
            }
          }, checkInterval);
          stallTimer.unref?.();
        }

        let executed: TaskResult;
        try {
          executed = await this.#executor.executeTask(
            attemptTask,
            context,
            (text) => {
              deliverPeerDirectives(task.id, text, context, seenDirectives);
              lastActivityAt = Date.now();
              stallReported = false;
              void context
                .emit({
                  type: "task.output",
                  runId: parentContext.runId,
                  taskId: task.id,
                  text
                })
                .catch(() => undefined);
            },
            async (candidate, scopedContext) => {
              reviewedInScope = true;
              return reviewInContext(candidate, scopedContext);
            }
          );
        } finally {
          if (stallTimer) clearInterval(stallTimer);
        }

        if (taskSignal.aborted) {
          return cancelledTaskResult(task, taskSignal.reason);
        }

        const result = reviewedInScope
          ? normalizeResult(task, executed)
          : await reviewInContext(executed, context);

        lastResult = result;

        if (result.status !== "failed") {
          return result;
        }
      } catch (error) {
        if (taskSignal.aborted) {
          return cancelledTaskResult(task, taskSignal.reason);
        }
        lastResult = failedTaskResult(task, error);
      }

      if (taskSignal.aborted) {
        return cancelledTaskResult(task, taskSignal.reason);
      }
    }

    return (
      lastResult ??
      failedTaskResult(task, new Error("Task failed without producing a result"))
    );
  }

  async #review(
    task: TaskSpec,
    result: TaskResult,
    context: RunContext
  ): Promise<ReviewResult> {
    if (!this.#reviewer) {
      throw new Error("Reviewer is not configured");
    }
    const review = await awaitWithAbort(
      this.#reviewer.reviewTask(task, result, context),
      context.signal
    );
    return {
      ...review,
      taskId: task.id
    };
  }

  async #finalize(
    plan: TeamPlan,
    results: TaskResult[],
    context: RunContext,
    fastPath: boolean
  ): Promise<string> {
    if (
      fastPath &&
      plan.tasks.length === 1 &&
      results.length === 1 &&
      results[0]?.status === "done" &&
      results[0].summary.trim().length > 0
    ) {
      return results[0].summary.trim();
    }

    if (!this.#planner.finalize) {
      return defaultSummary(plan, results);
    }

    return awaitWithAbort(
      this.#planner.finalize(context.goal, plan, results, context),
      context.signal
    );
  }

  #registerSynthesizedRoles(plan: TeamPlan): void {
    if (!this.#roles || !plan.customRoles || plan.customRoles.length === 0) {
      return;
    }
    for (const spec of plan.customRoles) {
      try {
        this.#roles.registerEphemeral(spec);
      } catch {
        // Ignore invalid synthesized role overrides (e.g. attempting to overwrite planner).
      }
    }
  }

  #registerPeers(plan: TeamPlan, messageBus: WorkerMessageBus): void {
    for (const task of plan.tasks) {
      messageBus.registerPeer({
        taskId: task.id,
        role: task.role,
        title: task.title,
        status: "queued"
      });
    }
  }

  async #setRunStatus(context: RunContext, status: RunStatus): Promise<void> {
    await this.#store?.updateRun(context.runId, status);
    await context.emit({ type: "run.status", runId: context.runId, status });
  }

  async #safeEmit(context: RunContext, event: OrchestratorEvent): Promise<void> {
    try {
      await context.emit(event);
    } catch {
      // Error reporting must not mask the original orchestration failure.
    }
  }
}

function deliverPeerDirectives(
  taskId: string,
  text: string,
  context: RunContext,
  seenDirectives: Map<string, Set<string>>
): void {
  if (!context.messageBus || !text) return;
  let seen = seenDirectives.get(taskId);
  if (!seen) {
    seen = new Set();
    seenDirectives.set(taskId, seen);
  }
  for (const directive of parseWorkerPeerDirectives(text)) {
    const key = `${directive.toTaskId}\u0000${directive.body}`;
    if (seen.has(key)) continue;
    seen.add(key);
    context.messageBus.send({
      runId: context.runId,
      fromTaskId: taskId,
      toTaskId: directive.toTaskId,
      body: directive.body
    });
  }
}

function taskStatusFromResult(result: TaskResult): TaskStatus {
  switch (result.status) {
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

function buildDirectWorkerPlan(goal: string): TeamPlan {
  const firstLine = goal.trim().split(/\r?\n/)[0]?.trim() ?? "Execute task";
  const title = firstLine.length > 90 ? `${firstLine.slice(0, 87)}...` : firstLine;
  return {
    version: 1,
    mode: "delegate",
    intent: title || "Execute task",
    tasks: [
      {
        id: "t1",
        role: "coder",
        title: title || "Execute task",
        instruction: goal.trim(),
        dependsOn: [],
        workspace: "shared",
        acceptance: [
          "All requested files, commands, and outputs exist at the exact required paths",
          "Executable scripts have proper permissions and verification checks pass"
        ],
        priority: "high"
      }
    ],
    finalization: {
      instruction: "Return the verified task summary directly.",
      reviewerRequired: false
    }
  };
}

function shouldSkipReview(
  task: TaskSpec,
  result: TaskResult,
  plan: TeamPlan,
  attempt: number,
  policy: ReviewPolicy
): boolean {
  if (policy === "never") return true;
  if (shouldSkipReadOnlyReview(task, result, plan)) return true;
  if (policy !== "on_demand") return false;

  // Always honor explicit planner requirement or risky/retry outcomes.
  if (plan.finalization?.reviewerRequired === true) return false;
  if (attempt > 0 || result.blockers.length > 0) return false;
  if (result.tests.some((test) => test.status === "failed")) return false;

  // Skip expensive cold-started reviewer when worker self-verified with passing tests
  // or completed a clean single-task execution without blockers.
  const allTestsPassed =
    result.tests.length > 0 &&
    result.tests.every((test) => test.status === "passed");
  if (allTestsPassed) return true;
  if (plan.tasks.length === 1 && result.summary.trim().length > 0) return true;
  return false;
}

function shouldSkipReadOnlyReview(
  task: TaskSpec,
  result: TaskResult,
  plan: TeamPlan
): boolean {
  const isReadOnlyTask =
    task.role === "researcher" || task.workspace === "readonly";
  if (!isReadOnlyTask || result.changedFiles.length > 0) {
    return false;
  }
  // Skip expensive Reviewer turns on intermediate read-only investigation tasks
  // that feed downstream implementation/verification tasks.
  return plan.tasks.some(
    (other) => other.id !== task.id && other.dependsOn.includes(task.id)
  );
}

function normalizeResult(task: TaskSpec, result: TaskResult): TaskResult {
  return result.taskId === task.id ? result : { ...result, taskId: task.id };
}

function rejectedReviewResult(
  task: TaskSpec,
  result: TaskResult,
  review: ReviewResult
): TaskResult {
  return {
    ...result,
    taskId: task.id,
    status: "failed",
    summary:
      review.summary.length > 0
        ? `Review rejected: ${review.summary}`
        : "Review rejected",
    blockers: review.issues.length > 0 ? review.issues : ["Review rejected"]
  };
}

function failedTaskResult(task: TaskSpec, error: unknown): TaskResult {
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

function cancelledTaskResult(task: TaskSpec, reason: unknown): TaskResult {
  return {
    taskId: task.id,
    status: "cancelled",
    summary:
      reason instanceof Error && reason.message.length > 0
        ? reason.message
        : "Task cancelled",
    changedFiles: [],
    artifacts: [],
    tests: [],
    blockers: []
  };
}

function defaultSummary(plan: TeamPlan, results: TaskResult[]): string {
  const completed = results.filter((result) => result.status === "done").length;
  const failed = results.filter((result) => result.status === "failed").length;
  const blocked = results.filter((result) => result.status === "blocked").length;
  const cancelled = results.filter((result) => result.status === "cancelled").length;

  const parts = [`${completed}/${plan.tasks.length} task(s) completed`];
  if (failed > 0) parts.push(`${failed} failed`);
  if (blocked > 0) parts.push(`${blocked} blocked`);
  if (cancelled > 0) parts.push(`${cancelled} cancelled`);
  return `${plan.intent}: ${parts.join(", ")}.`;
}

async function awaitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal
): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    throw abortError(signal.reason);
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      callback();
    };
    const onAbort = (): void => finish(() => reject(abortError(signal.reason)));

    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error))
    );
  });
}

function abortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  const error = new Error("Operation cancelled");
  error.name = "AbortError";
  return error;
}

function buildRetryTaskSpec(
  task: TaskSpec,
  attempt: number,
  maxRetries: number,
  previous: TaskResult
): TaskSpec {
  const feedbackLines = [
    `[Retry ${attempt}/${maxRetries}] Your previous attempt was not accepted.`,
    ...(previous.summary.trim().length > 0
      ? [`Previous summary / review verdict: ${previous.summary.trim()}`]
      : []),
    ...(previous.blockers.length > 0
      ? [
          "Specific issues to fix (address ONLY these concrete gaps instead of redoing everything from scratch):",
          ...previous.blockers.map((issue, idx) => `${idx + 1}. ${issue}`)
        ]
      : [])
  ];
  return {
    ...task,
    instruction: `${task.instruction}\n\n${feedbackLines.join("\n")}`
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export { TaskGraphValidationError };
