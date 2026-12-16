import { describe, expect, it, vi } from "vitest";
import {
  PlannerReplyStreamExtractor,
  classifyGoalRouting,
  parsePlannerOutput,
  unwrapFinalAnswerText
} from "../../src/orchestrator/agents.js";
import { Orchestrator } from "../../src/orchestrator/orchestrator.js";
import type { Planner, Reviewer, TaskExecutor } from "../../src/orchestrator/contracts.js";
import type { OrchestratorEvent } from "../../src/protocol/events.js";
import type {
  TaskResult,
  TaskSpec,
  TeamPlan
} from "../../src/protocol/team.js";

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

function failed(taskId: string): TaskResult {
  return {
    taskId,
    status: "failed",
    summary: `${taskId} failed`,
    changedFiles: [],
    artifacts: [],
    tests: [],
    blockers: ["failure"]
  };
}

function plan(tasks: TaskSpec[]): TeamPlan {
  return {
    version: 1,
    intent: "test goal",
    tasks,
    finalization: {
      instruction: "finish",
      reviewerRequired: true
    }
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("Orchestrator", () => {
  it("retries failed tasks, reviews successful work, and finalizes", async () => {
    const events: OrchestratorEvent[] = [];
    const createPlan = vi.fn(async () => plan([task("a"), task("b", ["a"])]));
    const revisePlan = vi.fn();
    const finalize = vi.fn(async () => "all work completed");
    const planner: Planner = { createPlan, revisePlan, finalize };

    let attempts = 0;
    const executor: TaskExecutor = {
      executeTask: vi.fn(async (current, _context, onProgress) => {
        attempts += 1;
        onProgress?.(`starting ${current.id}`);
        return attempts === 1 ? failed(current.id) : done(current.id);
      })
    };
    const reviewer: Reviewer = {
      reviewTask: vi.fn(async (current) => ({
        taskId: current.id,
        approved: true,
        summary: "looks good",
        issues: []
      }))
    };

    const orchestrator = new Orchestrator({
      planner,
      executor,
      reviewer,
      events: {
        emit: (event) => {
          events.push(event);
        }
      },
      maxRetries: 1
    });

    const result = await orchestrator.run("test goal", "/tmp/project");

    expect(result.status).toBe("completed");
    expect(result.summary).toBe("all work completed");
    expect(attempts).toBe(3);
    expect(reviewer.reviewTask).toHaveBeenCalledTimes(2);
    expect(finalize).toHaveBeenCalledOnce();
    expect(revisePlan).not.toHaveBeenCalled();

    const eventTypes = events.map((event) => event.type);
    expect(eventTypes).toContain("run.started");
    expect(eventTypes).toContain("run.status");
    expect(eventTypes).toContain("plan.created");
    expect(eventTypes).toContain("task.started");
    expect(eventTypes).toContain("task.output");
    expect(eventTypes).toContain("task.finished");
    expect(eventTypes).toContain("review.finished");
    expect(eventTypes).toContain("run.finished");
  });

  it("revises the plan after failed results and executes the revision", async () => {
    const firstPlan = plan([task("a")]);
    const revisedPlan = plan([task("b")]);
    const createPlan = vi.fn(async () => firstPlan);
    const revisePlan = vi.fn(async () => revisedPlan);
    const finalize = vi.fn(async () => "revised work completed");
    const planner: Planner = { createPlan, revisePlan, finalize };
    const executor: TaskExecutor = {
      executeTask: vi.fn(async (current) =>
        current.id === "a" ? failed(current.id) : done(current.id)
      )
    };

    const orchestrator = new Orchestrator({
      planner,
      executor,
      events: { emit: () => undefined },
      maxRetries: 0
    });

    const result = await orchestrator.run("test goal", "/tmp/project");

    expect(result.status).toBe("completed");
    expect(revisePlan).toHaveBeenCalledOnce();
    expect(executor.executeTask).toHaveBeenCalledTimes(2);
    expect(result.plan).toEqual(revisedPlan);
  });

  it("supports cancellation through Orchestrator.run options", async () => {
    const abort = new AbortController();
    const started = vi.fn();
    const createPlan = vi.fn(async () => plan([task("a")]));
    const planner: Planner = { createPlan };
    const executor: TaskExecutor = {
      executeTask: vi.fn(async (current, context) => {
        started();
        return new Promise<TaskResult>((_resolve, reject) => {
          context.signal.addEventListener(
            "abort",
            () => reject(new Error("aborted")),
            { once: true }
          );
        });
      })
    };

    const orchestrator = new Orchestrator({
      planner,
      executor,
      events: { emit: () => undefined },
      maxRetries: 3
    });

    const running = orchestrator.run("test goal", "/tmp/project", {
      signal: abort.signal
    });
    await waitFor(() => started.mock.calls.length > 0);
    abort.abort(new Error("user cancelled"));

    const result = await running;
    expect(result.status).toBe("cancelled");
    expect(result.results).toEqual([
      expect.objectContaining({ taskId: "a", status: "cancelled" })
    ]);
  });

  it("returns failed without executing an invalid dependency graph", async () => {
    const events: OrchestratorEvent[] = [];
    const executor: TaskExecutor = {
      executeTask: vi.fn(async (current) => done(current.id))
    };
    const planner: Planner = {
      createPlan: async () => plan([task("a", ["missing"])])
    };

    const orchestrator = new Orchestrator({
      planner,
      executor,
      events: {
        emit: (event) => {
          events.push(event);
        }
      }
    });

    const result = await orchestrator.run("test goal", "/tmp/project");

    expect(result.status).toBe("failed");
    expect(executor.executeTask).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === "run.error")).toBe(true);
    expect(events.filter((event) => event.type === "run.error")).toHaveLength(1);
  });

  it("answers conversational prompts directly via planner without spawning workers", async () => {
    const events: OrchestratorEvent[] = [];
    const executor: TaskExecutor = {
      executeTask: vi.fn(async (current) => done(current.id))
    };
    const reviewer: Reviewer = {
      reviewTask: vi.fn(async (current) => ({
        taskId: current.id,
        approved: true,
        summary: "ok",
        issues: []
      }))
    };
    const finalize = vi.fn(async () => "should not finalize");
    const planner: Planner = {
      createPlan: vi.fn(async () => ({
        version: 1 as const,
        mode: "reply" as const,
        intent: "introduce planner",
        directReply: "我是 ATeam 的规划与协作助手，可以直接回答你的问题或拆解任务协作完成开发。",
        tasks: []
      })),
      finalize
    };

    const orchestrator = new Orchestrator({
      planner,
      executor,
      reviewer,
      events: {
        emit: (event) => {
          events.push(event);
        }
      }
    });

    const result = await orchestrator.run("你是谁？", "/tmp/project");

    expect(result.status).toBe("completed");
    expect(result.summary).toContain("ATeam");
    expect(result.results).toEqual([]);
    expect(executor.executeTask).not.toHaveBeenCalled();
    expect(reviewer.reviewTask).not.toHaveBeenCalled();
    expect(finalize).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === "plan.created")).toBe(false);
    expect(events.some((event) => event.type === "run.finished")).toBe(true);
  });

  it("classifies conversational vs workspace goals and parses planner reply outputs", () => {
    expect(classifyGoalRouting("你是谁").suggestedMode).toBe("reply");
    expect(classifyGoalRouting("你是谁？").suggestedMode).toBe("reply");
    expect(classifyGoalRouting("who are you?").suggestedMode).toBe("reply");
    expect(classifyGoalRouting("你好").suggestedMode).toBe("reply");
    expect(classifyGoalRouting("什么是 ACP 协议？").suggestedMode).toBe("reply");

    expect(classifyGoalRouting("修复 src/tui/app.tsx 的滚动问题").suggestedMode).toBe("delegate");
    expect(classifyGoalRouting("Add unit tests for parser.ts").suggestedMode).toBe("delegate");
    expect(classifyGoalRouting("检查项目有没有 bug").suggestedMode).toBe("delegate");

    // Canonical direct reply JSON
    const canonical = parsePlannerOutput(
      '```json\n{"version":1,"mode":"reply","intent":"identity","directReply":"我是 ATeam 助手","tasks":[]}\n```',
      "你是谁"
    );
    expect(canonical.mode).toBe("reply");
    expect(canonical.directReply).toBe("我是 ATeam 助手");
    expect(canonical.tasks).toEqual([]);

    // Plain natural-language prose fallback
    const prose = parsePlannerOutput("我是 ATeam 规划助手，可以直接回答问题。", "你是谁");
    expect(prose.mode).toBe("reply");
    expect(prose.directReply).toBe("我是 ATeam 规划助手，可以直接回答问题。");

    // Broken JSON plan without directReply still throws
    expect(() =>
      parsePlannerOutput('```json\n{"version":1,"tasks":[]}\n```', "修复 bug")
    ).toThrow();

    // Accidental pure-JSON final answer unwrapping
    expect(
      unwrapFinalAnswerText('```json\n{"summary":"All checks passed."}\n```')
    ).toBe("All checks passed.");
    expect(unwrapFinalAnswerText("Normal answer text.")).toBe("Normal answer text.");
  });

  it("streams plain prose and directReply JSON tokens incrementally while hiding delegate task JSON", () => {
    // 1. Plain natural-language prose streams from the first token.
    const plain = new PlannerReplyStreamExtractor();
    expect(plain.push("你好，")).toBe("你好，");
    expect(plain.push("我是 ATeam。")).toBe("我是 ATeam。");

    // 2. Fenced JSON directReply streams decoded content across split escapes & unicode.
    const directJson = new PlannerReplyStreamExtractor();
    const jsonChunks = [
      "```json\n",
      '{"version":1,"mode":"reply","intent":"greet","directRe',
      'ply":"Hello\\',
      'n\\"ATeam\\" \\u4f60',
      '\\u597d","tasks":[]}\n```'
    ];
    const emitted: string[] = [];
    for (const chunk of jsonChunks) {
      const delta = directJson.push(chunk);
      if (delta.length > 0) emitted.push(delta);
    }
    expect(emitted.length).toBeGreaterThanOrEqual(2);
    expect(emitted.join("")).toBe('Hello\n"ATeam" 你好');

    // 3. Delegate plan JSON never leaks internal tasks JSON into the stream.
    const delegateJson = new PlannerReplyStreamExtractor();
    const delegateChunks = [
      "```json\n",
      '{"version":1,"mode":"delegate","intent":"fix bug","tasks":[{"id":"t1","role":"coder","title":"Fix"}]}',
      "\n```"
    ];
    const delegateEmitted = delegateChunks.map((c) => delegateJson.push(c)).join("");
    expect(delegateEmitted).toBe("");
  });

  it("emits review.started and injects reviewer rejection issues into retry instructions", async () => {
    const events: OrchestratorEvent[] = [];
    const seenInstructions: string[] = [];
    let attempt = 0;

    const planner: Planner = {
      createPlan: vi.fn(async () => ({
        version: 1 as const,
        mode: "delegate" as const,
        intent: "research pipeline",
        tasks: [
          {
            id: "t1",
            role: "researcher" as const,
            title: "Inspect pipeline",
            instruction: "Analyze the repository symbols",
            dependsOn: [],
            workspace: "readonly" as const,
            acceptance: ["Accurate file paths"],
            priority: "high" as const
          }
        ]
      }))
    };

    const executor: TaskExecutor = {
      executeTask: vi.fn(async (task) => {
        attempt += 1;
        seenInstructions.push(task.instruction);
        return {
          taskId: task.id,
          status: "done" as const,
          summary: attempt === 1 ? "First draft" : "Fixed symbols",
          changedFiles: [],
          artifacts: [],
          tests: [],
          blockers: []
        };
      })
    };

    let reviewCalls = 0;
    const reviewer: Reviewer = {
      reviewTask: vi.fn(async (task) => {
        reviewCalls += 1;
        if (reviewCalls === 1) {
          return {
            taskId: task.id,
            approved: false,
            summary: "Two symbol mismatches found",
            issues: ["HSandboxClient uses read_text, not read", "Class is StepMatcher"]
          };
        }
        return {
          taskId: task.id,
          approved: true,
          summary: "All symbols verified",
          issues: []
        };
      })
    };

    const orchestrator = new Orchestrator({
      planner,
      executor,
      reviewer,
      maxRetries: 2,
      events: { emit: (event) => { events.push(event); } }
    });

    const result = await orchestrator.run("Inspect pipeline", "/tmp/project");
    expect(result.status).toBe("completed");
    expect(seenInstructions).toHaveLength(2);
    expect(seenInstructions[1]).toContain("[Retry 1/2]");
    expect(seenInstructions[1]).toContain("HSandboxClient uses read_text, not read");
    expect(seenInstructions[1]).toContain("Class is StepMatcher");
    expect(events.filter((e) => e.type === "review.started")).toHaveLength(2);
    expect(
      events.some(
        (e) =>
          e.type === "review.finished" &&
          !e.approved &&
          e.issues?.includes("Class is StepMatcher")
      )
    ).toBe(true);
  });

  it("skips reviewer on intermediate read-only researcher tasks that feed downstream coder tasks", async () => {
    const events: OrchestratorEvent[] = [];
    const reviewedTaskIds: string[] = [];

    const orchestrator = new Orchestrator({
      planner: {
        async createPlan() {
          return {
            version: 1,
            intent: "investigate then fix",
            tasks: [
              {
                id: "t1",
                role: "researcher",
                title: "Investigate bug",
                instruction: "Inspect code",
                dependsOn: [],
                workspace: "readonly",
                acceptance: ["root cause found"],
                priority: "high"
              },
              {
                id: "t2",
                role: "coder",
                title: "Apply fix",
                instruction: "Fix bug",
                dependsOn: ["t1"],
                workspace: "shared",
                acceptance: ["tests pass"],
                priority: "high"
              }
            ]
          };
        },
        async finalize() {
          return "done";
        }
      },
      executor: {
        async executeTask(task) {
          return {
            taskId: task.id,
            status: "done",
            summary: `completed ${task.id}`,
            changedFiles: task.id === "t2" ? ["src/fix.ts"] : [],
            artifacts: [],
            tests: [],
            blockers: []
          };
        }
      },
      reviewer: {
        async reviewTask(task) {
          reviewedTaskIds.push(task.id);
          return {
            taskId: task.id,
            approved: true,
            summary: "approved",
            issues: []
          };
        }
      },
      events: {
        emit(event) {
          events.push(event);
        }
      },
      maxRetries: 0
    });

    const result = await orchestrator.run("fix bug", "/tmp");
    expect(result.status).toBe("completed");
    expect(reviewedTaskIds).toEqual(["t2"]);
    expect(events.filter((e) => e.type === "review.finished")).toHaveLength(1);
  });
});
