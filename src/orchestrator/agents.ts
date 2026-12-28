import type {
  Harness,
  HarnessDescriptor,
  HarnessMcpServer,
  HarnessPromptOptions,
  HarnessPromptResult
} from "../adapters/types.js";
import {
  formatDependencyResultsForPrompt,
  formatMemoriesForPrompt
} from "../memory/manager.js";
import { extractJsonValues, parseWithSchema } from "../protocol/parse.js";
import {
  buildCompactionPrompt,
  estimateTokens,
  truncateByTokens,
  type ContextSummarizerInput
} from "../session/compaction.js";
import { formatSessionContextForPrompt } from "../session/manager.js";
import type {
  PlanMode,
  ReviewResult,
  TaskResult,
  TaskSpec,
  TeamPlan
} from "../protocol/team.js";
import {
  reviewResultSchema,
  taskResultSchema,
  teamPlanSchema
} from "../protocol/team.js";
import type {
  Planner,
  Reviewer,
  RunContext,
  TaskExecutor
} from "./contracts.js";
import {
  DEFAULT_WORKER_CHECKLIST,
  RoleRegistry,
  createRolePermissionHandler,
  runWithRoleToolPolicy,
  type RoleTemplate
} from "./roles.js";
import type { AcpPermissionHandler } from "../acp/permission.js";

export interface HarnessProvider {
  create(descriptor: HarnessDescriptor, cwd: string): Harness;
}

export interface RoleBinding {
  harness: string;
  model?: string;
  modelConfigId?: string;
  prompt?: string;
}

export interface TeamBindings {
  planner: RoleBinding;
  workers: Partial<Record<TaskSpec["role"], RoleBinding>>;
  reviewer?: RoleBinding;
  defaultWorker: RoleBinding;
}

export interface ResolveHarness {
  (id: string): HarnessDescriptor;
}

export interface AgentRuntimeOptions {
  provider: HarnessProvider;
  bindings: TeamBindings;
  resolveHarness: ResolveHarness;
  roles?: RoleRegistry;
  permissionHandler?: AcpPermissionHandler;
}

export interface GoalRoutingHint {
  readonly suggestedMode: PlanMode;
  readonly reason: string;
}

const DIRECT_GREETING_OR_IDENTITY_PATTERNS: readonly RegExp[] = [
  /^(?:hi|hello|hey|yo|sup|greetings|good\s+(?:morning|afternoon|evening))[\s!,.?？。！]*$/i,
  /^(?:你好|您好|哈喽|嗨|在吗|早上好|下午好|晚上好|谢谢|感谢|多谢|再见|拜拜)[\s!,.?？。！]*$/i,
  /^(?:who\s+are\s+you|what\s+are\s+you|what\s+is\s+your\s+name|introduce\s+yourself|what\s+can\s+you\s+do|how\s+can\s+you\s+help)[\s!,.?？。！]*$/i,
  /^(?:你是谁|你是什么|你叫什么(?:名字)?|介绍一下你自己|自我介绍|你能做什么|你会做什么|你可以帮我做什么|你是哪个模型|你用的是什么模型)[\s!,.?？。！]*$/i
];

const WORKSPACE_OR_EXECUTION_PATTERNS: readonly RegExp[] = [
  /(?:^|\s)[./~]?[\w-]+(?:\/[\w.-]+)+/,
  /\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|yaml|yml|md|py|go|rs|java|css|html|sql|sh)\b/i,
  /\b(?:fix|implement|add|create|write|edit|modify|update|delete|remove|refactor|rename|debug|test|run|build|compile|lint|typecheck|check|audit|inspect|search|grep|find|read|open|commit|push|merge|install|upgrade|migrate|deploy|benchmark|profile)\b/i,
  /(?:修复|修理|实现|新增|增加|添加|创建|编写|写一个|修改|改动|更新|删除|移除|重构|重命名|调试|测试|运行|执行|编译|构建|检查|排查|审计|查看|读取|搜索|查找|提交|推送|合并|安装|升级|迁移|部署|优化代码|改一下|帮我改|帮我写|帮我查)/
];

const GENERAL_QUESTION_PATTERNS: readonly RegExp[] = [
  /^(?:what|why|how|when|where|which|explain|compare|difference|summarize|translate|define|can\s+you\s+explain)\b/i,
  /^(?:什么是|为什么|怎么|如何|解释|介绍一下|区别|对比|翻译|总结一下|请问)/
];

/**
 * Classifies a user prompt into a routing hint for the planner:
 * - "reply": conversational, identity, greeting, or general Q&A that the planner
 *   should answer directly without spawning workers.
 * - "delegate": actionable repository, coding, debugging, or multi-step work
 *   that benefits from bounded worker tasks.
 */
export function classifyGoalRouting(goal: string): GoalRoutingHint {
  const trimmed = goal.trim();
  if (trimmed.length === 0) {
    return {
      suggestedMode: "reply",
      reason: "Empty or trivial conversational input."
    };
  }

  for (const pattern of DIRECT_GREETING_OR_IDENTITY_PATTERNS) {
    if (pattern.test(trimmed)) {
      return {
        suggestedMode: "reply",
        reason: "Greeting, identity, or capability question best answered directly by the planner."
      };
    }
  }

  const mentionsWorkspaceAction = WORKSPACE_OR_EXECUTION_PATTERNS.some((pattern) =>
    pattern.test(trimmed)
  );
  if (mentionsWorkspaceAction) {
    return {
      suggestedMode: "delegate",
      reason: "Goal references workspace files, code changes, commands, or repository investigation."
    };
  }

  if (
    trimmed.length <= 240 &&
    (GENERAL_QUESTION_PATTERNS.some((pattern) => pattern.test(trimmed)) ||
      /[?？]$/.test(trimmed))
  ) {
    return {
      suggestedMode: "reply",
      reason: "General question without repository modification or tool execution requirements."
    };
  }

  return {
    suggestedMode: "delegate",
    reason: "Non-trivial request that may require workspace inspection or task execution."
  };
}

/**
 * Parses a planner response into a validated TeamPlan, supporting:
 * 1. Canonical TeamPlan JSON (either mode="reply" with directReply or mode="delegate" with tasks)
 * 2. Synonym reply JSON objects (e.g. { reply | answer | response | message })
 * 3. Plain natural-language prose (gracefully treated as a direct reply instead of failing)
 */
export function parsePlannerOutput(text: string, goal: string): TeamPlan {
  try {
    return parseWithSchema(text, teamPlanSchema);
  } catch (schemaError) {
    const jsonValues = extractJsonValues(text);
    for (const value of jsonValues) {
      const normalized = normalizeDirectReplyCandidate(value, goal);
      if (normalized) {
        return teamPlanSchema.parse(normalized);
      }
    }

    // If the planner responded in plain conversational prose without any JSON plan
    // wrapper, treat it as a direct reply rather than throwing a parse failure.
    const trimmed = text.trim();
    const looksLikeBrokenTaskPlan =
      jsonValues.length > 0 ||
      /```(?:json)?[\s\S]*```/i.test(trimmed) ||
      (trimmed.startsWith("{") && trimmed.endsWith("}"));
    if (trimmed.length > 0 && !looksLikeBrokenTaskPlan) {
      return teamPlanSchema.parse({
        version: 1,
        mode: "reply",
        intent: deriveIntent(goal),
        directReply: trimmed,
        tasks: []
      });
    }

    throw schemaError;
  }
}

export class HarnessPlanner implements Planner {
  readonly #options: AgentRuntimeOptions;

  constructor(options: AgentRuntimeOptions) {
    this.#options = options;
  }

  async createPlan(goal: string, context: RunContext): Promise<TeamPlan> {
    const binding = this.#options.bindings.planner;
    const sessionSection = formatSessionContextForPrompt(context);
    const memorySection = formatMemoriesForPrompt(context.memories);
    const routing = classifyGoalRouting(goal);
    const roleCatalog = this.#options.roles?.formatCatalogForPlanner();
    // Prefix-cache-friendly layout (MiniMax Code WindowFreeze principle):
    // 1. Completely immutable static system rules + JSON schemas first (byte-identical across turns)
    // 2. Role catalog, frozen constraint ledger, session summary, and memories
    // 3. Volatile per-turn routing hint and user goal at the very tail
    const prompt = [
      PLANNER_STATIC_PREFIX,
      ...(roleCatalog ? ["", roleCatalog] : []),
      ...(context.ledgerSummary ? ["", context.ledgerSummary] : []),
      ...(sessionSection ? ["", sessionSection] : []),
      ...(memorySection ? ["", memorySection] : []),
      "",
      `Routing hint: suggestedMode="${routing.suggestedMode}" (${routing.reason}). Follow this unless workspace context clearly requires the other mode.`,
      `Goal: ${goal}`
    ].join("\n");

    const streamExtractor = new PlannerReplyStreamExtractor({
      allowSummaryKey: false
    });
    const text = await this.#run(
      binding,
      context.cwd,
      prompt,
      context.signal,
      (chunk) => {
        const delta = streamExtractor.push(chunk);
        if (delta.length > 0) {
          void context.emit({
            type: "planner.output",
            runId: context.runId,
            text: delta
          });
        }
      },
      (update) => {
        forwardToolCallUpdate(update, context.emit, context.runId);
      },
      context,
      "planner:plan"
    );
    const trailing = streamExtractor.flush();
    if (trailing.length > 0) {
      void context.emit({
        type: "planner.output",
        runId: context.runId,
        text: trailing
      });
    }
    return parsePlannerOutput(text, goal);
  }


  async revisePlan(
    goal: string,
    plan: TeamPlan,
    results: TaskResult[],
    context: RunContext
  ): Promise<TeamPlan> {
    const binding = this.#options.bindings.planner;
    const memorySection = formatMemoriesForPrompt(context.memories);
    const roleCatalog = this.#options.roles?.formatCatalogForPlanner();
    const prompt = [
      "You are the ATeam planner (Global Orchestrator). The previous plan did not complete successfully.",
      "Inspect the results, then produce a revised task graph (and optional customRoles) that addresses the failures.",
      "Do not modify files. Return exactly one JSON object inside a ```json fenced block.",
      ...(roleCatalog ? ["", roleCatalog] : []),
      ...(memorySection ? ["", memorySection] : []),
      "",
      `Goal: ${goal}`,
      `Previous plan: ${JSON.stringify(plan, null, 2)}`,
      `Previous results: ${JSON.stringify(results, null, 2)}`,
      "",
      "Required JSON shape:",
      JSON.stringify(
        {
          version: 1,
          intent: "revised intent",
          tasks: [
            {
              id: "t1",
              role: "coder",
              title: "short title",
              instruction: "bounded instruction",
              dependsOn: [],
              workspace: "isolated",
              acceptance: ["observable acceptance criterion"],
              priority: "high"
            }
          ],
          finalization: {
            instruction: "how to combine the results",
            reviewerRequired: false
          }
        },
        null,
        2
      )
    ].join("\n");

    const text = await this.#run(
      binding,
      context.cwd,
      prompt,
      context.signal,
      undefined,
      (update) => {
        forwardToolCallUpdate(update, context.emit, context.runId);
      },
      context,
      "planner:revise"
    );
    return parseWithSchema(text, teamPlanSchema);
  }

  async finalize(
    goal: string,
    plan: TeamPlan,
    results: TaskResult[],
    context: RunContext
  ): Promise<string> {
    const sessionSection = formatSessionContextForPrompt(context);
    const memorySection = formatMemoriesForPrompt(context.memories);
    const prompt = [
      "You are the ATeam planner. Produce a concise final answer for the user.",
      "Use the bounded task reports below. State what was completed, verification evidence, and any remaining risks.",
      "Do not claim work that was not performed. Do not modify files.",
      ...(context.ledgerSummary ? ["", context.ledgerSummary] : []),
      ...(sessionSection ? ["", sessionSection] : []),
      ...(memorySection ? ["", memorySection] : []),
      "",
      `Goal: ${goal}`,
      `Plan intent: ${plan.intent}`,
      `Finalization instruction: ${plan.finalization?.instruction ?? "Summarize the results."}`,
      "",
      "Task reports:",
      formatBoundedTaskReports(results)
    ].join("\n");

    const streamExtractor = new PlannerReplyStreamExtractor({
      allowSummaryKey: true
    });
    const text = await this.#run(
      this.#options.bindings.planner,
      context.cwd,
      prompt,
      context.signal,
      (chunk) => {
        const delta = streamExtractor.push(chunk);
        if (delta.length > 0) {
          void context.emit({
            type: "planner.output",
            runId: context.runId,
            text: delta
          });
        }
      },
      (update) => {
        forwardToolCallUpdate(update, context.emit, context.runId);
      },
      context,
      "planner:finalize"
    );
    const trailing = streamExtractor.flush();
    if (trailing.length > 0) {
      void context.emit({
        type: "planner.output",
        runId: context.runId,
        text: trailing
      });
    }
    return unwrapFinalAnswerText(text);
  }

  async summarizeContext(input: ContextSummarizerInput): Promise<string> {
    const binding = this.#options.bindings.planner;
    const prompt = buildCompactionPrompt(input);
    const signal = input.signal ?? new AbortController().signal;
    const text = await this.#run(binding, input.cwd, prompt, signal);
    return unwrapFinalAnswerText(text);
  }

  async #run(
    binding: RoleBinding,
    cwd: string,
    prompt: string,
    signal: AbortSignal,
    onText?: (text: string) => void,
    onUpdate?: (update: unknown) => void,
    context?: RunContext,
    label?: string
  ): Promise<string> {
    const descriptor = this.#options.resolveHarness(binding.harness);
    const harness = this.#options.provider.create(descriptor, cwd);
    const plannerTemplate = this.#options.roles?.resolve("planner");
    try {
      await harness.initialize();
      const effectivePrompt = binding.prompt
        ? `${binding.prompt}\n\n${prompt}`
        : prompt;
      const options: HarnessPromptOptions = {
        cwd,
        prompt: effectivePrompt,
        signal,
        ...(onText ? { onText } : {}),
        ...(onUpdate ? { onUpdate } : {}),
        ...(plannerTemplate
          ? {
              onPermission: createRolePermissionHandler(
                plannerTemplate,
                this.#options.permissionHandler
              )
            }
          : {})
      };
      applyModelBinding(options, binding);
      const result = plannerTemplate
        ? await runWithRoleToolPolicy(plannerTemplate, () =>
            harness.prompt(options)
          )
        : await harness.prompt(options);
      recordPromptUsage(context, binding, effectivePrompt, result, label ?? "planner");
      return result.text;
    } finally {
      await harness.close();
    }
  }
}

export function buildTaskPrompt(
  task: TaskSpec,
  context: RunContext,
  taskMemories: RunContext["memories"] = context.memories,
  roleTemplate?: RoleTemplate
): string {
  const dependencySection = formatDependencyResultsForPrompt(
    context.dependencyResults
  );
  const memorySection = formatMemoriesForPrompt(taskMemories);
  const peersSection = context.messageBus
    ? context.messageBus.formatPeersContext(task.id)
    : "";
  const inboxSection = context.messageBus
    ? context.messageBus.formatInboxContext(task.id)
    : "";

  const personaLines = roleTemplate?.persona
    ? [
        `You are an ATeam ${task.role}. Work only on the assigned task.`,
        `Role template "${roleTemplate.id}" (${roleTemplate.name}): ${roleTemplate.persona}`
      ]
    : [`You are an ATeam ${task.role}. Work only on the assigned task.`];

  const roleConstraintLines =
    roleTemplate && roleTemplate.constraints.length > 0
      ? [
          "Role constraints:",
          ...roleTemplate.constraints.map((item) => `- ${item}`)
        ]
      : [];

  const toolPolicyLines: string[] = [];
  if (roleTemplate?.allowedTools && roleTemplate.allowedTools.length > 0) {
    toolPolicyLines.push(
      `Allowed tools ONLY: ${roleTemplate.allowedTools.join(", ")}. Do not invoke tools outside this allowlist.`
    );
  }
  if (roleTemplate?.deniedTools && roleTemplate.deniedTools.length > 0) {
    toolPolicyLines.push(
      `Denied tools (strictly forbidden): ${roleTemplate.deniedTools.join(", ")}.`
    );
  }

  const checklistItems =
    roleTemplate && roleTemplate.checklist.length > 0
      ? roleTemplate.checklist
      : DEFAULT_WORKER_CHECKLIST;

  return [
    ...personaLines,
    "Do not ask the user questions. If blocked, return status blocked with a concrete blocker.",
    ...(task.workspace === "readonly" ||
    task.role === "researcher" ||
    roleTemplate?.defaultWorkspace === "readonly"
      ? [
          "This is a read-only research task: prefer static source inspection over running slow/unbounded test suites; if you run any verification command, always wrap it in a short timeout (<= 30s)."
        ]
      : []),
    "Use the provided acceptance criteria as your definition of done.",
    "Return exactly one JSON object inside a ```json fenced block.",
    ...roleConstraintLines,
    ...toolPolicyLines,
    ...(context.p2pMcp && (roleTemplate?.canMessagePeers ?? true)
      ? [
          `Real-time peer MCP tools (team_list_peers, team_send_message, team_read_inbox) are available at ${context.p2pMcp.url} (fallback: PEER_MESSAGE[to=<taskId>]: <message> or PEER_BROADCAST: <message>).`,
          ...(context.p2pMcp.hasSharedBoard
            ? [
                "Mutable Shared Board MCP tools (board_claim, board_update_claim, board_withdraw_claim, board_post_note, board_delete_note, board_query) are available: claim your target files before editing, pull relevant discoveries via board_query, and withdraw/update claims immediately when narrowing or handing off work.",
                "Anti-hotspot convention: when multiple workers need to extend the same module, define a clean plugin/registry/interface boundary first and publish it via board_post_note(kind=\"convention\") so peers add independent files without conflicting on a single central hotspot file."
              ]
            : []),
          ...(context.p2pMcp.hasRecruitment
            ? [
                "Self-Managing Team Mode is enabled (team_list_roles, team_recruit, team_await, team_retire): when you encounter a distinct parallel component or missing dependency, recruit a bounded teammate via team_recruit (optionally synthesizing a customRole) and call team_retire when your sub-problem is done so your claims are withdrawn while your notes remain on the shared board."
              ]
            : [])
        ]
      : []),
    ...(!context.p2pMcp && context.messageBus && (roleTemplate?.canMessagePeers ?? true)
      ? [
          "You can message teammates by emitting PEER_MESSAGE[to=<taskId>]: <message> or PEER_BROADCAST: <message>."
        ]
      : []),
    ...(context.ledgerSummary ? ["", context.ledgerSummary] : []),
    ...(dependencySection ? ["", dependencySection] : []),
    ...(memorySection ? ["", memorySection] : []),
    ...(peersSection ? ["", peersSection] : []),
    ...(inboxSection ? ["", inboxSection] : []),
    "",
    `Task id: ${task.id}`,
    `Title: ${task.title}`,
    `Instruction: ${task.instruction}`,
    `Acceptance criteria:\n${task.acceptance.map((item) => `- ${item}`).join("\n")}`,
    "",
    "Pre-completion self-check (perform in-session before returning status=\"done\"):",
    ...checklistItems.map((item) => `- ${item}`),
    "",
    "Required JSON shape:",
    JSON.stringify(
      {
        taskId: task.id,
        status: "done",
        summary: "what changed or what was learned",
        changedFiles: [],
        artifacts: [],
        tests: [{ command: "command", status: "passed" }],
        blockers: []
      },
      null,
      2
    )
  ].join("\n");
}

export class HarnessTaskExecutor implements TaskExecutor {
  readonly #options: AgentRuntimeOptions;

  constructor(options: AgentRuntimeOptions) {
    this.#options = options;
  }

  async executeTask(
    task: TaskSpec,
    context: RunContext,
    onProgress?: (text: string) => void
  ): Promise<TaskResult> {
    const roleTemplate = this.#options.roles?.resolve(task.role);
    const parentBinding =
      roleTemplate?.extends && roleTemplate.extends !== "planner"
        ? this.#options.bindings.workers[roleTemplate.extends]
        : undefined;
    const baseBinding =
      task.agent !== undefined
        ? { harness: task.agent }
        : (this.#options.bindings.workers[task.role] ??
          parentBinding ??
          this.#options.bindings.defaultWorker);
    const binding: RoleBinding = {
      harness:
        task.agent ?? roleTemplate?.binding?.harness ?? baseBinding.harness,
      ...(roleTemplate?.binding?.model ?? baseBinding.model
        ? { model: roleTemplate?.binding?.model ?? baseBinding.model }
        : {}),
      ...(roleTemplate?.binding?.modelConfigId ?? baseBinding.modelConfigId
        ? {
            modelConfigId:
              roleTemplate?.binding?.modelConfigId ?? baseBinding.modelConfigId
          }
        : {}),
      ...(baseBinding.prompt ? { prompt: baseBinding.prompt } : {})
    };
    const descriptor = this.#options.resolveHarness(binding.harness);
    const harness = this.#options.provider.create(descriptor, context.cwd);

    try {
      await harness.initialize();

      const taskMemories = context.recallMemories
        ? await context
            .recallMemories(`${task.title}\n${task.instruction}`, task.role)
            .catch(() => context.memories ?? [])
        : context.memories;
      const prompt = buildTaskPrompt(task, context, taskMemories, roleTemplate);

      const roleMcpServers = this.#options.roles?.resolveMcpServers(task.role) ?? [];
      const combinedMcpServers: HarnessMcpServer[] = [...roleMcpServers];
      if (
        context.p2pMcp &&
        (roleTemplate?.canMessagePeers ?? true) &&
        !combinedMcpServers.some((server) => server.name === "ateam-p2p")
      ) {
        combinedMcpServers.push({
          type: "http",
          name: "ateam-p2p",
          url: context.p2pMcp.url,
          headers: [
            {
              name: "Authorization",
              value: `Bearer ${context.p2pMcp.token}`
            },
            {
              name: "X-ATeam-Task-Id",
              value: task.id
            }
          ]
        });
      }

      const effectivePrompt = binding.prompt
        ? `${binding.prompt}\n\n${prompt}`
        : prompt;
      const options: HarnessPromptOptions = {
        cwd: context.cwd,
        prompt: effectivePrompt,
        signal: context.signal,
        ...(combinedMcpServers.length > 0
          ? { mcpServers: combinedMcpServers }
          : {}),
        ...(roleTemplate
          ? {
              onPermission: createRolePermissionHandler(
                roleTemplate,
                this.#options.permissionHandler
              )
            }
          : {}),
        onUpdate: (update) => {
          forwardToolCallUpdate(update, context.emit, context.runId, task.id);
        }
      };
      applyModelBinding(options, binding);
      if (onProgress) {
        options.onText = onProgress;
      }
      const output = roleTemplate
        ? await runWithRoleToolPolicy(roleTemplate, () =>
            harness.prompt(options)
          )
        : await harness.prompt(options);
      recordPromptUsage(context, binding, effectivePrompt, output, `worker:${task.role}`);
      return parseTaskResult(task.id, output.text, output.stopReason);
    } finally {
      await harness.close();
    }
  }

  async messageWorker(input: DirectWorkerMessageInput): Promise<string> {
    const binding =
      (input.role !== "planner"
        ? this.#options.bindings.workers[input.role]
        : undefined) ?? this.#options.bindings.defaultWorker;
    const roleTemplate = this.#options.roles?.resolve(input.role);
    const descriptor = this.#options.resolveHarness(binding.harness);
    const harness = this.#options.provider.create(descriptor, input.cwd);
    try {
      await harness.initialize();
      const historyLines = (input.history ?? [])
        .slice(-10)
        .map((entry) => `- [${entry.kind}] ${entry.text.slice(0, 600)}`)
        .join("\n");
      const prompt = [
        `You are the ATeam ${input.role} worker assigned to task ${input.taskId} ("${input.title}").`,
        "The user is messaging you directly in your worker session inside the active task group.",
        "Reply directly, concisely, and helpfully in natural language (same language as the user). Do not wrap your reply in JSON.",
        ...(historyLines ? ["", "Recent worker session trace:", historyLines] : []),
        "",
        `User message: ${input.message}`
      ].join("\n");
      const options: HarnessPromptOptions = {
        cwd: input.cwd,
        prompt: binding.prompt ? `${binding.prompt}\n\n${prompt}` : prompt,
        signal: input.signal,
        ...(input.onText ? { onText: input.onText } : {}),
        ...(roleTemplate
          ? {
              onPermission: createRolePermissionHandler(
                roleTemplate,
                this.#options.permissionHandler
              )
            }
          : {})
      };
      applyModelBinding(options, binding);
      const output = roleTemplate
        ? await runWithRoleToolPolicy(roleTemplate, () =>
            harness.prompt(options)
          )
        : await harness.prompt(options);
      return unwrapFinalAnswerText(output.text);
    } finally {
      await harness.close();
    }
  }

  async observeSession(input: BtwObserveInput): Promise<string> {
    const binding =
      this.#options.bindings.workers.researcher ??
      this.#options.bindings.defaultWorker;
    const observerTemplate = this.#options.roles?.resolve("researcher");
    const descriptor = this.#options.resolveHarness(binding.harness);
    const harness = this.#options.provider.create(descriptor, input.cwd);
    try {
      await harness.initialize();
      const prompt = [
        "You are a read-only ATeam /btw observer worker.",
        "The user asked a side-channel question while the main agent session is active.",
        "Do NOT modify files or run destructive commands. Give a concise, direct observation in the user's language.",
        "",
        "Live session snapshot:",
        input.sessionSummary,
        "",
        `User /btw question: ${input.question}`
      ].join("\n");
      const options: HarnessPromptOptions = {
        cwd: input.cwd,
        prompt: binding.prompt ? `${binding.prompt}\n\n${prompt}` : prompt,
        signal: input.signal,
        ...(input.onText ? { onText: input.onText } : {}),
        ...(observerTemplate
          ? {
              onPermission: createRolePermissionHandler(
                observerTemplate,
                this.#options.permissionHandler
              )
            }
          : {})
      };
      applyModelBinding(options, binding);
      const output = observerTemplate
        ? await runWithRoleToolPolicy(observerTemplate, () =>
            harness.prompt(options)
          )
        : await harness.prompt(options);
      return unwrapFinalAnswerText(output.text);
    } finally {
      await harness.close();
    }
  }
}

export interface DirectWorkerMessageInput {
  readonly taskId: string;
  readonly role: import("../protocol/team.js").AgentRole;
  readonly title: string;
  readonly cwd: string;
  readonly message: string;
  readonly history?: ReadonlyArray<{ kind: string; text: string }>;
  readonly signal: AbortSignal;
  readonly onText?: (chunk: string) => void;
}

export interface BtwObserveInput {
  readonly question: string;
  readonly cwd: string;
  readonly sessionSummary: string;
  readonly signal: AbortSignal;
  readonly onText?: (chunk: string) => void;
}

function forwardToolCallUpdate(
  update: unknown,
  emit: RunContext["emit"],
  runId: string,
  taskId?: string
): void {
  if (!update || typeof update !== "object") return;
  const record = update as Record<string, unknown>;
  const kind = record.sessionUpdate;
  if (kind !== "tool_call" && kind !== "tool_call_update") return;
  const toolCallId =
    typeof record.toolCallId === "string" && record.toolCallId.trim().length > 0
      ? record.toolCallId.trim()
      : "tool-call";
  const status =
    typeof record.status === "string" ? record.status.toLowerCase() : undefined;
  if (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled"
  ) {
    void emit({
      type: "tool.finished",
      runId,
      ...(taskId ? { taskId } : {}),
      toolCallId,
      status
    });
    return;
  }
  const title =
    typeof record.title === "string" && record.title.trim().length > 0
      ? record.title.trim()
      : typeof record.name === "string" && record.name.trim().length > 0
        ? record.name.trim()
        : undefined;
  void emit({
    type: "tool.started",
    runId,
    ...(taskId ? { taskId } : {}),
    toolCallId,
    ...(title ? { title } : {})
  });
}

export class HarnessReviewer implements Reviewer {
  readonly #options: AgentRuntimeOptions;

  constructor(options: AgentRuntimeOptions) {
    this.#options = options;
  }

  async reviewTask(
    task: TaskSpec,
    result: TaskResult,
    context: RunContext
  ): Promise<ReviewResult> {
    const binding = this.#options.bindings.reviewer;
    if (!binding) {
      return {
        taskId: task.id,
        approved: result.status === "done",
        summary: "No reviewer configured; accepted task status.",
        issues: []
      };
    }

    const descriptor = this.#options.resolveHarness(binding.harness);
    const harness = this.#options.provider.create(descriptor, context.cwd);
    const reviewerTemplate = this.#options.roles?.resolve("reviewer");
    try {
      await harness.initialize();
      const reviewMemories = context.recallMemories
        ? await context
            .recallMemories(
              `${task.title}\n${task.acceptance.join("\n")}`,
              "reviewer"
            )
            .catch(() => context.memories ?? [])
        : context.memories;
      const memorySection = formatMemoriesForPrompt(reviewMemories);

      const prompt = [
        "You are the ATeam reviewer. Verify the task result against its acceptance criteria.",
        "Do not modify files. Return exactly one JSON object inside a ```json fenced block.",
        ...(context.ledgerSummary ? ["", context.ledgerSummary] : []),
        ...(memorySection ? ["", memorySection] : []),
        "",
        `Task: ${JSON.stringify(task, null, 2)}`,
        `Result: ${formatBoundedTaskReports([result])}`,
        "",
        "Required JSON shape:",
        JSON.stringify(
          {
            taskId: task.id,
            approved: true,
            summary: "review summary",
            issues: []
          },
          null,
          2
        )
      ].join("\n");

      const effectivePrompt = binding.prompt
        ? `${binding.prompt}\n\n${prompt}`
        : prompt;
      const reviewOptions: HarnessPromptOptions = {
        cwd: context.cwd,
        prompt: effectivePrompt,
        signal: context.signal,
        ...(reviewerTemplate
          ? {
              onPermission: createRolePermissionHandler(
                reviewerTemplate,
                this.#options.permissionHandler
              )
            }
          : {})
      };
      applyModelBinding(reviewOptions, binding);
      const output = reviewerTemplate
        ? await runWithRoleToolPolicy(reviewerTemplate, () =>
            harness.prompt(reviewOptions)
          )
        : await harness.prompt(reviewOptions);
      recordPromptUsage(context, binding, effectivePrompt, output, "reviewer");
      return parseWithSchema(output.text, reviewResultSchema);
    } finally {
      await harness.close();
    }
  }
}

function parseTaskResult(
  taskId: string,
  text: string,
  stopReason: string
): TaskResult {
  if (stopReason === "cancelled") {
    return {
      taskId,
      status: "cancelled",
      summary: text.trim() || "Worker cancelled the task",
      changedFiles: [],
      artifacts: [],
      tests: [],
      blockers: []
    };
  }
  try {
    const parsed = parseWithSchema(text, taskResultSchema);
    return { ...parsed, taskId };
  } catch {
    return {
      taskId,
      status: stopReason === "refusal" ? "blocked" : "failed",
      summary: text.trim(),
      changedFiles: [],
      artifacts: [],
      tests: [],
      blockers: [
        stopReason === "refusal"
          ? "Worker refused or could not complete the task"
          : "Worker returned an invalid structured result"
      ]
    };
  }
}

export const MAX_TASK_REPORT_TOKENS = 4_000;
export const TASK_REPORT_EDGE_TOKENS = 800;

/**
 * Formats worker TaskResults into bounded `<task-report>` blocks (MiniMax Code
 * 4k-token cap + first/last 800-token excerpts) so giant worker dumps never
 * flood the Planner or Reviewer context window.
 */
export function formatBoundedTaskReports(
  results: readonly TaskResult[],
  maxTokensPerTask = MAX_TASK_REPORT_TOKENS,
  edgeTokens = TASK_REPORT_EDGE_TOKENS
): string {
  return results
    .map((result) => {
      const summaryTokens = estimateTokens(result.summary);
      let boundedSummary = result.summary;
      if (summaryTokens > maxTokensPerTask) {
        const head = truncateByTokens(result.summary, edgeTokens);
        const tailCharBudget = Math.max(200, edgeTokens * 3);
        const tailSlice = result.summary.slice(-tailCharBudget);
        const omittedTokens = Math.max(1, summaryTokens - edgeTokens * 2);
        boundedSummary = [
          head,
          `\n... [omitted ~${omittedTokens} tokens; full output stored in task result ${result.taskId}] ...\n`,
          tailSlice
        ].join("");
      }
      const lines = [
        `<task-report id="${result.taskId}" status="${result.status}">`,
        `summary: ${boundedSummary}`,
        ...(result.changedFiles.length > 0
          ? [`changedFiles: ${result.changedFiles.join(", ")}`]
          : []),
        ...(result.artifacts.length > 0
          ? [`artifacts: ${result.artifacts.join(", ")}`]
          : []),
        ...(result.tests.length > 0
          ? [
              `tests: ${result.tests
                .map((t) => `${t.command} [${t.status}]`)
                .join("; ")}`
            ]
          : []),
        ...(result.blockers.length > 0
          ? [`blockers: ${result.blockers.join(" | ")}`]
          : []),
        "</task-report>"
      ];
      return lines.join("\n");
    })
    .join("\n\n");
}

const PLANNER_STATIC_PREFIX = [
  "You are the ATeam planner (Global Orchestrator). You are the only agent that talks to the user.",
  "Do not modify files yourself.",
  "First decide whether this request should be answered directly by you or delegated to worker tasks:",
  '- Use mode "reply" (with "directReply" and "tasks": []) for greetings, identity/capability questions (e.g. "who are you" / "你是谁"), general knowledge/conceptual Q&A, explanations, advice, or simple conversational turns that do NOT require inspecting/modifying workspace files or running commands.',
  '- Use mode "delegate" (with non-empty "tasks") ONLY when the request requires inspecting/modifying repository files, running commands/tests, debugging code, or multi-step execution. Keep the task graph minimal—do not split simple work into unnecessary subtasks.',
  "- For a localized bug fix, issue resolution, or single-module change, emit ONE `coder` task that investigates, implements the fix, and runs targeted verification end-to-end. Do NOT split a single fix into a serial `researcher -> coder -> tester` chain; reserve multi-task DAGs for genuinely independent parallel work or distinct subsystems.",
  "Return exactly one JSON object inside a ```json fenced block.",
  "When delegating, every task must have a unique id, a non-planner role, dependencies, workspace mode and acceptance criteria.",
  "Default roles: worker, coder, researcher, tester, writer, integrator (plus any custom roles listed in Available Agent Roles).",
  "Dynamic Role Synthesis: reuse an existing role whenever sufficient. When a task benefits from specialized domain expertise, strict tool allowlists/denylists, or specific configured MCP servers, you MAY define one or more entries in `customRoles` (extending `worker`, `researcher`, or `reviewer`) and assign those new role ids in `tasks`.",
  "Use readonly workspace for investigation, isolated for parallel writes, shared only for a single serialized writer.",
  "",
  "Required JSON shape (choose ONE of the two modes):",
  "1) Direct reply mode (no workers spawned):",
  JSON.stringify(
    {
      version: 1,
      mode: "reply",
      intent: "short intent",
      directReply: "Clear, helpful natural-language answer for the user (in the user's language).",
      tasks: []
    },
    null,
    2
  ),
  "",
  "2) Delegate mode (spawn workers; `customRoles` is optional):",
  JSON.stringify(
    {
      version: 1,
      mode: "delegate",
      intent: "short intent",
      customRoles: [
        {
          id: "security-auditor",
          extends: "researcher",
          persona: "Specialized role persona when default roles are insufficient",
          constraints: ["optional extra constraint"],
          checklist: ["optional domain verification step"],
          allowedTools: ["read", "search"],
          mcpServers: ["optional-configured-mcp-name"]
        }
      ],
      tasks: [
        {
          id: "t1",
          role: "coder",
          title: "short title",
          instruction: "bounded instruction covering investigation, implementation, and targeted tests",
          dependsOn: [],
          workspace: "isolated",
          acceptance: ["observable acceptance criterion"],
          priority: "high"
        }
      ],
      finalization: {
        instruction: "how to combine the results",
        reviewerRequired: false
      }
    },
    null,
    2
  )
].join("\n");

function applyModelBinding(
  options: HarnessPromptOptions,
  binding: RoleBinding
): void {
  if (binding.model !== undefined) options.model = binding.model;
  if (binding.modelConfigId !== undefined) {
    options.modelConfigId = binding.modelConfigId;
  }
}

function recordPromptUsage(
  context: RunContext | undefined,
  binding: RoleBinding,
  prompt: string,
  result: HarnessPromptResult,
  label: string
): void {
  if (!context?.recordUsage) return;
  context.recordUsage({
    ...result.usage,
    ...(binding.model ? { model: binding.model } : {}),
    promptText: prompt,
    responseText: result.text,
    label
  });
}

function deriveIntent(goal: string): string {
  const cleaned = goal.replace(/\s+/g, " ").trim();
  return cleaned.length > 0 ? cleaned.slice(0, 100) : "respond to user";
}

function normalizeDirectReplyCandidate(
  value: unknown,
  goal: string
): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const obj = value as Record<string, unknown>;
  const tasks = Array.isArray(obj.tasks) ? obj.tasks : [];
  if (tasks.length > 0) return null;

  const replyText =
    firstNonEmptyString(
      obj.directReply,
      obj.reply,
      obj.answer,
      obj.response,
      obj.message
    ) ?? null;
  if (!replyText) return null;

  return {
    version: 1,
    mode: "reply",
    intent:
      typeof obj.intent === "string" && obj.intent.trim().length > 0
        ? obj.intent.trim()
        : deriveIntent(goal),
    directReply: replyText,
    tasks: []
  };
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

/**
 * If a planner model accidentally wraps its final user-facing answer in a pure
 * JSON object (e.g. `{ "summary": "..." }`), extract the human-readable text so
 * raw protocol JSON never leaks into the chat transcript.
 */
export function normalizeEscapedNewlines(text: string): string {
  if (!text.includes("\\n") && !text.includes("\\t") && !text.includes("\\r")) {
    return text;
  }
  // If the text already has genuine multiline structure and few literal \n escapes
  // (e.g. a code example explaining `\n`), leave it alone. Only unescape when the
  // model emitted double-escaped JSON newlines (no real newlines or dense `\n`).
  const realNewlines = (text.match(/\n/g) ?? []).length;
  const escapedNewlines = (text.match(/\\n/g) ?? []).length;
  if (escapedNewlines === 0) return text;
  if (realNewlines > 0 && escapedNewlines < realNewlines) {
    return text;
  }
  return text
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, "  ");
}

export function unwrapFinalAnswerText(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) return "";
  const strippedFence = trimmed.replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1").trim();
  if (!strippedFence.startsWith("{") || !strippedFence.endsWith("}")) {
    return normalizeEscapedNewlines(trimmed);
  }
  try {
    const parsed = JSON.parse(strippedFence) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      const extracted = firstNonEmptyString(
        rec.directReply,
        rec.reply,
        rec.answer,
        rec.response,
        rec.summary,
        rec.message
      );
      if (extracted) return normalizeEscapedNewlines(extracted);
    }
  } catch {
    // Keep original text if not pure JSON.
  }
  return normalizeEscapedNewlines(trimmed);
}

/**
 * Incrementally extracts human-readable planner reply tokens from a live model
 * stream. Supports both plain prose (streamed from the very first token) and
 * structured JSON replies (`{ "mode": "reply", "directReply": "..." }`), while
 * silently suppressing internal task-graph JSON (`mode: "delegate"`).
 */
export class PlannerReplyStreamExtractor {
  #mode: "detect" | "plain" | "json-scan" | "json-string" | "done" = "detect";
  #buffer = "";
  #scanPos = 0;
  readonly #keyPattern: RegExp;
  readonly #suppressDelegate: boolean;

  constructor(options: { allowSummaryKey?: boolean } = {}) {
    this.#suppressDelegate = !options.allowSummaryKey;
    this.#keyPattern = options.allowSummaryKey
      ? /"(?:directReply|reply|answer|response|summary|message)"\s*:\s*"/
      : /"(?:directReply|reply|answer|response)"\s*:\s*"/;
  }

  flush(): string {
    if (this.#mode === "detect" && this.#buffer.length > 0) {
      const trimmedStart = this.#buffer.trimStart();
      if (
        !trimmedStart.startsWith("{") &&
        !/^```(?:json)?\s*\{/i.test(trimmedStart)
      ) {
        this.#mode = "done";
        const out = this.#buffer;
        this.#buffer = "";
        return out;
      }
    }
    return "";
  }

  push(chunk: string): string {
    if (chunk.length === 0 || this.#mode === "done") return "";
    if (this.#mode === "plain") return chunk;

    this.#buffer += chunk;

    if (this.#mode === "detect") {
      const trimmedStart = this.#buffer.trimStart();
      if (trimmedStart.length === 0) return "";
      if (trimmedStart.startsWith("{")) {
        this.#mode = "json-scan";
      } else if (trimmedStart.startsWith("`")) {
        // Wait until we can distinguish a JSON code fence (```json / ```{)
        // from normal prose/code markdown.
        if (/^```(?:json)?\s*\{/i.test(trimmedStart)) {
          this.#mode = "json-scan";
        } else if (
          trimmedStart.length >= 16 ||
          (/\n\s*\S/.test(trimmedStart) && !/^```(?:json)?\s*\{/i.test(trimmedStart))
        ) {
          this.#mode = "plain";
          const out = this.#buffer;
          this.#buffer = "";
          return out;
        } else {
          return "";
        }
      } else {
        this.#mode = "plain";
        const out = this.#buffer;
        this.#buffer = "";
        return out;
      }
    }

    if (this.#mode === "json-scan") {
      if (this.#suppressDelegate && /"mode"\s*:\s*"delegate"/i.test(this.#buffer)) {
        this.#mode = "done";
        return "";
      }
      const match = this.#keyPattern.exec(this.#buffer);
      if (!match) return "";
      this.#scanPos = match.index + match[0].length;
      this.#mode = "json-string";
    }

    if (this.#mode === "json-string") {
      return this.#drainJsonString();
    }

    return "";
  }

  #drainJsonString(): string {
    let out = "";
    const buf = this.#buffer;
    while (this.#scanPos < buf.length) {
      const ch = buf[this.#scanPos];
      if (ch === '"') {
        this.#scanPos += 1;
        this.#mode = "done";
        break;
      }
      if (ch === "\\") {
        if (this.#scanPos + 1 >= buf.length) {
          // Wait for the rest of the escape sequence in the next chunk.
          break;
        }
        const next = buf[this.#scanPos + 1];
        if (next === "u") {
          if (this.#scanPos + 6 > buf.length) {
            // Wait for all 4 hex digits of \uXXXX.
            break;
          }
          const hex = buf.slice(this.#scanPos + 2, this.#scanPos + 6);
          const code = Number.parseInt(hex, 16);
          out += Number.isNaN(code) ? hex : String.fromCharCode(code);
          this.#scanPos += 6;
          continue;
        }
        switch (next) {
          case "n":
            out += "\n";
            break;
          case "r":
            out += "\r";
            break;
          case "t":
            out += "\t";
            break;
          case "b":
            out += "\b";
            break;
          case "f":
            out += "\f";
            break;
          default:
            out += next ?? "";
            break;
        }
        this.#scanPos += 2;
        continue;
      }
      out += ch;
      this.#scanPos += 1;
    }
    return out;
  }
}
