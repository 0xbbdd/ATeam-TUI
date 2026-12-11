import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import type { AcpPermissionRequest } from "../../src/acp/permission.js";
import { ATeamApp, createTuiStore, type TuiRunGoal } from "../../src/tui/index.js";

afterEach(() => {
  cleanup();
});

async function waitFor(
  assertion: () => void,
  timeoutMs = 1_000
): Promise<void> {
  const started = Date.now();
  let lastError: unknown;
  while (Date.now() - started < timeoutMs) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw lastError;
}

function frame(instance: ReturnType<typeof render>): string {
  return instance.lastFrame() ?? "";
}

function permissionRequest(): AcpPermissionRequest {
  return {
    sessionId: "session-1",
    toolCall: {
      toolCallId: "tool-1",
      title: "Write generated file",
      kind: "edit",
      locations: [{ path: "/repo/generated.ts", line: 1 }]
    },
    options: [
      { optionId: "allow", name: "Allow once", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" }
    ]
  };
}

describe("ATeam TUI", () => {
  it("renders the header, transcript, task graph, workers and composer", () => {
    const store = createTuiStore({
      cwd: "/work/ateam",
      plannerHarness: "codex",
      protocolVersion: "acp-v2"
    });
    const app = render(<ATeamApp store={store} runGoal={async () => ({ status: "completed", summary: "" })} />);

    expect(frame(app)).toContain("ATeam");
    expect(frame(app)).toContain("cwd: /work/ateam");
    expect(frame(app)).toContain("planner: codex");
    expect(frame(app)).toContain("protocol: ACP v2");
    expect(frame(app)).toContain("Task graph");
    expect(frame(app)).toContain("Workers");
    expect(frame(app)).toContain("planner ›");
    expect(frame(app)).toContain("Enter send");
  });

  it("renders planner tasks and worker output from the event bus", async () => {
    const store = createTuiStore({ cwd: "/work/ateam" });
    const app = render(<ATeamApp store={store} runGoal={async () => ({ status: "completed", summary: "" })} />);

    await store.events.emit({
      type: "plan.created",
      runId: "run-1",
      tasks: [
        {
          id: "task-1",
          role: "coder",
          title: "ACP adapter",
          instruction: "Implement the adapter",
          dependsOn: [],
          workspace: "isolated",
          acceptance: ["compiles"],
          priority: "high"
        }
      ]
    });
    await store.events.emit({
      type: "task.output",
      runId: "run-1",
      taskId: "task-1",
      text: "Editing client-harness.ts"
    });

    await waitFor(() => {
      expect(frame(app)).toContain("ACP adapter");
      expect(frame(app)).toContain("Editing client-harness.ts");
    });
  });

  it("submits a goal to the planner and renders its result", async () => {
    const store = createTuiStore({ cwd: "/work/ateam" });
    const runGoal = vi.fn<TuiRunGoal>(async (goal) => ({
      status: "completed",
      summary: `Finished: ${goal}`
    }));
    const app = render(<ATeamApp store={store} runGoal={runGoal} />);
    await new Promise((resolve) => setTimeout(resolve, 20));

    app.stdin.write("Implement login");
    app.stdin.write("\r");

    await waitFor(() => {
      expect(runGoal).toHaveBeenCalledTimes(1);
      expect(frame(app)).toContain("Finished: Implement login");
    });

    expect(runGoal.mock.calls[0]?.[0]).toBe("Implement login");
    expect(runGoal.mock.calls[0]?.[1]).toBeInstanceOf(AbortSignal);
    expect(store.getSnapshot().busy).toBe(false);
    expect(store.getSnapshot().runStatus).toBe("completed");
  });

  it("handles /help and /status slash commands", async () => {
    const store = createTuiStore({ cwd: "/work/ateam" });
    const app = render(<ATeamApp store={store} runGoal={async () => ({ status: "completed", summary: "" })} />);
    await new Promise((resolve) => setTimeout(resolve, 20));

    app.stdin.write("/help");
    app.stdin.write("\r");
    await waitFor(() => expect(frame(app)).toContain("Ctrl+J inserts a newline"));

    app.stdin.write("/status");
    app.stdin.write("\r");
    await waitFor(() => {
      expect(frame(app)).toContain("Status: idle");
      expect(frame(app)).toContain("Tasks: 0/0 completed");
    });
  });

  it("selects a permission option with arrow keys and Enter", async () => {
    const store = createTuiStore({ cwd: "/work/ateam" });
    const app = render(<ATeamApp store={store} runGoal={async () => ({ status: "completed", summary: "" })} />);
    const decision = store.permissionHandler(permissionRequest());

    await waitFor(() => expect(frame(app)).toContain("Permission required"));
    expect(frame(app)).toContain("Allow once");

    app.stdin.write("\u001B[B");
    app.stdin.write("\r");

    await expect(decision).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "deny" }
    });
    await waitFor(() => expect(frame(app)).not.toContain("Permission required"));
  });

  it("cancels a busy run with Ctrl+C", async () => {
    const store = createTuiStore({ cwd: "/work/ateam" });
    let signal: AbortSignal | undefined;
    const runGoal = vi.fn<TuiRunGoal>(
      async (_goal, nextSignal) =>
        new Promise((_resolve) => {
          signal = nextSignal;
        })
    );
    const app = render(<ATeamApp store={store} runGoal={runGoal} />);
    await new Promise((resolve) => setTimeout(resolve, 20));

    app.stdin.write("Long running task");
    app.stdin.write("\r");
    await waitFor(() => expect(store.getSnapshot().busy).toBe(true));

    app.stdin.write("\u0003");
    await waitFor(() => {
      expect(signal?.aborted).toBe(true);
      expect(frame(app)).toContain("Cancellation requested");
    });
  });
});
