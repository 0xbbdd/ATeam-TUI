import { describe, expect, it } from "vitest";
import type {
  Harness,
  HarnessDescriptor,
  HarnessPromptOptions,
  HarnessPromptResult
} from "../../src/adapters/types.js";
import {
  HarnessTaskExecutor,
  type AgentRuntimeOptions
} from "../../src/orchestrator/agents.js";
import type { RunContext } from "../../src/orchestrator/contracts.js";
import type { TaskSpec } from "../../src/protocol/team.js";

function descriptor(): HarnessDescriptor {
  return {
    id: "stub",
    name: "Stub",
    command: "stub",
    args: [],
    roles: ["worker", "coder", "planner", "reviewer"],
    protocol: "acp-v1"
  };
}

class StubHarness implements Harness {
  readonly descriptor = descriptor();

  async initialize(): Promise<void> {}

  async prompt(_options: HarnessPromptOptions): Promise<HarnessPromptResult> {
    return {
      text: "I could not complete the task",
      sessionId: "session",
      stopReason: "end_turn"
    };
  }

  async cancel(): Promise<void> {}
  async close(): Promise<void> {}
}

describe("HarnessTaskExecutor", () => {
  it("fails when a worker does not return the structured result contract", async () => {
    const options: AgentRuntimeOptions = {
      provider: { create: () => new StubHarness() },
      bindings: {
        planner: { harness: "stub" },
        workers: { coder: { harness: "stub" } },
        defaultWorker: { harness: "stub" }
      },
      resolveHarness: () => descriptor()
    };
    const task: TaskSpec = {
      id: "t1",
      role: "coder",
      title: "Implement",
      instruction: "Implement the task",
      dependsOn: [],
      workspace: "readonly",
      acceptance: ["done"],
      priority: "high"
    };
    const context: RunContext = {
      runId: "run",
      goal: "goal",
      cwd: "/workspace",
      signal: new AbortController().signal,
      emit: async () => undefined,
      now: () => new Date()
    };

    const result = await new HarnessTaskExecutor(options).executeTask(task, context);
    expect(result.status).toBe("failed");
    expect(result.blockers[0]).toContain("invalid structured result");
  });
});
