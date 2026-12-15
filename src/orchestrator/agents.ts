import type {
  Harness,
  HarnessDescriptor,
  HarnessPromptOptions
} from "../adapters/types.js";
import {
  formatDependencyResultsForPrompt,
  formatMemoriesForPrompt
} from "../memory/manager.js";
import { parseWithSchema } from "../protocol/parse.js";
import { formatSessionContextForPrompt } from "../session/manager.js";
import type {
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
    const prompt = [
      "You are the ATeam planner. You are the only agent that talks to the user.",
      "Do not modify files. Inspect the workspace when useful, then decompose the goal.",
      "Return exactly one JSON object inside a ```json fenced block.",
      "Every task must have a unique id, a non-planner role, dependencies, workspace mode and acceptance criteria.",
      "Allowed roles: worker, coder, researcher, tester, writer, integrator.",
      "Use readonly workspace for investigation, isolated for parallel writes, shared only for a single serialized writer.",
      ...(sessionSection ? ["", sessionSection] : []),
      ...(memorySection ? ["", memorySection] : []),
      "",
      `Goal: ${goal}`,
      "",
      "Required JSON shape:",
      JSON.stringify(
        {
          version: 1,
          intent: "short intent",
          tasks: [
            {
              id: "t1",
              role: "researcher",
              title: "short title",
              instruction: "bounded instruction",
              dependsOn: [],
              workspace: "readonly",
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

    const text = await this.#run(binding, context.cwd, prompt, context.signal);
    return parseWithSchema(text, teamPlanSchema);
  }


  async revisePlan(
    goal: string,
    plan: TeamPlan,
    results: TaskResult[],
    context: RunContext
  ): Promise<TeamPlan> {
    const binding = this.#options.bindings.planner;
    const memorySection = formatMemoriesForPrompt(context.memories);
    const prompt = [
      "You are the ATeam planner. The previous plan did not complete successfully.",
      "Inspect the results, then produce a revised task graph that addresses the failures.",
      "Do not modify files. Return exactly one JSON object inside a ```json fenced block.",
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

    const text = await this.#run(binding, context.cwd, prompt, context.signal);
    return parseWithSchema(text, teamPlanSchema);
  }

  async finalize(
    goal: string,
    plan: TeamPlan,
    results: TaskResult[],
    context: RunContext
  ): Promise<string> {
    if (!this.#options.bindings.planner) {
      return summarizeResults(results);
    }

    const sessionSection = formatSessionContextForPrompt(context);
    const memorySection = formatMemoriesForPrompt(context.memories);
    const prompt = [
      "You are the ATeam planner. Produce a concise final answer for the user.",
      "Use the task results below. State what was completed, verification evidence, and any remaining risks.",
      "Do not claim work that was not performed. Do not modify files.",
      ...(sessionSection ? ["", sessionSection] : []),
      ...(memorySection ? ["", memorySection] : []),
      "",
      `Goal: ${goal}`,
      `Plan intent: ${plan.intent}`,
      `Finalization instruction: ${plan.finalization?.instruction ?? "Summarize the results."}`,
      "",
      "Results:",
      JSON.stringify(results, null, 2)
    ].join("\n");

    return this.#run(
      this.#options.bindings.planner,
      context.cwd,
      prompt,
      context.signal
    );
  }

  async #run(
    binding: RoleBinding,
    cwd: string,
    prompt: string,
    signal: AbortSignal
  ): Promise<string> {
    const descriptor = this.#options.resolveHarness(binding.harness);
    const harness = this.#options.provider.create(descriptor, cwd);
    await harness.initialize();
    try {
      const options: HarnessPromptOptions = {
        cwd,
        prompt: binding.prompt ? `${binding.prompt}\n\n${prompt}` : prompt,
        signal
      };
      applyModelBinding(options, binding);
      const result = await harness.prompt(options);
      return result.text;
    } finally {
      await harness.close();
    }
  }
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
    const binding =
      task.agent !== undefined
        ? { harness: task.agent }
        : (this.#options.bindings.workers[task.role] ??
          this.#options.bindings.defaultWorker);
    const descriptor = this.#options.resolveHarness(binding.harness);
    const harness = this.#options.provider.create(descriptor, context.cwd);
    await harness.initialize();

    const taskMemories = context.recallMemories
      ? await context
          .recallMemories(`${task.title}\n${task.instruction}`, task.role)
          .catch(() => context.memories ?? [])
      : context.memories;
    const dependencySection = formatDependencyResultsForPrompt(
      context.dependencyResults
    );
    const memorySection = formatMemoriesForPrompt(taskMemories);

    const prompt = [
      `You are an ATeam ${task.role}. Work only on the assigned task.`,
      "Do not ask the user questions. If blocked, return status blocked with a concrete blocker.",
      "Use the provided acceptance criteria as your definition of done.",
      "Return exactly one JSON object inside a ```json fenced block.",
      ...(dependencySection ? ["", dependencySection] : []),
      ...(memorySection ? ["", memorySection] : []),
      "",
      `Task id: ${task.id}`,
      `Title: ${task.title}`,
      `Instruction: ${task.instruction}`,
      `Acceptance criteria:\n${task.acceptance.map((item) => `- ${item}`).join("\n")}`,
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

    try {
      const options: HarnessPromptOptions = {
        cwd: context.cwd,
        prompt: binding.prompt ? `${binding.prompt}\n\n${prompt}` : prompt,
        signal: context.signal
      };
      applyModelBinding(options, binding);
      if (onProgress) {
        options.onText = onProgress;
      }
      const output = await harness.prompt(options);
      return parseTaskResult(task.id, output.text, output.stopReason);
    } finally {
      await harness.close();
    }
  }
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
      ...(memorySection ? ["", memorySection] : []),
      "",
      `Task: ${JSON.stringify(task, null, 2)}`,
      `Result: ${JSON.stringify(result, null, 2)}`,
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

    try {
      const reviewOptions: HarnessPromptOptions = {
        cwd: context.cwd,
        prompt: binding.prompt ? `${binding.prompt}\n\n${prompt}` : prompt,
        signal: context.signal
      };
      applyModelBinding(reviewOptions, binding);
      const output = await harness.prompt(reviewOptions);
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

function summarizeResults(results: TaskResult[]): string {
  return results
    .map((result) => `${result.taskId}: ${result.status} - ${result.summary}`)
    .join("\n");
}

function applyModelBinding(
  options: HarnessPromptOptions,
  binding: RoleBinding
): void {
  if (binding.model !== undefined) options.model = binding.model;
  if (binding.modelConfigId !== undefined) {
    options.modelConfigId = binding.modelConfigId;
  }
}
