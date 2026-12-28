import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { AcpHarness } from "./acp/client-harness.js";
import { AcpV2Harness } from "./acp/v2-harness.js";
import type { AcpPermissionHandler } from "./acp/permission.js";
import type { HarnessDescriptor } from "./adapters/types.js";
import { getBuiltinHarness, mergeHarnesses } from "./adapters/registry.js";
import { ateamHome } from "./config/index.js";
import type { TeamConfig } from "./config/schema.js";
import type {
  EventSink,
  OrchestratorEvent
} from "./protocol/events.js";
import type {
  AgentRole,
  TaskResult,
  TaskSpec,
  WorkspaceMode
} from "./protocol/team.js";
import {
  HarnessPlanner,
  HarnessReviewer,
  HarnessTaskExecutor,
  type AgentRuntimeOptions,
  type BtwObserveInput,
  type DirectWorkerMessageInput,
  type HarnessProvider,
  type TeamBindings
} from "./orchestrator/agents.js";
import {
  PooledHarnessProvider,
  type HarnessPoolOptions,
  type HarnessPoolStats
} from "./orchestrator/harness-pool.js";
import { Orchestrator } from "./orchestrator/orchestrator.js";
import {
  RoleRegistry,
  wrapPermissionHandlerWithRolePolicy
} from "./orchestrator/roles.js";
import { SharedBoard } from "./orchestrator/shared-board.js";
import type {
  ReviewPolicy,
  RunContext,
  TaskExecutor,
  TaskPostExecuteHook
} from "./orchestrator/contracts.js";
import {
  ToolSearchEngine,
  type PluginRegistry,
  type ToolContribution,
  type ToolExecutionContext
} from "./plugins/index.js";
import { MemoryManager } from "./memory/manager.js";
import {
  SessionManager,
  type ContextSummarizerInput
} from "./session/index.js";
import { SqliteRunStore } from "./storage/store.js";
import { WorkspaceManager } from "./workspace/manager.js";

export interface RuntimeOptions {
  cwd: string;
  config: TeamConfig;
  events: EventSink;
  permissionHandler?: AcpPermissionHandler;
  customHarnesses?: HarnessDescriptor[];
  databasePath?: string;
  workspaceRoot?: string;
  pluginRegistry?: PluginRegistry;
  /** Optional shared RoleRegistry (preserves ephemeral roles across runs/TUI). */
  roleRegistry?: RoleRegistry;
  /** Optional SharedBoard instance (allows TUI/Web UI live claim withdrawal). */
  sharedBoard?: SharedBoard;
  onHarnessStderr?: (harnessId: string, chunk: string) => void;
  /** Override every task's workspace mode (e.g. "shared" for headless benchmark runs). */
  forceWorkspaceMode?: WorkspaceMode;
  /** Disable persistent memory injection/extraction for isolated benchmark runs. */
  disableMemory?: boolean;
  /** Skip constructing the reviewer agent even when configured (useful for ablations). */
  disableReviewer?: boolean;
  /** Override review policy ("always" | "on_demand" | "never"). */
  reviewPolicy?: ReviewPolicy;
  /** Enable single-task fast-path finalization (avoids redundant finalizer cold-start). */
  fastPath?: boolean;
  /** Reuse initialized ACP harness processes across turns in the same cwd. Defaults to true. */
  enableHarnessPool?: boolean;
  /** Optional configuration overrides for the ACP harness pool. */
  harnessPoolOptions?: HarnessPoolOptions;
}

export interface ATeamRuntime {
  orchestrator: Orchestrator;
  roles: RoleRegistry;
  sharedBoard: SharedBoard;
  store: SqliteRunStore;
  sessions: SessionManager;
  memories: MemoryManager;
  workspaces: WorkspaceManager;
  harnesses: readonly HarnessDescriptor[];
  pluginTools: readonly ToolContribution[];
  toolSearch: ToolSearchEngine;
  executePluginTool(
    name: string,
    args: unknown,
    context?: ToolExecutionContext
  ): Promise<unknown>;
  summarizeContext(input: ContextSummarizerInput): Promise<string>;
  messageWorker(input: DirectWorkerMessageInput): Promise<string>;
  observeSession(input: BtwObserveInput): Promise<string>;
  harnessPoolStats?(): HarnessPoolStats;
  close(): Promise<void>;
}

export function createRuntime(options: RuntimeOptions): ATeamRuntime {
  const cwd = resolve(options.cwd);
  const pluginHarnesses =
    options.pluginRegistry?.list("harness").map((item) => item.descriptor) ?? [];
  const harnesses = mergeHarnesses([
    ...(options.config.harnesses as HarnessDescriptor[]),
    ...(options.customHarnesses ?? []),
    ...pluginHarnesses
  ]);
  const harnessById = new Map(harnesses.map((harness) => [harness.id, harness]));
  const resolveHarness = (id: string): HarnessDescriptor => {
    const descriptor = harnessById.get(id) ?? tryBuiltin(id);
    if (!descriptor) {
      throw new Error(
        `Unknown harness "${id}". Available harnesses: ${harnesses.map((h) => h.id).join(", ")}`
      );
    }
    return descriptor;
  };

  const effectivePermissionHandler = wrapPermissionHandlerWithRolePolicy(
    options.permissionHandler
  );
  const baseProvider: HarnessProvider = {
    create(descriptor, harnessCwd) {
      const harnessOptions: ConstructorParameters<typeof AcpHarness>[1] = {
        cwd: harnessCwd,
        descriptor,
        requestTimeoutMs: options.config.orchestration.taskTimeoutSeconds * 1_000,
        onPermission: effectivePermissionHandler
      };
      if (options.onHarnessStderr !== undefined) {
        const sink = options.onHarnessStderr;
        harnessOptions.onStderr = (chunk) => sink(descriptor.id, chunk);
      }
      return descriptor.protocol === "acp-v2"
        ? new AcpV2Harness(descriptor, harnessOptions)
        : new AcpHarness(descriptor, harnessOptions);
    }
  };

  const enableHarnessPool =
    options.enableHarnessPool ??
    options.config.orchestration.harnessPool ??
    true;
  const harnessPool = enableHarnessPool
    ? new PooledHarnessProvider(baseProvider, options.harnessPoolOptions)
    : undefined;
  const provider: HarnessProvider = harnessPool ?? baseProvider;

  const workers: TeamBindings["workers"] = {};
  for (const [role, binding] of Object.entries(options.config.workers)) {
    if (binding !== undefined) {
      workers[role as keyof TeamBindings["workers"]] = normalizeBinding(binding);
    }
  }
  const bindings: TeamBindings = {
    planner: normalizeBinding(options.config.planner),
    workers,
    defaultWorker: normalizeBinding(options.config.defaultWorker)
  };
  if (options.config.reviewer !== undefined) {
    bindings.reviewer = normalizeBinding(options.config.reviewer);
  }

  validateBinding(bindings.planner, "planner", resolveHarness);
  for (const [role, binding] of Object.entries(bindings.workers)) {
    if (binding) validateBinding(binding, role as AgentRole, resolveHarness);
  }
  validateBinding(bindings.defaultWorker, "worker", resolveHarness);
  if (bindings.reviewer) validateBinding(bindings.reviewer, "reviewer", resolveHarness);

  const pluginRoles =
    options.pluginRegistry?.list("role").map((item) => item.template) ?? [];
  const roles =
    options.roleRegistry ??
    new RoleRegistry({
      cwd,
      userHomeDir: ateamHome(),
      mcpServers: options.config.mcpServers,
      configRoles: options.config.roles,
      pluginRoles
    });
  if (options.roleRegistry) {
    for (const [name, server] of Object.entries(options.config.mcpServers)) {
      roles.registerMcpServer(name, server);
    }
    for (const pluginRole of pluginRoles) {
      roles.registerPluginRole(pluginRole);
    }
    roles.reloadFromDisk();
  }

  const agentOptions: AgentRuntimeOptions = {
    provider,
    bindings,
    resolveHarness,
    roles,
    ...(options.permissionHandler
      ? { permissionHandler: options.permissionHandler }
      : {})
  };

  const reviewer =
    !options.disableReviewer && options.config.reviewer
      ? new HarnessReviewer(agentOptions)
      : undefined;
  const baseExecutor = new HarnessTaskExecutor(agentOptions);
  const workspaceManagers = new Map<string, WorkspaceManager>();
  const getWorkspaceManager = (workspaceCwd: string): WorkspaceManager => {
    const absolute = resolve(workspaceCwd);
    assertCwdInsideRoot(cwd, absolute);
    let manager = workspaceManagers.get(absolute);
    if (!manager) {
      manager = new WorkspaceManager(absolute, {
        workspace: options.workspaceRoot === undefined
          ? options.config.workspace
          : { ...options.config.workspace, root: options.workspaceRoot }
      });
      workspaceManagers.set(absolute, manager);
    }
    return manager;
  };
  const workspaces = getWorkspaceManager(cwd);
  const workspaceExecutor = new WorkspaceTaskExecutor(
    baseExecutor,
    getWorkspaceManager,
    options.config.orchestration.taskTimeoutSeconds,
    options.forceWorkspaceMode,
    options.config.workspace.autoMerge,
    options.config.workspace.autoResolveConflicts ?? false,
    roles
  );

  const databasePath =
    options.databasePath ?? join(cwd, ".ateam", "state.sqlite");
  const store = new SqliteRunStore(databasePath);
  const planner = new HarnessPlanner(agentOptions);
  const sessions = new SessionManager(store, {
    summarizer: (input) => planner.summarizeContext(input)
  });
  const memories = new MemoryManager(
    store,
    options.pluginRegistry ? { pluginRegistry: options.pluginRegistry } : {}
  );

  const effectiveReviewPolicy =
    options.reviewPolicy ?? options.config.orchestration.reviewPolicy;
  const effectiveFastPath =
    options.fastPath ?? options.config.orchestration.fastPath;

  const sharedBoard = options.sharedBoard ?? new SharedBoard();
  const orchestratorOptions: ConstructorParameters<typeof Orchestrator>[0] = {
    planner,
    executor: workspaceExecutor,
    events: options.events,
    store,
    sessions,
    roles,
    sharedBoard,
    ...(options.disableMemory ? {} : { memories }),
    maxConcurrency: options.config.orchestration.maxConcurrency,
    maxRetries: options.config.orchestration.maxRetries,
    maxNestedDepth: options.config.orchestration.maxNestedDepth,
    ...(options.config.orchestration.runBudgetUSD === undefined
      ? {}
      : { runBudgetUSD: options.config.orchestration.runBudgetUSD }),
    ...(effectiveReviewPolicy === undefined
      ? {}
      : { reviewPolicy: effectiveReviewPolicy }),
    ...(effectiveFastPath === undefined ? {} : { fastPath: effectiveFastPath })
  };
  if (reviewer !== undefined) {
    orchestratorOptions.reviewer = reviewer;
  }

  const orchestrator = new Orchestrator(orchestratorOptions);
  const pluginTools = Object.freeze(
    options.pluginRegistry?.list("tool") ?? []
  );
  const toolSearch = new ToolSearchEngine();
  toolSearch.syncTools(pluginTools);

  return {
    orchestrator,
    roles,
    sharedBoard,
    store,
    sessions,
    memories,
    workspaces,
    harnesses,
    pluginTools,
    toolSearch,
    async executePluginTool(
      name: string,
      args: unknown,
      context: ToolExecutionContext = {}
    ): Promise<unknown> {
      const tool = pluginTools.find((candidate) => candidate.name === name);
      if (!tool) {
        throw new Error(`Unknown plugin tool: ${name}`);
      }
      return toolSearch.invoke(name, args, context);
    },
    async summarizeContext(input: ContextSummarizerInput): Promise<string> {
      return planner.summarizeContext(input);
    },
    async messageWorker(input: DirectWorkerMessageInput): Promise<string> {
      return baseExecutor.messageWorker(input);
    },
    async observeSession(input: BtwObserveInput): Promise<string> {
      return baseExecutor.observeSession(input);
    },
    ...(harnessPool
      ? {
          harnessPoolStats(): HarnessPoolStats {
            return harnessPool.getStats();
          }
        }
      : {}),
    async close() {
      if (harnessPool) {
        await harnessPool.dispose().catch(() => undefined);
      }
      await Promise.all(
        [...workspaceManagers.values()].map((manager) =>
          manager.cleanup().catch(() => undefined)
        )
      );
      store.close();
    }
  };
}

export type WorkspaceManagerProvider = (cwd: string) => WorkspaceManager;

export class WorkspaceTaskExecutor implements TaskExecutor {
  readonly #inner: TaskExecutor;
  readonly #workspaces: WorkspaceManager | WorkspaceManagerProvider;
  readonly #defaultTimeoutSeconds: number;
  readonly #forcedWorkspaceMode: WorkspaceMode | undefined;
  readonly #autoMerge: boolean;
  readonly #autoResolveConflicts: boolean;
  readonly #roles: RoleRegistry | undefined;

  constructor(
    inner: TaskExecutor,
    workspaces: WorkspaceManager | WorkspaceManagerProvider,
    defaultTimeoutSeconds = 1_800,
    forcedWorkspaceMode?: WorkspaceMode,
    autoMerge = false,
    autoResolveConflicts = false,
    roles?: RoleRegistry
  ) {
    this.#inner = inner;
    this.#workspaces = workspaces;
    this.#defaultTimeoutSeconds = defaultTimeoutSeconds;
    this.#forcedWorkspaceMode = forcedWorkspaceMode;
    this.#autoMerge = autoMerge;
    this.#autoResolveConflicts = autoResolveConflicts;
    this.#roles = roles;
  }

  async executeTask(
    task: TaskSpec,
    context: RunContext,
    onProgress?: (text: string) => void,
    afterExecute?: TaskPostExecuteHook
  ): Promise<TaskResult> {
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = (): void => controller.abort(context.signal.reason);
    if (context.signal.aborted) {
      controller.abort(context.signal.reason);
    } else {
      context.signal.addEventListener("abort", onAbort, { once: true });
    }

    const timeoutSeconds =
      task.timeoutSeconds ??
      this.#roles?.resolve(task.role)?.defaultTimeoutSeconds ??
      this.#defaultTimeoutSeconds;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(
        new Error(`Task ${task.id} timed out after ${timeoutSeconds}s`)
      );
    }, timeoutSeconds * 1_000);
    timer.unref?.();

    const manager =
      typeof this.#workspaces === "function"
        ? this.#workspaces(context.cwd)
        : this.#workspaces;
    let leasePath: string | undefined;
    let lease: Awaited<ReturnType<WorkspaceManager["acquire"]>> | undefined;
    let preserveWorktree = false;

    try {
      lease = await manager.acquire(task, {
        signal: controller.signal,
        ...(this.#forcedWorkspaceMode !== undefined
          ? { mode: this.#forcedWorkspaceMode }
          : {})
      });
      leasePath = lease.path;
      const scopedContext: RunContext = {
        ...context,
        cwd: lease.path,
        signal: controller.signal
      };
      const execution = this.#inner.executeTask(task, scopedContext, onProgress);
      const outcome = await waitForTaskOrAbort(execution, controller.signal);

      if (outcome.kind === "aborted") {
        await settleWithin(execution, 2_000);
        if (timedOut) {
          return {
            taskId: task.id,
            status: "failed",
            summary: `Task timed out after ${timeoutSeconds}s`,
            changedFiles: [],
            artifacts: leasePath === undefined ? [] : [`workspace:${leasePath}`],
            tests: [],
            blockers: [`Timed out after ${timeoutSeconds}s`]
          };
        }
        return {
          taskId: task.id,
          status: "cancelled",
          summary: abortMessage(controller.signal.reason),
          changedFiles: [],
          artifacts: leasePath === undefined ? [] : [`workspace:${leasePath}`],
          tests: [],
          blockers: []
        };
      }

      if (outcome.kind === "error") {
        throw outcome.error;
      }

      if (timedOut) {
        return {
          taskId: task.id,
          status: "failed",
          summary: `Task timed out after ${timeoutSeconds}s`,
          changedFiles: [],
          artifacts: leasePath === undefined ? [] : [`workspace:${leasePath}`],
          tests: [],
          blockers: [`Timed out after ${timeoutSeconds}s`]
        };
      }

      const completed: TaskResult = {
        ...outcome.value,
        artifacts: [...outcome.value.artifacts, `workspace:${lease.path}`]
      };
      clearTimeout(timer);
      let finalResult = completed;
      if (afterExecute) {
        const reviewContext: RunContext = {
          ...context,
          cwd: lease.path
        };
        finalResult = await afterExecute(completed, reviewContext);
      }

      if (
        this.#autoMerge &&
        isCompletedTaskResult(finalResult) &&
        lease.kind === "git-worktree"
      ) {
        const mergeResult = await manager.merge(lease, {
          commitMessage: `ateam(${task.id}): ${task.title}`,
          signal: context.signal
        });

        if (
          mergeResult.status === "conflict" &&
          mergeResult.branch !== undefined &&
          this.#autoResolveConflicts
        ) {
          const sourceBranch = mergeResult.branch;
          const conflictSummary =
            mergeResult.conflictFiles && mergeResult.conflictFiles.length > 0
              ? ` (${mergeResult.conflictFiles.join(", ")})`
              : "";
          await context
            .emit({
              type: "task.output",
              runId: context.runId,
              taskId: task.id,
              text: `Merge conflict on ${sourceBranch}${conflictSummary}; dispatching integrator worker to resolve conflicts.`
            })
            .catch(() => undefined);

          let resolution:
            | Awaited<ReturnType<WorkspaceManager["prepareConflictResolution"]>>
            | undefined;
          let resolved = false;
          let failureReason = mergeResult.message;
          let failureStatus: "conflict" | "dirty_target" = "conflict";

          try {
            resolution = await manager.prepareConflictResolution(sourceBranch, {
              taskId: task.id,
              signal: context.signal
            });
            const conflictList =
              resolution.conflictFiles.length > 0
                ? resolution.conflictFiles.map((file) => `- ${file}`).join("\n")
                : "- (inspect `git status` for unmerged paths)";
            const integratorTaskSpec: TaskSpec = {
              id: `${task.id.slice(0, 110)}-integrate`,
              role: "integrator",
              title: `Resolve merge conflicts for ${task.title}`,
              instruction: [
                `Resolve the git merge conflicts when merging branch \`${resolution.sourceBranch}\` into \`${resolution.resolutionBranch}\`.`,
                "",
                `Original goal: ${context.goal}`,
                `Original task (${task.id}): ${task.title}`,
                `Original task summary: ${finalResult.summary || "(none)"}`,
                "",
                "Conflicted files:",
                conflictList,
                "",
                "Requirements:",
                "1. Resolve all conflict markers cleanly while preserving the intent of both sides.",
                "2. Stage every resolved file with `git add` (do not abort the merge).",
                "3. Verify relevant tests pass."
              ].join("\n"),
              dependsOn: [],
              workspace: "isolated",
              acceptance: [
                "All merge conflict markers are cleanly resolved",
                "All conflicted files are staged with no unmerged paths remaining",
                "Relevant tests pass"
              ],
              priority: "high"
            };

            const integratorResult = await this.#inner.executeTask(
              integratorTaskSpec,
              {
                ...context,
                cwd: resolution.path,
                signal: context.signal
              },
              onProgress
            );

            if (integratorResult.status === "done") {
              const finalized = await manager.finalizeConflictResolution(
                resolution,
                {
                  commitMessage: `ateam(integrate:${task.id}): resolve merge conflicts`,
                  signal: context.signal
                }
              );
              if (finalized.status === "merged") {
                resolved = true;
                finalResult = {
                  ...finalResult,
                  artifacts: [
                    ...finalResult.artifacts,
                    `merge:resolved:${sourceBranch}`
                  ]
                };
                await context
                  .emit({
                    type: "task.output",
                    runId: context.runId,
                    taskId: task.id,
                    text: `Integrator resolved merge conflicts and merged ${sourceBranch}.`
                  })
                  .catch(() => undefined);
              } else {
                failureReason = finalized.message;
                if (finalized.status === "dirty_target") {
                  failureStatus = "dirty_target";
                }
              }
            } else {
              const detail =
                integratorResult.blockers.length > 0
                  ? integratorResult.blockers.join("; ")
                  : integratorResult.summary || `status=${integratorResult.status}`;
              failureReason = `Integrator worker did not complete conflict resolution (${integratorResult.status}): ${detail}`;
            }
          } catch (error) {
            if (context.signal.aborted) {
              throw error;
            }
            failureReason = `Integrator conflict resolution threw an error: ${
              error instanceof Error ? error.message : String(error)
            }`;
          } finally {
            if (resolution !== undefined) {
              await resolution.release({ cleanup: true }).catch(() => undefined);
            }
          }

          if (!resolved) {
            preserveWorktree = true;
            finalResult = {
              ...finalResult,
              artifacts: [
                ...finalResult.artifacts,
                `merge:${failureStatus}:${sourceBranch}`
              ],
              blockers: [
                ...finalResult.blockers,
                `Auto-merge conflict resolution failed for ${sourceBranch}: ${failureReason}`
              ]
            };
            await context
              .emit({
                type: "run.error",
                runId: context.runId,
                message: `Auto-merge conflict resolution failed for task ${task.id} (${sourceBranch}): ${failureReason}`
              })
              .catch(() => undefined);
          }
        } else {
          finalResult = {
            ...finalResult,
            artifacts: [
              ...finalResult.artifacts,
              `merge:${mergeResult.status}${
                mergeResult.branch ? `:${mergeResult.branch}` : ""
              }`
            ]
          };
          if (
            mergeResult.status === "conflict" ||
            mergeResult.status === "dirty_target"
          ) {
            preserveWorktree = true;
            finalResult = {
              ...finalResult,
              blockers: [
                ...finalResult.blockers,
                `Auto-merge failed: ${mergeResult.message}`
              ]
            };
            await context
              .emit({
                type: "run.error",
                runId: context.runId,
                message: `Auto-merge failed for task ${task.id}: ${mergeResult.message}`
              })
              .catch(() => undefined);
          }
        }
      }
      return finalResult;
    } catch (error) {
      if (timedOut) {
        return {
          taskId: task.id,
          status: "failed",
          summary: `Task timed out after ${timeoutSeconds}s`,
          changedFiles: [],
          artifacts: leasePath === undefined ? [] : [`workspace:${leasePath}`],
          tests: [],
          blockers: [`Timed out after ${timeoutSeconds}s`]
        };
      }
      if (controller.signal.aborted) {
        return {
          taskId: task.id,
          status: "cancelled",
          summary: abortMessage(controller.signal.reason),
          changedFiles: [],
          artifacts: leasePath === undefined ? [] : [`workspace:${leasePath}`],
          tests: [],
          blockers: []
        };
      }
      throw error;
    } finally {
      clearTimeout(timer);
      context.signal.removeEventListener("abort", onAbort);
      if (lease) {
        const release = preserveWorktree
          ? manager.release(lease, { cleanup: false })
          : lease.release();
        await release.catch((error: unknown) => {
          void Promise.resolve(
            context.emit({
              type: "run.error",
              runId: context.runId,
              message: `Workspace cleanup failed for ${task.id}: ${
                error instanceof Error ? error.message : String(error)
              }`
            })
          ).catch(() => undefined);
        });
      }
    }
  }
}

export class NoopEventSink implements EventSink {
  emit(_event: OrchestratorEvent): void {}
}

export class CallbackEventEmitter implements EventSink {
  readonly #callback: (event: OrchestratorEvent) => void | Promise<void>;

  constructor(callback: (event: OrchestratorEvent) => void | Promise<void>) {
    this.#callback = callback;
  }

  emit(event: OrchestratorEvent): void | Promise<void> {
    return this.#callback(event);
  }
}

function tryBuiltin(id: string): HarnessDescriptor | undefined {
  try {
    return getBuiltinHarness(id);
  } catch {
    return undefined;
  }
}

function normalizeBinding(binding: {
  harness: string;
  model?: string | undefined;
  modelConfigId?: string | undefined;
  prompt?: string | undefined;
}): {
  harness: string;
  model?: string;
  modelConfigId?: string;
  prompt?: string;
} {
  const normalized: {
    harness: string;
    model?: string;
    modelConfigId?: string;
    prompt?: string;
  } = { harness: binding.harness };
  if (binding.model !== undefined) normalized.model = binding.model;
  if (binding.modelConfigId !== undefined) {
    normalized.modelConfigId = binding.modelConfigId;
  }
  if (binding.prompt !== undefined) normalized.prompt = binding.prompt;
  return normalized;
}

function validateBinding(
  binding: { harness: string },
  role: AgentRole,
  resolveHarness: (id: string) => HarnessDescriptor
): void {
  const harness = resolveHarness(binding.harness);
  const supported =
    harness.roles.includes(role) ||
    (role !== "planner" && harness.roles.includes("worker"));
  if (!supported) {
    throw new Error(
      `Harness "${harness.id}" does not declare support for role "${role}"`
    );
  }
}

function assertCwdInsideRoot(root: string, candidate: string): void {
  const rel = relative(root, candidate);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(
      `ACP session cwd ${candidate} is outside the configured ATeam root ${root}`
    );
  }
}

type TaskOutcome =
  | { kind: "done"; value: TaskResult }
  | { kind: "error"; error: unknown }
  | { kind: "aborted" };

function waitForTaskOrAbort(
  task: Promise<TaskResult>,
  signal: AbortSignal
): Promise<TaskOutcome> {
  return new Promise<TaskOutcome>((resolvePromise) => {
    let settled = false;
    const finish = (outcome: TaskOutcome): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolvePromise(outcome);
    };
    const onAbort = (): void => finish({ kind: "aborted" });
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    task.then(
      (value) => finish({ kind: "done", value }),
      (error: unknown) => finish({ kind: "error", error })
    );
  });
}

async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    promise.catch(() => undefined),
    new Promise<void>((resolvePromise) => {
      timer = setTimeout(resolvePromise, timeoutMs);
      timer.unref?.();
    })
  ]);
  if (timer) clearTimeout(timer);
}

function isCompletedTaskResult(result: TaskResult): boolean {
  return result.status === "done";
}

function abortMessage(reason: unknown): string {
  if (reason instanceof Error && reason.message.length > 0) return reason.message;
  return "Task cancelled";
}
