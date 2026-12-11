import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import type { AcpPermissionRequest } from "../../src/acp/permission.js";
import {
  ATeamApp,
  createTuiStore,
  type TuiManagementController,
  type TuiManagementSnapshot,
  type TuiRunGoal
} from "../../src/tui/index.js";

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

function managementSnapshot(
  overrides: Partial<TuiManagementSnapshot> = {}
): TuiManagementSnapshot {
  return {
    configPath: "/home/test/.ateam/config.yaml",
    plannerHarness: "agy",
    workerHarness: "codex",
    permissionPolicy: "ask",
    maxConcurrency: 4,
    agents: [
      {
        id: "agy",
        name: "Agy",
        protocol: "ACP v2",
        installed: true,
        command: "/usr/local/bin/agy",
        installable: true,
        installCommand: "agy update"
      },
      {
        id: "codex",
        name: "Codex",
        protocol: "ACP v2",
        installed: true,
        command: "/usr/local/bin/codex-acp",
        installable: true,
        installCommand: "npm install -g @agentclientprotocol/codex-acp"
      },
      {
        id: "claude",
        name: "Claude",
        protocol: "ACP v1",
        installed: false,
        command: "claude-agent-acp",
        installable: true,
        installCommand: "npm install -g @agentclientprotocol/claude-agent-acp",
        error: "Executable not found on PATH"
      }
    ],
    runs: [
      {
        id: "run-42",
        status: "completed",
        goal: "Harden the ACP lifecycle",
        createdAt: "2026-12-11T10:00:00.000Z"
      },
      {
        id: "run-41",
        status: "failed",
        goal: "Add nested workers",
        createdAt: "2026-12-10T08:30:00.000Z"
      }
    ],
    ...overrides
  };
}

function createManagementController(
  initial = managementSnapshot()
): {
  controller: TuiManagementController;
  refresh: ReturnType<typeof vi.fn>;
  save: ReturnType<typeof vi.fn>;
  installAgent: ReturnType<typeof vi.fn>;
  installAll: ReturnType<typeof vi.fn>;
} {
  let snapshot = initial;
  const refresh = vi.fn(async () => snapshot);
  const save = vi.fn(async (update) => {
    snapshot = { ...snapshot, ...update };
    return snapshot;
  });
  const installAgent = vi.fn(async (id: string) => {
    snapshot = {
      ...snapshot,
      agents: snapshot.agents.map((agent) =>
        agent.id === id ? { ...agent, installed: true, error: undefined } : agent
      )
    };
    return snapshot;
  });
  const installAll = vi.fn(async () => {
    snapshot = {
      ...snapshot,
      agents: snapshot.agents.map((agent) => ({
        ...agent,
        installed: true,
        error: undefined
      }))
    };
    return snapshot;
  });
  return {
    controller: { refresh, save, installAgent, installAll },
    refresh,
    save,
    installAgent,
    installAll
  };
}

async function switchToChat(app: ReturnType<typeof render>): Promise<void> {
  app.stdin.write("]");
  await waitFor(() => expect(frame(app)).toContain("Conversation"));
}

async function moveTab(
  app: ReturnType<typeof render>,
  direction: "next" | "previous",
  count = 1
): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    app.stdin.write(direction === "next" ? "]" : "[");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("ATeam TUI management workbench", () => {
  it("opens on Dashboard and renders refreshed management state", async () => {
    const { controller, refresh } = createManagementController();
    const store = createTuiStore({
      cwd: "/work/ateam",
      plannerHarness: "agy",
      protocolVersion: "acp-v2"
    });
    const app = render(
      <ATeamApp
        store={store}
        managementController={controller}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );

    await waitFor(() => {
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(frame(app)).toContain("/home/test/.ateam/config.yaml");
    });

    const output = frame(app);
    expect(output).toContain("ATeam-TUI");
    expect(output).toContain("Dashboard");
    expect(output).toContain("Chat");
    expect(output).toContain("Config");
    expect(output).toContain("Agents");
    expect(output).toContain("Runs");
    expect(output).toContain("[ / ] switch");
    expect(output).toContain("Ctrl+R refresh");
    expect(output).toContain("Team health");
    expect(output).toContain("2/3 harnesses ready");
    expect(output).toContain("Recent runs");
    expect(output).toContain("Harden the ACP lifecycle");
  });

  it("switches all tabs with [ and ] plus Chat slash commands", async () => {
    const { controller } = createManagementController();
    const app = render(
      <ATeamApp
        store={createTuiStore({ cwd: "/work/ateam" })}
        managementController={controller}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Team health"));

    await moveTab(app, "next");
    await waitFor(() => expect(frame(app)).toContain("Conversation"));

    await moveTab(app, "next");
    await waitFor(() => expect(frame(app)).toContain("Planner harness"));

    await moveTab(app, "next");
    await waitFor(() => expect(frame(app)).toContain("Agent health"));

    await moveTab(app, "next");
    await waitFor(() => expect(frame(app)).toContain("Run history"));

    await moveTab(app, "next");
    await waitFor(() => expect(frame(app)).toContain("Team health"));

    await moveTab(app, "next");
    await waitFor(() => expect(frame(app)).toContain("Conversation"));

    app.stdin.write("/agents");
    app.stdin.write("\r");
    await waitFor(() => expect(frame(app)).toContain("Agent health"));

    app.stdin.write("[");
    await waitFor(() => expect(frame(app)).toContain("Planner harness"));
    app.stdin.write("[");
    await waitFor(() => expect(frame(app)).toContain("Conversation"));
    app.stdin.write("/runs");
    app.stdin.write("\r");
    await waitFor(() => expect(frame(app)).toContain("Run history"));
  });

  it("edits Config values and saves them through the controller", async () => {
    const initial = managementSnapshot();
    const { controller, save } = createManagementController(initial);
    const app = render(
      <ATeamApp
        store={createTuiStore({ cwd: "/work/ateam", plannerHarness: "agy" })}
        managementController={controller}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Configuration"));

    await moveTab(app, "next", 2);
    await waitFor(() => expect(frame(app)).toContain("Planner harness"));

    app.stdin.write("\u001B[B");
    await new Promise((resolve) => setTimeout(resolve, 20));
    app.stdin.write("\u001B[C");
    await waitFor(() => expect(frame(app)).toContain("Unsaved changes"));

    app.stdin.write("\u0013");
    await waitFor(() => {
      expect(save).toHaveBeenCalledWith({
        plannerHarness: "agy",
        workerHarness: "claude",
        permissionPolicy: "ask",
        maxConcurrency: 4
      });
      expect(frame(app)).toContain("Saved.");
    });
  });

  it("renders harness health on Agents and history on Runs", async () => {
    const { controller } = createManagementController();
    const app = render(
      <ATeamApp
        store={createTuiStore({ cwd: "/work/ateam" })}
        managementController={controller}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Team health"));

    await moveTab(app, "next", 3);
    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("Agent health");
      expect(output).toContain("agy");
      expect(output).toContain("claude");
      expect(output).toContain("Executable not found on PATH");
    });

    await moveTab(app, "next");
    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("Run history");
      expect(output).toContain("run-42");
      expect(output).toContain("Harden the ACP lifecycle");
      expect(output).toContain("run-41");
      expect(output).toContain("failed");
    });
  });

  it("keeps Chat submission and planner results working", async () => {
    const { controller } = createManagementController();
    const store = createTuiStore({ cwd: "/work/ateam" });
    const runGoal = vi.fn<TuiRunGoal>(async (goal) => ({
      status: "completed",
      summary: `Finished: ${goal}`
    }));
    const app = render(
      <ATeamApp
        store={store}
        managementController={controller}
        runGoal={runGoal}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Team health"));
    await switchToChat(app);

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

  it("keeps planner tasks and worker output rendering from the event bus", async () => {
    const { controller } = createManagementController();
    const store = createTuiStore({ cwd: "/work/ateam" });
    const app = render(
      <ATeamApp
        store={store}
        managementController={controller}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Team health"));
    await switchToChat(app);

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

  it("keeps /help and /status slash commands in Chat", async () => {
    const { controller } = createManagementController();
    const app = render(
      <ATeamApp
        store={createTuiStore({ cwd: "/work/ateam" })}
        managementController={controller}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Team health"));
    await switchToChat(app);

    app.stdin.write("/help");
    app.stdin.write("\r");
    await waitFor(() =>
      expect(frame(app)).toContain("Navigate: /dashboard, /chat, /config")
    );

    app.stdin.write("/status");
    app.stdin.write("\r");
    await waitFor(() => {
      expect(frame(app)).toContain("Status: idle");
      expect(frame(app)).toContain("Tasks: 0/0 completed");
    });
  });

  it("keeps the permission dialog working from Chat", async () => {
    const { controller } = createManagementController();
    const store = createTuiStore({ cwd: "/work/ateam" });
    const app = render(
      <ATeamApp
        store={store}
        managementController={controller}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Team health"));
    await switchToChat(app);

    const decision = store.permissionHandler(permissionRequest());
    await waitFor(() => expect(frame(app)).toContain("Permission required"));
    expect(frame(app)).toContain("Allow once");

    app.stdin.write("\u001B[B");
    app.stdin.write("\r");

    await expect(decision).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "deny" }
    });
    await waitFor(() =>
      expect(frame(app)).not.toContain("Permission required")
    );
  });

  it("cancels a busy Chat run with Ctrl+C", async () => {
    const { controller } = createManagementController();
    const store = createTuiStore({ cwd: "/work/ateam" });
    let signal: AbortSignal | undefined;
    const runGoal = vi.fn<TuiRunGoal>(
      async (_goal, nextSignal) =>
        new Promise((_resolve) => {
          signal = nextSignal;
        })
    );
    const app = render(
      <ATeamApp
        store={store}
        managementController={controller}
        runGoal={runGoal}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Team health"));
    await switchToChat(app);

    app.stdin.write("Long running task");
    app.stdin.write("\r");
    await waitFor(() => expect(store.getSnapshot().busy).toBe(true));

    app.stdin.write("\u0003");
    await waitFor(() => {
      expect(signal?.aborted).toBe(true);
      expect(frame(app)).toContain("Cancellation requested");
    });
  });
  it("installs a selected agent and all missing agents from the Agents tab", async () => {
    const { controller, installAgent, installAll } = createManagementController();
    const app = render(
      <ATeamApp
        store={createTuiStore({ cwd: "/work/ateam" })}
        managementController={controller}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Team health"));

    await moveTab(app, "next", 3);
    await waitFor(() => expect(frame(app)).toContain("Agent health"));

    app.stdin.write("i");
    await waitFor(() => {
      expect(installAgent).toHaveBeenCalledWith("agy");
      expect(frame(app)).toContain("agy installed.");
    });

    app.stdin.write("I");
    await waitFor(() => {
      expect(installAll).toHaveBeenCalledTimes(1);
      expect(frame(app)).toContain("Agent installation completed.");
    });
  });

});
