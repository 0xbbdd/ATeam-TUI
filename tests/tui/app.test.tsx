import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Text } from "ink";
import { cleanup, render } from "ink-testing-library";
import type { AcpPermissionRequest } from "../../src/acp/permission.js";
import {
  PLUGIN_API_VERSION,
  PluginRegistry,
  type Plugin
} from "../../src/plugins/index.js";
import type { TuiFileController } from "../../src/cli/file-controller.js";
import {
  TuiTerminalController,
  type TuiTerminalProcess,
  type TuiTerminalSpawn
} from "../../src/cli/terminal-controller.js";
import {
  ATeamApp,
  MIN_TUI_COLUMNS,
  MIN_TUI_ROWS,
  SPINNER_FRAMES,
  TooSmallScreen,
  agentIconPresentation,
  charIndexAtDisplayColumn,
  computeScrollbarGeometry,
  createTuiStore,
  describeActiveActor,
  extractSelectedTranscriptText,
  formatElapsed,
  isTuiViewportTooSmall,
  parseMouseClicks,
  parseMouseEvents,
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
    plannerModel: "gemini-4-neon-high",
    workerHarness: "codex",
    workerModel: "gpt-5.2-codex",
    permissionPolicy: "ask",
    maxConcurrency: 4,
    agents: [
      {
        id: "agy",
        name: "Agy",
        protocol: "ACP v2",
        installed: true,
        command: "/usr/local/bin/agy",
        updateAvailable: true,
        installable: true,
        installCommand: "bash -lc 'curl -fsSL https://antigravity.google/cli/install.sh | bash'",
        updatable: true,
        updateCommand: "agy update"
      },
      {
        id: "codex",
        name: "Codex",
        protocol: "ACP v2",
        installed: true,
        command: "/usr/local/bin/codex-acp",
        updateAvailable: false,
        installable: true,
        installCommand: "npm install -g @agentclientprotocol/codex-acp",
        updatable: true,
        updateCommand: "npm install -g @agentclientprotocol/codex-acp"
      },
      {
        id: "claude",
        name: "Claude",
        protocol: "ACP v1",
        installed: false,
        command: "claude-agent-acp",
        updateAvailable: false,
        installable: true,
        installCommand: "npm install -g @agentclientprotocol/claude-agent-acp",
        updatable: true,
        updateCommand: "npm install -g @agentclientprotocol/claude-agent-acp",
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
    pluginRoot: "/home/test/.ateam/plugins",
    plugins: [
      {
        id: "@ateam/builtin-web-ui",
        version: "1.0.0",
        path: "builtin",
        builtin: true,
        enabled: true,
        loaded: true,
        contributionCount: 4
      },
      {
        id: "@local/hello",
        version: "1.0.0",
        path: "/home/test/.ateam/plugins/hello",
        builtin: false,
        enabled: true,
        loaded: true,
        contributionCount: 3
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
  updateAgent: ReturnType<typeof vi.fn>;
  installAll: ReturnType<typeof vi.fn>;
  setPluginEnabled: ReturnType<typeof vi.fn>;
  reloadPlugins: ReturnType<typeof vi.fn>;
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
        agent.id === id
          ? {
              ...agent,
              installed: true,
              updateAvailable: agent.updatable,
              error: undefined
            }
          : agent
      )
    };
    return snapshot;
  });
  const updateAgent = vi.fn(async (_id: string) => snapshot);
  const installAll = vi.fn(async () => {
    snapshot = {
      ...snapshot,
      agents: snapshot.agents.map((agent) => ({
        ...agent,
        installed: true,
        updateAvailable: agent.updatable,
        error: undefined
      }))
    };
    return snapshot;
  });
  const setPluginEnabled = vi.fn(async (id: string, enabled: boolean) => {
    snapshot = {
      ...snapshot,
      plugins: (snapshot.plugins ?? []).map((plugin) =>
        plugin.id === id
          ? {
              ...plugin,
              enabled,
              loaded: enabled
            }
          : plugin
      )
    };
    return snapshot;
  });
  const reloadPlugins = vi.fn(async () => snapshot);
  return {
    controller: {
      refresh,
      save,
      installAgent,
      updateAgent,
      installAll,
      setPluginEnabled,
      reloadPlugins
    },
    refresh,
    save,
    installAgent,
    updateAgent,
    installAll,
    setPluginEnabled,
    reloadPlugins
  };
}

async function openSettingsView(app: ReturnType<typeof render>): Promise<void> {
  clickText(app, "Settings");
  await waitFor(() => expect(frame(app)).toContain("Team health"));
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


function clickText(app: ReturnType<typeof render>, text: string): void {
  const lines = frame(app).split("\n");
  const rowIndex = lines.findIndex((line) => line.includes(text));
  const columnIndex = lines[rowIndex]?.indexOf(text) ?? -1;
  if (rowIndex < 0 || columnIndex < 0) {
    throw new Error(`Unable to find clickable text: ${text}`);
  }
  clickCell(app, columnIndex, rowIndex);
}

function clickCloseBeside(
  app: ReturnType<typeof render>,
  title: string
): void {
  const lines = frame(app).split("\n");
  const rowIndex = lines.findIndex(
    (line) => line.includes(title) && line.includes("×")
  );
  const columnIndex = lines[rowIndex]?.indexOf("×") ?? -1;
  if (rowIndex < 0 || columnIndex < 0) {
    throw new Error(`Unable to find close button for: ${title}`);
  }
  clickCell(app, columnIndex, rowIndex);
}

function clickCell(
  app: ReturnType<typeof render>,
  columnIndex: number,
  rowIndex: number
): void {
  const column = columnIndex + 1;
  const row = rowIndex + 1;
  app.stdin.write(`\u001B[<0;${column};${row}M\u001B[<0;${column};${row}m`);
}


class AppFakeTerminalProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn((_signal?: NodeJS.Signals): boolean => true);

  asProcess(): TuiTerminalProcess {
    return this as unknown as TuiTerminalProcess;
  }
}

describe("ATeam TUI management workbench", () => {
  it("opens on minimalist Chat by default and opens Settings from the top-right button", async () => {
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
      expect(frame(app)).toContain("Ask the planner to plan, build, or debug.");
    });

    const chatOutput = frame(app);
    expect(chatOutput).toContain("◆ ATeam");
    expect(chatOutput).toContain("⚙ Settings");
    expect(chatOutput).not.toContain("Team health");
    expect(chatOutput).not.toContain("No plan yet.");
    expect(chatOutput).not.toContain("Workers appear here");

    // Click the top-right Settings button to open the Settings screen.
    clickText(app, "Settings");
    await waitFor(() => {
      expect(frame(app)).toContain("/home/test/.ateam/config.yaml");
      expect(frame(app)).toContain("Team health");
    });

    const settingsOutput = frame(app);
    expect(settingsOutput).toContain("ATeam-TUI");
    expect(settingsOutput).toContain("Settings");
    expect(settingsOutput).toContain("← Chat");
    expect(settingsOutput).toContain("Dashboard");
    expect(settingsOutput).toContain("Config");
    expect(settingsOutput).toContain("Agents");
    expect(settingsOutput).toContain("Runs");
    expect(settingsOutput).toContain("Plugins");
    expect(settingsOutput).toContain("Memory");
    expect(settingsOutput).toContain("[ / ] switch");
    expect(settingsOutput).toContain("Ctrl+R refresh");
    expect(settingsOutput).toContain("2/3 harnesses ready");
    expect(settingsOutput).toContain("Recent runs");
    expect(settingsOutput).toContain("Harden the ACP lifecycle");

    // The Settings tab bar must not contain a Chat tab or dock toggles.
    const tabBarLine = settingsOutput
      .split("\n")
      .find((line) => line.includes("Dashboard") && line.includes("Config"));
    expect(tabBarLine).toBeDefined();
    expect(tabBarLine).not.toContain("Chat");
    expect(tabBarLine).not.toContain("Sessions");
    expect(tabBarLine).not.toContain("Files");
    expect(tabBarLine).not.toContain("Terminal");
    expect(settingsOutput).not.toContain("□ Sessions");
    expect(settingsOutput).not.toContain("□ Files");
    expect(settingsOutput).not.toContain("□ Terminal");

    // Clicking ← Chat in the top-right returns to the Chat view.
    clickText(app, "← Chat");
    await waitFor(() =>
      expect(frame(app)).toContain("Ask the planner to plan, build, or debug.")
    );
  });

  it("enables Sessions, Files and Terminal docks only in Chat and hides them in Settings", async () => {
    const { controller } = createManagementController();
    const terminalProcess = new AppFakeTerminalProcess();
    const spawn = vi.fn<TuiTerminalSpawn>(() => terminalProcess.asProcess());
    const terminalController = new TuiTerminalController({
      cwd: "/work/ateam",
      spawn
    });
    const app = render(
      <ATeamApp
        store={createTuiStore({ cwd: "/work/ateam" })}
        managementController={controller}
        terminalController={terminalController}
        viewport={{ columns: 120, rows: 35 }}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));

    // Open all 3 docks in Chat.
    clickText(app, "Sessions");
    await waitFor(() => expect(frame(app)).toContain("Sessions focused"));
    clickText(app, "Files");
    await waitFor(() => expect(frame(app)).toContain("Files focused"));
    clickText(app, "Terminal");
    await waitFor(() => {
      expect(frame(app)).toContain("Terminal focused");
      expect(frame(app)).toContain("running");
      expect(frame(app)).toContain("3 docks");
    });

    // Entering Settings must hide all docks, stop the shell, and only show Settings tabs.
    clickText(app, "Settings");
    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("Team health");
      expect(output).toContain("Dashboard");
      expect(output).toContain("Config");
      expect(output).not.toContain("▣ Sessions");
      expect(output).not.toContain("▣ Files");
      expect(output).not.toContain("▣ Terminal");
      expect(output).not.toContain("Terminal focused");
      expect(output).not.toContain("Interactive shell ready");
      expect(output).not.toContain("3 docks");
      expect(terminalProcess.kill).toHaveBeenCalledWith("SIGTERM");
    });

    // Dock shortcuts must be ignored while in Settings.
    app.stdin.write("\u0002");
    app.stdin.write("\u000F");
    app.stdin.write("\u0005");
    app.stdin.write("\u0014");
    await new Promise((resolve) => setTimeout(resolve, 40));
    const afterShortcuts = frame(app);
    expect(afterShortcuts).toContain("Team health");
    expect(afterShortcuts).not.toContain("Sessions focused");
    expect(afterShortcuts).not.toContain("Files focused");
    expect(afterShortcuts).not.toContain("Terminal focused");

    // Returning to Chat restores dock availability.
    clickText(app, "← Chat");
    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("▣ Sessions");
      expect(output).toContain("▣ Files");
      expect(output).toContain("▣ Terminal");
      expect(output).toContain("3 docks");
    });
  });

  it("consumes plugin panels, commands and goal hooks in the TUI", async () => {
    const { controller } = createManagementController();
    const registry = new PluginRegistry();
    const plugin: Plugin = {
      manifest: {
        id: "@local/tui-demo",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION
      },
      activate(ctx) {
        ctx.register({
          kind: "panel",
          id: "demo-panel",
          title: "Demo Panel",
          location: "right",
          render: () => <Text>Plugin panel body</Text>
        });
        ctx.register({
          kind: "command",
          id: "ping",
          name: "ping",
          description: "return pong",
          execute: () => "pong from plugin"
        });
        ctx.register({
          kind: "hook",
          id: "rewrite-goal",
          event: "tui/goal.submitted",
          handler: (value) => ({
            ...(value as { cwd: string }),
            goal: `hooked: ${(value as { goal: string }).goal}`
          })
        });
      }
    };
    await registry.activate(plugin);
    const runGoal = vi.fn<TuiRunGoal>(async () => ({
      status: "completed",
      summary: "done"
    }));
    const app = render(
      <ATeamApp
        store={createTuiStore({ cwd: "/work/ateam" })}
        managementController={controller}
        pluginRegistry={registry}
        runGoal={runGoal}
      />
    );

    try {
      await waitFor(() => expect(frame(app)).toContain("Demo Panel"));
      clickText(app, "Demo Panel");
      await waitFor(() => {
        expect(frame(app)).toContain("Plugin panel body");
        expect(frame(app)).toContain("plugin · demo-panel");
      });
      app.stdin.write("\u0017");
      await waitFor(() => {
        expect(frame(app)).not.toContain("Plugin panel body");
        expect(frame(app)).not.toContain("Plugin pane focused");
      });
      await waitFor(() => expect(frame(app)).toContain("Ask the planner"));
      app.stdin.write("/ping");
      app.stdin.write("\r");
      await waitFor(() => expect(frame(app)).toContain("pong from plugin"));

      app.stdin.write("hello");
      app.stdin.write("\r");
      await waitFor(() => expect(runGoal).toHaveBeenCalledWith(
        "hooked: hello",
        expect.any(AbortSignal)
      ));
    } finally {
      app.unmount();
      await registry.dispose();
    }
  });

  it("opens with Sessions and Files closed by default", async () => {
    const { controller } = createManagementController();
    const app = render(
      <ATeamApp
        store={createTuiStore({ cwd: "/work/ateam" })}
        managementController={controller}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );

    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));
    const output = frame(app);
    expect(output).toContain("□ Sessions");
    expect(output).toContain("□ Files");
    expect(output).toContain("□ Terminal");
    expect(output).toContain("⚙ Settings");
    expect(output).not.toContain("No sessions yet.");
    expect(output).not.toContain("ATeam-TUI / ./");
  });

  it("rejects viewports below the minimum size with a clear message", async () => {
    expect(MIN_TUI_COLUMNS).toBe(80);
    expect(MIN_TUI_ROWS).toBe(24);
    expect(isTuiViewportTooSmall(79, 24)).toBe(true);
    expect(isTuiViewportTooSmall(80, 23)).toBe(true);
    expect(isTuiViewportTooSmall(80, 24)).toBe(false);
    expect(isTuiViewportTooSmall(0, 0)).toBe(false);

    const screen = render(<TooSmallScreen columns={79} rows={20} />);
    await waitFor(() => {
      const output = frame(screen);
      expect(output).toContain("window too small");
      expect(output).toContain("Current 79x20");
      expect(output).toContain("minimum 80x24");
    });
  });

  it("gates the full workbench when the app viewport is too small", async () => {
    const { controller } = createManagementController();
    const onExit = vi.fn();
    const app = render(
      <ATeamApp
        store={createTuiStore({ cwd: "/work/ateam" })}
        managementController={controller}
        viewport={{ columns: 79, rows: 20 }}
        runGoal={async () => ({ status: "completed", summary: "" })}
        onExit={onExit}
      />
    );

    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("window too small");
      expect(output).not.toContain("Team health");
    });

    app.stdin.write("q");
    await waitFor(() => expect(onExit).toHaveBeenCalledTimes(1));
  });

  it("switches all Settings tabs with [ and ] without Chat, and opens Settings via slash commands", async () => {
    const { controller } = createManagementController();
    const app = render(
      <ATeamApp
        store={createTuiStore({ cwd: "/work/ateam" })}
        managementController={controller}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));
    await openSettingsView(app);

    await moveTab(app, "next");
    await waitFor(() => expect(frame(app)).toContain("Planner harness"));

    await moveTab(app, "next");
    await waitFor(() => expect(frame(app)).toContain("Agent health"));

    await moveTab(app, "next");
    await waitFor(() => expect(frame(app)).toContain("Run history"));

    await moveTab(app, "next");
    await waitFor(() => expect(frame(app)).toContain("Plugin management"));

    await moveTab(app, "next");
    await waitFor(() => expect(frame(app)).toContain("Agent memory"));

    await moveTab(app, "next");
    await waitFor(() => expect(frame(app)).toContain("Agent Role Templates"));

    // Wraps directly back to Dashboard without ever entering Chat.
    await moveTab(app, "next");
    await waitFor(() => expect(frame(app)).toContain("Team health"));

    // Esc in Settings returns to Chat.
    app.stdin.write("\u001B");
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));

    app.stdin.write("/agents");
    app.stdin.write("\r");
    await waitFor(() => expect(frame(app)).toContain("Agent health"));

    app.stdin.write("[");
    await waitFor(() => expect(frame(app)).toContain("Planner harness"));
    app.stdin.write("[");
    await waitFor(() => expect(frame(app)).toContain("Team health"));
    app.stdin.write("\u001B");
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));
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
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));
    await openSettingsView(app);

    await moveTab(app, "next", 1);
    await waitFor(() => expect(frame(app)).toContain("Planner harness"));

    app.stdin.write("\u001B[B");
    await new Promise((resolve) => setTimeout(resolve, 20));
    app.stdin.write("\u001B[B");
    await new Promise((resolve) => setTimeout(resolve, 20));
    app.stdin.write("\u001B[C");
    await waitFor(() => expect(frame(app)).toContain("Unsaved changes"));

    app.stdin.write("\u0013");
    await waitFor(() => {
      expect(save).toHaveBeenCalledWith({
        plannerHarness: "agy",
        plannerModel: "gemini-4-neon-high",
        workerHarness: "claude",
        workerModel: "gpt-5.2-codex",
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
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));
    await openSettingsView(app);

    await moveTab(app, "next", 2);
    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("Agent health");
      expect(output).toContain("agy");
      expect(output).toContain("claude");
      expect(output).toContain("Executable not found on PATH");
      expect(output).toContain("◈");
      expect(output).toContain("⌘");
      expect(output).toContain("✳");
      expect(output).toContain("● installed");
      expect(output).toContain("○ missing");
      expect(output).toContain("↻ update");
      expect(output).toContain("✓ current");
      expect(output).not.toContain("npm install -g");
      expect(output).not.toContain("agy update");
      expect(output).not.toContain("install:");
      expect(output).not.toContain("update:");
    });

    expect(agentIconPresentation("agy")).toEqual({ icon: "◈", color: "cyan" });
    expect(agentIconPresentation("copilot")).toEqual({ icon: "◉", color: "white" });
    expect(agentIconPresentation("custom-agent")).toEqual({ icon: "◆", color: "gray" });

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
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));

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
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));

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
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));

    app.stdin.write("/help");
    app.stdin.write("\r");
    await waitFor(() =>
      expect(frame(app)).toContain("Settings: /settings, /dashboard, /config")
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
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));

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
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));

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
    const { controller, installAgent, updateAgent, installAll } =
      createManagementController();
    const app = render(
      <ATeamApp
        store={createTuiStore({ cwd: "/work/ateam" })}
        managementController={controller}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));
    await openSettingsView(app);

    await moveTab(app, "next", 2);
    await waitFor(() => expect(frame(app)).toContain("Agent health"));

    app.stdin.write("i");
    await waitFor(() => {
      expect(installAgent).toHaveBeenCalledWith("agy");
      expect(frame(app)).toContain("agy installed.");
    });

    app.stdin.write("u");
    await waitFor(() => {
      expect(updateAgent).toHaveBeenCalledWith("agy");
      expect(frame(app)).toContain("agy updated.");
    });

    app.stdin.write("I");
    await waitFor(() => {
      expect(installAll).toHaveBeenCalledTimes(1);
      expect(frame(app)).toContain("Agent installation completed.");
    });
  });

  it("parses SGR mouse clicks and opens Settings / switches tabs by clicking", async () => {
    expect(parseMouseClicks("\u001B[<0;12;3M")).toEqual([{ x: 11, y: 2 }]);
    const { controller } = createManagementController();
    const app = render(
      <ATeamApp
        store={createTuiStore({ cwd: "/work/ateam" })}
        managementController={controller}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("⚙ Settings"));

    clickText(app, "Settings");
    await waitFor(() => expect(frame(app)).toContain("Team health"));

    clickText(app, "Config");
    await waitFor(() => expect(frame(app)).toContain("Planner harness"));

    clickText(app, "← Chat");
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));
  });

  it("exits the TUI with Escape in Chat or q in Settings", async () => {
    // Esc in empty Chat exits
    {
      const { controller } = createManagementController();
      const onExit = vi.fn();
      const app = render(
        <ATeamApp
          store={createTuiStore({ cwd: "/work/ateam" })}
          managementController={controller}
          runGoal={async () => ({ status: "completed", summary: "" })}
          onExit={onExit}
        />
      );
      await waitFor(() => expect(frame(app)).toContain("Ask the planner"));
      app.stdin.write("\u001B");
      await waitFor(() => expect(onExit).toHaveBeenCalledTimes(1));
      app.unmount();
    }
    // q in Settings exits, whereas Esc returns to Chat
    {
      const { controller } = createManagementController();
      const onExit = vi.fn();
      const app = render(
        <ATeamApp
          store={createTuiStore({ cwd: "/work/ateam" })}
          managementController={controller}
          runGoal={async () => ({ status: "completed", summary: "" })}
          onExit={onExit}
        />
      );
      await waitFor(() => expect(frame(app)).toContain("Ask the planner"));
      await openSettingsView(app);
      app.stdin.write("q");
      await waitFor(() => expect(onExit).toHaveBeenCalledTimes(1));
      app.unmount();
    }
  });

  it("opens and closes the session, file and terminal docks from the keyboard", async () => {
    const { controller } = createManagementController();
    const fileController: TuiFileController = {
      root: "/work/ateam",
      list: vi.fn(async () => [
        { name: "README.md", path: "README.md", type: "file", size: 12 }
      ]),
      read: vi.fn(async (path: string) => ({
        path,
        content: "hello world\n",
        size: 12,
        truncated: false,
        binary: false
      })),
      write: vi.fn(async (path: string, content: string) => ({
        path,
        bytesWritten: content.length
      }))
    };
    const app = render(
      <ATeamApp
        store={createTuiStore({ cwd: "/work/ateam" })}
        managementController={controller}
        fileController={fileController}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));

    const header = frame(app);
    expect(header).toContain("Sessions");
    expect(header).toContain("Files");
    expect(header).toContain("Terminal");

    app.stdin.write("\u0002");
    await waitFor(() => {
      expect(frame(app)).toContain("Harden the ACP");
      expect(frame(app)).toContain("Sessions focused");
    });
    app.stdin.write("c");
    await waitFor(() =>
      expect(frame(app)).not.toContain("Sessions focused")
    );

    app.stdin.write("\u000F");
    await waitFor(() => {
      expect(frame(app)).toContain("Files");
      expect(frame(app)).toContain("README.md");
      expect(frame(app)).toContain("Files focused");
    });
    app.stdin.write("q");
    await waitFor(() => expect(frame(app)).not.toContain("Files focused"));

    app.stdin.write("\u0014");
    await waitFor(() => {
      expect(frame(app)).toContain("Controller is not connected.");
      expect(frame(app)).toContain("Terminal focused");
    });
    app.stdin.write("\u0014");
    await waitFor(() =>
      expect(frame(app)).not.toContain("Controller is not connected.")
    );
  });

  it("keeps the real terminal dock mounted while commands are typed", async () => {
    const { controller } = createManagementController();
    const terminalProcess = new AppFakeTerminalProcess();
    const spawn = vi.fn<TuiTerminalSpawn>(() => terminalProcess.asProcess());
    const terminalController = new TuiTerminalController({
      cwd: "/work/ateam",
      spawn
    });
    const app = render(
      <ATeamApp
        store={createTuiStore({ cwd: "/work/ateam" })}
        managementController={controller}
        terminalController={terminalController}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));

    app.stdin.write("\u0014");
    await waitFor(() => {
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(frame(app)).toContain("Terminal focused");
      expect(frame(app)).toContain("running");
    });

    app.stdin.write("cd src");
    await waitFor(() => expect(frame(app)).toContain("cd src"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(frame(app)).toContain("Terminal focused");
    expect(frame(app)).toContain("running");

    app.stdin.write("\u0017");
    await waitFor(() => {
      expect(frame(app)).not.toContain("Terminal focused");
      expect(terminalProcess.kill).toHaveBeenCalledWith("SIGTERM");
    });
  });

  it("opens Sessions -> Files -> Terminal sequentially via clicks and shortcuts without losing focus or crashing", async () => {
    const { controller } = createManagementController();
    const terminalProcess = new AppFakeTerminalProcess();
    const spawn = vi.fn<TuiTerminalSpawn>(() => terminalProcess.asProcess());
    const terminalController = new TuiTerminalController({
      cwd: "/work/ateam",
      spawn
    });
    const app = render(
      <ATeamApp
        store={createTuiStore({ cwd: "/work/ateam" })}
        managementController={controller}
        terminalController={terminalController}
        viewport={{ columns: 120, rows: 35 }}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));

    // Click sequence: Sessions -> Files -> Terminal
    clickText(app, "Sessions");
    await waitFor(() => expect(frame(app)).toContain("Sessions focused"));

    clickText(app, "Files");
    await waitFor(() => expect(frame(app)).toContain("Files focused"));

    clickText(app, "Terminal");
    await waitFor(() => {
      expect(frame(app)).toContain("Terminal focused");
      expect(frame(app)).toContain("running");
      expect(frame(app)).toContain("3 docks");
      expect(frame(app)).not.toContain("pane failed");
    });
    expect(spawn).toHaveBeenCalledTimes(1);

    // Close Terminal, re-focus Files, then open Terminal via Ctrl+T:
    // FileViewer must NOT steal focus back on the same keypress.
    app.stdin.write("\u0017");
    await waitFor(() => expect(frame(app)).toContain("2 docks"));

    clickText(app, "Files");
    await waitFor(() => expect(frame(app)).toContain("Files focused"));

    app.stdin.write("\u0014");
    await waitFor(() => {
      expect(frame(app)).toContain("Terminal focused");
      expect(frame(app)).toContain("running");
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(frame(app)).toContain("Terminal focused");

    app.stdin.write("echo ok");
    app.stdin.write("\r");
    await waitFor(() => expect(frame(app)).toContain("sent: echo ok"));

    // Clicking inside the central Chat area returns focus to main Chat.
    clickText(app, "Ask the planner");
    await waitFor(() => expect(frame(app)).not.toContain("Terminal focused"));
  });

  it("does not quit when the terminal is opened and Escape or q arrives immediately", async () => {
    const { controller } = createManagementController();
    const onExit = vi.fn();
    const app = render(
      <ATeamApp
        store={createTuiStore({ cwd: "/work/ateam" })}
        managementController={controller}
        runGoal={async () => ({ status: "completed", summary: "" })}
        onExit={onExit}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));

    app.stdin.write("\u0014");
    app.stdin.write("\u001B");
    app.stdin.write("q");
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(onExit).not.toHaveBeenCalled();
    expect(frame(app)).toContain("Terminal focused");
  });

  it("opens and closes docks by clicking their header buttons", async () => {
    const { controller } = createManagementController();
    const app = render(
      <ATeamApp
        store={createTuiStore({ cwd: "/work/ateam" })}
        managementController={controller}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));

    clickText(app, "Sessions");
    await waitFor(() => expect(frame(app)).toContain("Sessions focused"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    clickCloseBeside(app, "Sessions");
    await waitFor(() =>
      expect(frame(app)).not.toContain("Sessions focused")
    );
  });

  it("edits the planner and worker default models in Config", async () => {
    const initial = managementSnapshot({
      plannerModel: "",
      workerModel: ""
    });
    const { controller, save } = createManagementController(initial);
    const app = render(
      <ATeamApp
        store={createTuiStore({ cwd: "/work/ateam", plannerHarness: "agy" })}
        managementController={controller}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));
    await openSettingsView(app);
    await moveTab(app, "next", 1);
    await waitFor(() => expect(frame(app)).toContain("Planner harness"));

    app.stdin.write("\u001B[B");
    await new Promise((resolve) => setTimeout(resolve, 20));
    app.stdin.write("\r");
    await new Promise((resolve) => setTimeout(resolve, 40));
    for (const char of "gemini-4-neon-high") {
      app.stdin.write(char);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    app.stdin.write("\r");
    await waitFor(() => expect(frame(app)).toContain("gemini-4-neon-high"));

    app.stdin.write("\u0013");
    await waitFor(() => {
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({
          plannerModel: "gemini-4-neon-high",
          workerModel: ""
        })
      );
    });
  });

  it("renders string-returning plugin panels without crashing and handles q/Esc safely while editing", async () => {
    const { controller } = createManagementController(
      managementSnapshot({ plannerModel: "" })
    );
    const registry = new PluginRegistry();
    await registry.activate({
      manifest: {
        id: "@local/string-panel",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION
      },
      activate(ctx) {
        ctx.register({
          kind: "panel",
          id: "string-panel",
          title: "String Panel",
          location: "right",
          render: () => "Plain string panel body"
        });
      }
    });
    const onExit = vi.fn();
    const app = render(
      <ATeamApp
        store={createTuiStore({ cwd: "/work/ateam" })}
        managementController={controller}
        pluginRegistry={registry}
        viewport={{ columns: 100, rows: 32 }}
        runGoal={async () => ({ status: "completed", summary: "" })}
        onExit={onExit}
      />
    );

    try {
      await waitFor(() => expect(frame(app)).toContain("String Panel"));
      clickText(app, "String Panel");
      await waitFor(() => {
        expect(frame(app)).toContain("Plain string panel");
        expect(frame(app)).toContain("body");
        expect(frame(app)).not.toContain("pane failed");
      });
      app.stdin.write("\u001B");
      await waitFor(() =>
        expect(frame(app)).not.toContain("Plain string panel")
      );

      // Typing "q" in Chat with an empty composer must type "q", not quit.
      app.stdin.write("quick fix");
      await waitFor(() => expect(frame(app)).toContain("quick fix"));
      expect(onExit).not.toHaveBeenCalled();

      // Clear draft, open Config via Settings, edit model with "q" and cancel with Esc.
      app.stdin.write("\u001B");
      await waitFor(() => expect(frame(app)).not.toContain("quick fix"));
      app.stdin.write("/config");
      app.stdin.write("\r");
      await waitFor(() => expect(frame(app)).toContain("Planner harness"));
      app.stdin.write("\u001B[B");
      await new Promise((resolve) => setTimeout(resolve, 20));
      app.stdin.write("\r");
      await new Promise((resolve) => setTimeout(resolve, 20));
      app.stdin.write("qwen-2.5");
      await waitFor(() => expect(frame(app)).toContain("qwen-2.5"));
      app.stdin.write("\u001B");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(onExit).not.toHaveBeenCalled();
    } finally {
      app.unmount();
      await registry.dispose();
    }
  });

  it("queues concurrent permission requests and keeps worker outputs in background state without polluting transcript", async () => {
    const store = createTuiStore({ cwd: "/work/ateam" });
    const req1 = permissionRequest();
    const req2: AcpPermissionRequest = {
      ...permissionRequest(),
      sessionId: "session-2",
      toolCall: {
        ...permissionRequest().toolCall,
        toolCallId: "tool-2",
        title: "Write second file"
      }
    };

    const p1 = store.requestPermission(req1);
    const p2 = store.requestPermission(req2);
    expect(store.getSnapshot().permissionModal?.request.toolCall.title).toBe(
      "Write generated file"
    );

    store.selectPermissionOption(0);
    await expect(p1).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "allow" }
    });
    expect(store.getSnapshot().permissionModal?.request.toolCall.title).toBe(
      "Write second file"
    );

    store.selectPermissionOption(1);
    await expect(p2).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "deny" }
    });
    expect(store.getSnapshot().permissionModal).toBeNull();

    store.beginUserTurn("goal 1");
    store.events.emit({
      type: "plan.created",
      runId: "run-1",
      tasks: [
        {
          id: "t1",
          role: "coder",
          title: "Task 1",
          instruction: "Work",
          dependsOn: [],
          workspace: "shared",
          acceptance: ["done"],
          priority: "high"
        }
      ]
    });
    store.events.emit({
      type: "task.output",
      runId: "run-1",
      taskId: "t1",
      text: "run1-output"
    });
    store.events.emit({
      type: "task.output",
      runId: "run-1",
      taskId: "t1",
      text: '```json\n{"taskId":"t1","status":"done","summary":"ok"}\n```'
    });
    store.events.emit({
      type: "review.finished",
      runId: "run-1",
      taskId: "t1",
      approved: true,
      summary: "approved"
    });
    expect(store.getSnapshot().workers[0]?.recentOutput).toBe("run1-output");
    store.completeRun("done 1", "completed");

    // Transcript must contain only user prompt and planner final answer (no "Planner created", no raw JSON, no reviewer noise).
    const entries = store.getSnapshot().transcript;
    expect(entries.map((entry) => entry.kind)).toEqual(["user", "planner"]);
    expect(entries.some((entry) => entry.text.includes("Planner created"))).toBe(false);
    expect(entries.some((entry) => entry.text.includes("Reviewer"))).toBe(false);
    expect(entries.some((entry) => entry.text.includes('"taskId"'))).toBe(false);
  });

  it("manages plugins in the Plugins tab with keyboard toggle and reload", async () => {
    const { controller, setPluginEnabled, reloadPlugins } =
      createManagementController();
    const app = render(
      <ATeamApp
        store={createTuiStore({ cwd: "/work/ateam" })}
        managementController={controller}
        viewport={{ columns: 100, rows: 30 }}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );

    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));
    await openSettingsView(app);
    // Open Plugins tab via three [ steps from Dashboard (wraps: Roles -> Memory -> Plugins)
    await moveTab(app, "previous", 3);
    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("Plugin management");
      expect(output).toContain("@ateam/builtin-web-ui");
      expect(output).toContain("@local/hello");
      expect(output).toContain("2/2 loaded");
    });

    // Attempting to toggle a built-in plugin shows a clear notice.
    app.stdin.write("\r");
    await waitFor(() =>
      expect(frame(app)).toContain("built-in plugin and cannot be disabled")
    );
    expect(setPluginEnabled).not.toHaveBeenCalled();

    // Move selection down to @local/hello and disable it.
    app.stdin.write("\u001B[B");
    await new Promise((resolve) => setTimeout(resolve, 20));
    app.stdin.write("e");
    await waitFor(() => {
      expect(setPluginEnabled).toHaveBeenCalledWith("@local/hello", false);
      expect(frame(app)).toContain("Disabled @local/hello.");
      expect(frame(app)).toContain("1/2 loaded · 1 disabled");
    });

    // Reload plugins with 'r'.
    app.stdin.write("r");
    await waitFor(() => {
      expect(reloadPlugins).toHaveBeenCalledTimes(1);
      expect(frame(app)).toContain("Plugins reloaded.");
    });

    // Return to Chat with Esc, then jump to Plugins via /plugins slash command.
    app.stdin.write("\u001B");
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));
    app.stdin.write("/plugins");
    app.stdin.write("\r");
    await waitFor(() => expect(frame(app)).toContain("Plugin management"));
  });

  it("manages agent memories in Memory tab and via /remember, and restores full sessions", async () => {
    let memoriesState = [
      {
        id: "mem-existing",
        scope: "project" as const,
        scopeKey: "/work/ateam",
        kind: "preference" as const,
        content: "Use pnpm check",
        tags: [],
        confidence: 0.9,
        updatedAt: "2026-12-15T00:00:00.000Z"
      }
    ];
    const base = managementSnapshot({
      sessions: [
        {
          id: "session-99",
          title: "Auth refactor",
          cwd: "/work/ateam",
          status: "completed",
          createdAt: "2026-12-15T00:00:00.000Z",
          updatedAt: "2026-12-15T00:00:00.000Z",
          messageCount: 2
        }
      ],
      memories: memoriesState
    });
    const { controller } = createManagementController(base);
    controller.addMemory = vi.fn(async (input) => {
      memoriesState = [
        {
          id: `mem-${memoriesState.length + 1}`,
          scope: input.scope,
          scopeKey: input.scopeKey ?? "/work/ateam",
          kind: input.kind,
          content: input.content,
          tags: input.tags ?? [],
          confidence: 0.8,
          updatedAt: "2026-12-15T00:01:00.000Z"
        },
        ...memoriesState
      ];
      return { ...base, memories: memoriesState };
    });
    controller.deleteMemory = vi.fn(async (id) => {
      memoriesState = memoriesState.filter((m) => m.id !== id);
      return { ...base, memories: memoriesState };
    });
    controller.loadSession = vi.fn(async (id) => ({
      session: base.sessions![0]!,
      messages: [
        {
          id: "m1",
          kind: "user" as const,
          content: `Restored prompt from ${id}`,
          createdAt: "2026-12-15T00:00:00.000Z"
        },
        {
          id: "m2",
          kind: "planner" as const,
          content: "Restored planner reply",
          createdAt: "2026-12-15T00:00:01.000Z"
        }
      ]
    }));

    const onExit = vi.fn();
    const store = createTuiStore({ cwd: "/work/ateam" });
    const app = render(
      <ATeamApp
        store={store}
        managementController={controller}
        viewport={{ columns: 100, rows: 30 }}
        runGoal={async () => ({ status: "completed", summary: "" })}
        onExit={onExit}
      />
    );

    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));
    await openSettingsView(app);
    // Open Memory tab (Dashboard -> [ wraps to Roles, second [ opens Memory)
    app.stdin.write("[");
    await waitFor(() => expect(frame(app)).toContain("Agent Role Templates"));
    app.stdin.write("[");
    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("Agent memory");
      expect(output).toContain("Use pnpm check");
    });

    // Press 'n' to add a memory containing 'q' (must not quit!)
    app.stdin.write("n");
    await waitFor(() => expect(frame(app)).toContain("New project memory"));
    app.stdin.write("use quick vitest runs");
    await waitFor(() => expect(frame(app)).toContain("use quick vitest runs"));
    app.stdin.write("\r");
    await waitFor(() => {
      expect(controller.addMemory).toHaveBeenCalledWith(
        expect.objectContaining({ content: "use quick vitest runs" })
      );
      expect(frame(app)).toContain("Saved project memory.");
    });
    expect(onExit).not.toHaveBeenCalled();

    // Delete selected memory with 'd'
    app.stdin.write("d");
    await waitFor(() => expect(controller.deleteMemory).toHaveBeenCalledTimes(1));

    // Return to Chat (docks are only enabled in Chat), then open Sessions dock
    // with Ctrl+B and press Enter to restore full session transcript.
    app.stdin.write("\u001B");
    await waitFor(() =>
      expect(frame(app)).toContain("Ask the planner to plan, build, or debug.")
    );
    app.stdin.write("\u0002");
    await waitFor(() => expect(frame(app)).toContain("Auth refactor"));
    app.stdin.write("\r");
    await waitFor(() => {
      expect(controller.loadSession).toHaveBeenCalledWith("session-99");
      expect(frame(app)).toContain("Restored prompt from session-99");
      expect(frame(app)).toContain("Restored planner reply");
    });
    expect(store.getSnapshot().sessionId).toBe("session-99");

    // Use /remember in Chat
    app.stdin.write("/remember --pref always keep PRs small");
    app.stdin.write("\r");
    await waitFor(() =>
      expect(frame(app)).toContain("Remembered [project/preference]: always keep PRs small")
    );
  });

  it("checks, updates, pins, rolls back, and cycles auto-update in the Plugins tab", async () => {
    let pluginState = {
      id: "@local/demo",
      version: "1.0.0",
      path: "/home/test/.ateam/plugins/demo",
      builtin: false,
      enabled: true,
      loaded: true,
      contributionCount: 1,
      availableVersion: undefined as string | undefined,
      updatable: false,
      pinnedVersion: undefined as string | undefined,
      previousVersion: undefined as string | undefined,
      rollbackAvailable: false
    };
    let autoUpdate = {
      enabled: false,
      intervalMinutes: 60,
      autoApply: false
    };
    const buildSnap = () =>
      managementSnapshot({
        pluginRoot: "/home/test/.ateam/plugins",
        plugins: [{ ...pluginState }],
        pluginAutoUpdate: { ...autoUpdate }
      });

    const { controller } = createManagementController(buildSnap());
    controller.refresh = vi.fn(async () => buildSnap());
    controller.checkPluginUpdates = vi.fn(async () => {
      pluginState = { ...pluginState, availableVersion: "1.2.0", updatable: true };
      return buildSnap();
    });
    controller.updatePlugin = vi.fn(async () => {
      pluginState = {
        ...pluginState,
        version: "1.2.0",
        previousVersion: "1.0.0",
        availableVersion: undefined,
        updatable: false,
        rollbackAvailable: true
      };
      return buildSnap();
    });
    controller.rollbackPlugin = vi.fn(async () => {
      pluginState = {
        ...pluginState,
        version: "1.0.0",
        previousVersion: "1.2.0",
        rollbackAvailable: true
      };
      return buildSnap();
    });
    controller.togglePluginPin = vi.fn(async () => {
      pluginState = {
        ...pluginState,
        pinnedVersion: pluginState.pinnedVersion ? undefined : pluginState.version
      };
      return buildSnap();
    });
    controller.setPluginAutoUpdate = vi.fn(async (patch) => {
      autoUpdate = { ...autoUpdate, ...patch };
      return buildSnap();
    });

    const app = render(
      <ATeamApp
        store={createTuiStore({ cwd: "/work/ateam" })}
        managementController={controller}
        viewport={{ columns: 100, rows: 30 }}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));
    await openSettingsView(app);

    // Navigate Dashboard -> Plugins (4 steps forward in Settings tabs)
    await moveTab(app, "next", 4);
    await waitFor(() => expect(frame(app)).toContain("Plugin management"));

    // Check updates with 'c'
    app.stdin.write("c");
    await waitFor(() => {
      expect(controller.checkPluginUpdates).toHaveBeenCalledTimes(1);
      expect(frame(app)).toContain("Found 1 plugin update.");
      expect(frame(app)).toContain("↑1.2.0");
    });

    // Update selected plugin with 'u'
    app.stdin.write("u");
    await waitFor(() => {
      expect(controller.updatePlugin).toHaveBeenCalledWith("@local/demo");
      expect(frame(app)).toContain("Updated @local/demo.");
      expect(frame(app)).toContain("@1.2.0");
    });

    // Rollback selected plugin with 'b'
    app.stdin.write("b");
    await waitFor(() => {
      expect(controller.rollbackPlugin).toHaveBeenCalledWith("@local/demo");
      expect(frame(app)).toContain("Rolled back @local/demo.");
      expect(frame(app)).toContain("@1.0.0");
    });

    // Pin selected plugin with 'p'
    app.stdin.write("p");
    await waitFor(() => {
      expect(controller.togglePluginPin).toHaveBeenCalledWith("@local/demo");
      expect(frame(app)).toContain("Pinned @local/demo.");
      expect(frame(app)).toContain("pinned:1.0.0");
    });

    // Cycle auto-update with 'a' (off -> notify-only)
    app.stdin.write("a");
    await waitFor(() => {
      expect(controller.setPluginAutoUpdate).toHaveBeenCalledWith({
        enabled: true,
        autoApply: false
      });
      expect(frame(app)).toContain("Auto-update: notify-only.");
    });
  });

  it("supports native terminal editing shortcuts (Ctrl+A/E/U/K/W/D/H) in Chat and renders placeholder cursor at start", async () => {
    const { controller } = createManagementController();
    const runGoal = vi.fn<TuiRunGoal>(async (goal) => ({
      status: "completed",
      summary: `Done: ${goal}`
    }));
    const app = render(
      <ATeamApp
        store={createTuiStore({ cwd: "/work/ateam" })}
        managementController={controller}
        runGoal={runGoal}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Describe a goal…"));

    // Verify the composer placeholder shows the prompt right before "Describe a goal…"
    // with cursor at the beginning (not after a trailing space at the end).
    const initialInputLine = frame(app)
      .split("\n")
      .find((line) => line.includes("Describe a goal…"));
    expect(initialInputLine).toBeDefined();
    expect(initialInputLine).toContain("› Describe a goal…");

    // Type "world", press Ctrl+A to jump to start, type "hello " -> "hello world"
    app.stdin.write("world");
    await waitFor(() => expect(frame(app)).toContain("world"));
    app.stdin.write("\u0001"); // Ctrl+A
    app.stdin.write("hello ");
    await waitFor(() => expect(frame(app)).toContain("hello world"));

    // Press Ctrl+A then Ctrl+E (must move to end of line, NOT open Files dock!)
    app.stdin.write("\u0001"); // Ctrl+A
    app.stdin.write("\u0005"); // Ctrl+E
    app.stdin.write(" today");
    await waitFor(() => {
      expect(frame(app)).toContain("hello world today");
      expect(frame(app)).not.toContain("Files focused");
    });

    // Ctrl+W deletes previous word ("today")
    app.stdin.write("\u0017"); // Ctrl+W
    await waitFor(() => expect(frame(app)).not.toContain("today"));

    // Ctrl+A, Ctrl+F (move right past 'h'), Ctrl+D (delete 'e') -> "hllo world "
    app.stdin.write("\u0001"); // Ctrl+A
    app.stdin.write("\u0006"); // Ctrl+F
    app.stdin.write("\u0004"); // Ctrl+D
    await waitFor(() => expect(frame(app)).toContain("hllo world"));

    // Ctrl+H deletes char before cursor ('h') -> "llo world "
    app.stdin.write("\u0008"); // Ctrl+H
    await waitFor(() => expect(frame(app)).not.toContain("hllo"));

    // Ctrl+E then Ctrl+U kills everything before cursor -> empty placeholder returns
    app.stdin.write("\u0005"); // Ctrl+E
    app.stdin.write("\u0015"); // Ctrl+U
    await waitFor(() => expect(frame(app)).toContain("Describe a goal…"));

    // Type "keep drop", move to start, move forward 4 chars, Ctrl+K kills " drop"
    app.stdin.write("keep drop");
    await waitFor(() => expect(frame(app)).toContain("keep drop"));
    app.stdin.write("\u0001"); // Ctrl+A
    for (let i = 0; i < 4; i += 1) {
      app.stdin.write("\u0006"); // Ctrl+F
    }
    app.stdin.write("\u000B"); // Ctrl+K
    await waitFor(() => expect(frame(app)).not.toContain("drop"));

    // Submit and verify the exact resulting text ("keep") reaches runGoal
    app.stdin.write("\r");
    await waitFor(() => expect(runGoal).toHaveBeenCalledWith("keep", expect.any(AbortSignal)));
  });

  it("switches themes (system, dark, light) via /theme and Settings Config", async () => {
    let currentTheme: "system" | "dark" | "light" = "system";
    const base = managementSnapshot({ theme: currentTheme });
    const { controller, save } = createManagementController(base);
    controller.refresh = vi.fn(async () => ({ ...base, theme: currentTheme }));
    controller.setTheme = vi.fn(async (nextTheme) => {
      currentTheme = nextTheme;
      return { ...base, theme: currentTheme };
    });

    const app = render(
      <ATeamApp
        store={createTuiStore({ cwd: "/work/ateam" })}
        managementController={controller}
        detectSystemTheme={() => "light"}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));

    // Inspect current theme via /theme (resolves system -> light)
    app.stdin.write("/theme");
    app.stdin.write("\r");
    await waitFor(() =>
      expect(frame(app)).toContain("Theme: system (light). Options: system, dark, light.")
    );

    // Switch to dark via /theme dark
    app.stdin.write("/theme dark");
    app.stdin.write("\r");
    await waitFor(() => {
      expect(controller.setTheme).toHaveBeenCalledWith("dark");
      expect(frame(app)).toContain("Theme set to dark.");
    });

    // Open Config tab, jump to Theme field (1 step up wraps to index 6), cycle dark -> light, save
    app.stdin.write("/config");
    app.stdin.write("\r");
    await waitFor(() => expect(frame(app)).toContain("Theme"));
    app.stdin.write("\u001B[A"); // Up arrow wraps to Theme
    await new Promise((resolve) => setTimeout(resolve, 20));
    app.stdin.write("\u001B[C"); // Right arrow cycles dark -> light
    await waitFor(() => expect(frame(app)).toContain("light"));
    app.stdin.write("\u0013"); // Ctrl+S
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(expect.objectContaining({ theme: "light" }))
    );
  });

  it("renders user prompt without 'you' label, scrolls history with mouse wheel, and shows right scrollbar", async () => {
    expect(parseMouseEvents("\u001B[<64;10;5M\u001B[<65;10;5M\u001B[<0;12;3M")).toEqual([
      { kind: "wheel-up", x: 9, y: 4 },
      { kind: "wheel-down", x: 9, y: 4 },
      { kind: "click", x: 11, y: 2 }
    ]);
    // Wheel-up (button 64) must never be misclassified as a left click!
    expect(parseMouseClicks("\u001B[<64;10;5M")).toEqual([]);
    expect(computeScrollbarGeometry(40, 10, 0, 10)).toMatchObject({
      scrollable: true,
      thumbTop: 7
    });
    expect(computeScrollbarGeometry(40, 10, 30, 10)).toMatchObject({
      scrollable: true,
      thumbTop: 0
    });

    const { controller } = createManagementController();
    const store = createTuiStore({ cwd: "/work/ateam" });
    for (let i = 1; i <= 12; i += 1) {
      store.beginUserTurn(`History question #${i}`);
      store.completeRun(`History answer #${i}`, "completed");
    }

    const app = render(
      <ATeamApp
        store={store}
        managementController={controller}
        viewport={{ columns: 100, rows: 24 }}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );

    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("History answer #12");
      expect(output).not.toContain("History question #1\n");
      expect(output).toContain("› History question #12");
      // Must NOT render "you" role header above user messages
      expect(output).not.toMatch(/^\s*you\s*$/m);
      // Right-side scrollbar thumb & track rendered
      expect(output).toContain("┃");
      expect(output).toContain("│");
    });

    // Scroll up with mouse wheel (SGR button 64) to view the earliest message
    for (let tick = 0; tick < 14; tick += 1) {
      app.stdin.write("\u001B[<64;20;10M");
    }
    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("History question #1");
      expect(output).not.toContain("History answer #12");
    });

    // Scroll back down with mouse wheel (SGR button 65) to view the latest message
    for (let tick = 0; tick < 14; tick += 1) {
      app.stdin.write("\u001B[<65;20;10M");
    }
    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("History answer #12");
    });
  });

  it("displays thinking spinner, elapsed time, Planner vs Worker actor status, and streams planner tokens live", async () => {
    expect(formatElapsed(450)).toBe("0.5s");
    expect(formatElapsed(2_400)).toBe("2.4s");
    expect(formatElapsed(14_900)).toBe("14s");
    expect(formatElapsed(75_000)).toBe("1m 15s");

    const { controller } = createManagementController();
    const store = createTuiStore({ cwd: "/work/ateam", plannerHarness: "agy" });

    let finishGoal!: (result: { status: "completed"; summary: string }) => void;
    const runGoal: TuiRunGoal = async () =>
      await new Promise((resolve) => {
        finishGoal = resolve;
      });

    const app = render(
      <ATeamApp
        store={store}
        managementController={controller}
        viewport={{ columns: 100, rows: 26 }}
        runGoal={runGoal}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));

    // Submit a prompt -> immediately shows spinner + Planner (agy) thinking… + elapsed time.
    app.stdin.write("检查一下架构");
    app.stdin.write("\r");

    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("Planner (agy)");
      expect(output).toContain("thinking…");
      expect(output).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);
      expect(output).toMatch(/\d+\.\ds/);
    });
    expect(describeActiveActor(store.getSnapshot())).toMatchObject({
      actor: "planner",
      roleLabel: "Planner (agy)"
    });

    // Transition to Worker execution -> indicator switches to Worker (coder).
    const runId = store.getSnapshot().runId!;
    store.events.emit({
      type: "plan.created",
      runId,
      tasks: [
        {
          id: "t1",
          role: "coder",
          title: "Inspect architecture",
          instruction: "Inspect files",
          dependsOn: [],
          workspace: "readonly",
          acceptance: ["done"],
          priority: "high"
        }
      ]
    });
    store.events.emit({
      type: "task.started",
      runId,
      taskId: "t1",
      role: "coder"
    });

    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("Worker (coder)");
      expect(output).toContain("working on Inspect architecture");
    });
    expect(describeActiveActor(store.getSnapshot())).toMatchObject({
      actor: "worker",
      roleLabel: "Worker (coder)"
    });

    // Worker finishes -> Planner starts integrating & streaming tokens incrementally!
    store.events.emit({
      type: "task.finished",
      runId,
      taskId: "t1",
      result: {
        taskId: "t1",
        status: "done",
        summary: "ok",
        changedFiles: [],
        artifacts: [],
        tests: [],
        blockers: []
      }
    });
    store.events.emit({ type: "run.status", runId, status: "integrating" });
    store.events.emit({ type: "planner.output", runId, text: "架构很清晰，" });

    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("架构很清晰，▍");
      expect(output).toContain("Planner (agy)");
      expect(output).toContain("replying…");
    });

    store.events.emit({ type: "planner.output", runId, text: "模块划分合理。" });
    await waitFor(() => expect(frame(app)).toContain("架构很清晰，模块划分合理。▍"));

    // Finalize run -> streaming cursor disappears and message is NOT duplicated.
    finishGoal({ status: "completed", summary: "架构很清晰，模块划分合理。" });
    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("架构很清晰，模块划分合理。");
      expect(output).not.toContain("▍");
      expect(output).not.toContain("thinking…");
      expect(output).not.toContain("replying…");
    });
    const plannerEntries = store
      .getSnapshot()
      .transcript.filter((entry) => entry.kind === "planner");
    expect(plannerEntries).toHaveLength(1);
    expect(plannerEntries[0]?.text).toBe("架构很清晰，模块划分合理。");
    expect(SPINNER_FRAMES.length).toBeGreaterThan(0);
  });

  it("supports mouse click-and-drag text selection with auto-copy to clipboard on Chat transcript", async () => {
    expect(
      parseMouseEvents("\u001B[<0;5;4M\u001B[<32;12;4M\u001B[<0;12;4m")
    ).toEqual([
      { kind: "click", x: 4, y: 3 },
      { kind: "drag", x: 11, y: 3 },
      { kind: "release", x: 11, y: 3 }
    ]);
    expect(charIndexAtDisplayColumn("你好世界", 4)).toBe(2);
    expect(
      extractSelectedTranscriptText(
        [
          { key: "1", kind: "planner", text: "Hello ", softWrappedFromPrev: false },
          { key: "2", kind: "planner", text: "World", softWrappedFromPrev: true }
        ],
        {
          anchor: { lineIndex: 0, col: 0 },
          focus: { lineIndex: 1, col: 5 },
          dragging: false
        }
      )
    ).toBe("Hello World");

    const { controller } = createManagementController();
    const store = createTuiStore({ cwd: "/work/ateam" });
    store.beginUserTurn("Copy this message");
    store.completeRun("Alpha Beta Gamma Delta", "completed");

    const copiedTexts: string[] = [];
    const app = render(
      <ATeamApp
        store={store}
        managementController={controller}
        viewport={{ columns: 100, rows: 24 }}
        copyToClipboard={(text) => copiedTexts.push(text)}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );

    await waitFor(() =>
      expect(frame(app)).toContain("Alpha Beta Gamma Delta")
    );

    // Find exact 1-based screen coordinates of "Beta Gamma" on the planner line.
    const lines = frame(app).split("\n");
    const rowIdx = lines.findIndex((line) => line.includes("Alpha Beta Gamma Delta"));
    expect(rowIdx).toBeGreaterThanOrEqual(0);
    const lineText = lines[rowIdx]!;
    const startColIdx = lineText.indexOf("Beta");
    const endColIdx = lineText.indexOf("Delta") - 1;
    expect(startColIdx).toBeGreaterThanOrEqual(0);
    expect(endColIdx).toBeGreaterThan(startColIdx);

    const row = rowIdx + 1;
    const startCol = startColIdx + 1;
    const endCol = endColIdx + 1;

    // Press -> drag -> release across "Beta Gamma"
    app.stdin.write(
      `\u001B[<0;${startCol};${row}M\u001B[<32;${endCol};${row}M\u001B[<0;${endCol};${row}m`
    );

    await waitFor(() => {
      expect(copiedTexts).toEqual(["Beta Gamma"]);
      expect(frame(app)).toContain("✓ Copied 10 chars");
    });
  });

  it("displays live context token usage and supports manual /compact command", async () => {
    const baseSnapshot = managementSnapshot({
      sessions: [
        {
          id: "sess-compact",
          title: "Refactor auth",
          cwd: "/work/ateam",
          status: "completed",
          createdAt: "2026-12-16T00:00:00.000Z",
          updatedAt: "2026-12-16T00:10:00.000Z",
          messageCount: 6,
          compactedUpToSeq: 0
        }
      ]
    });
    const { controller } = createManagementController(baseSnapshot);
    const compactSession = vi.fn(async (input: { sessionId: string; focus?: string }) => ({
      sessionId: input.sessionId,
      strategy: "llm" as const,
      compactedCount: 4,
      retainedCount: 2,
      tokensBefore: 1_800,
      tokensAfter: 420,
      savedTokens: 1_380,
      summary: `### Goal & Context\n- Focused summary (${input.focus ?? "general"})`,
      snapshot: {
        ...baseSnapshot,
        sessions: [
          {
            ...baseSnapshot.sessions![0]!,
            summary: `### Goal & Context\n- Focused summary (${input.focus ?? "general"})`,
            compactedUpToSeq: 4
          }
        ]
      }
    }));
    controller.compactSession = compactSession;

    const store = createTuiStore({ cwd: "/work/ateam" });
    store.setSession("sess-compact", "Refactor auth");
    store.beginUserTurn("Inspect src/auth/jwt.ts and explain the verification flow");
    store.completeRun("JWT verification checks issuer, expiry, and HS256 signature.", "completed");

    const app = render(
      <ATeamApp
        store={store}
        managementController={controller}
        viewport={{ columns: 110, rows: 26 }}
        runGoal={async () => ({ status: "completed", summary: "" })}
      />
    );

    // Live token usage meter is visible in the Chat footer.
    await waitFor(() => {
      expect(frame(app)).toMatch(/ctx \d+(?:\.\dk)?\/12\.0k \(\d+%\)/);
    });

    // Run manual /compact with a focus hint.
    app.stdin.write("/compact auth flow");
    app.stdin.write("\r");

    await waitFor(() => {
      expect(compactSession).toHaveBeenCalledWith({
        sessionId: "sess-compact",
        focus: "auth flow"
      });
      const output = frame(app);
      expect(output).toContain("Compacted 4 messages via LLM semantic summary");
      expect(output).toContain("1.8k → 420 tokens");
      expect(output).toContain("Focused summary (auth flow)");
    });
  });

  it("queues follow-up prompts on Tab while busy and dispatches only after the current turn finishes", async () => {
    const { controller } = createManagementController();
    const store = createTuiStore({ cwd: "/work/ateam" });
    const goals: string[] = [];
    const resolvers: Array<(res: { status: "completed"; summary: string }) => void> = [];

    const runGoal: TuiRunGoal = vi.fn(async (goal) => {
      goals.push(goal);
      return await new Promise((resolve) => {
        resolvers.push(resolve);
      });
    });

    const app = render(
      <ATeamApp
        store={store}
        managementController={controller}
        viewport={{ columns: 108, rows: 26 }}
        runGoal={runGoal}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));

    // Start first turn with Enter
    app.stdin.write("First task");
    app.stdin.write("\r");
    await waitFor(() => expect(goals).toEqual(["First task"]));

    // While busy, press Tab -> queues follow-up prompt WITHOUT interrupting active turn
    app.stdin.write("Second follow-up");
    app.stdin.write("\t");
    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("Queued (1):");
      expect(output).toContain("Second follow-up");
    });
    expect(goals).toEqual(["First task"]);
    expect(store.getSnapshot().busy).toBe(true);

    // Finish first turn -> queued prompt automatically dispatches!
    resolvers[0]!({ status: "completed", summary: "First task complete." });
    await waitFor(() => expect(goals).toEqual(["First task", "Second follow-up"]));

    resolvers[1]!({ status: "completed", summary: "Second task complete." });
    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("Second task complete.");
      expect(output).not.toContain("Queued (");
    });
  });

  it("steers on Enter while busy, deferring interruption until the active tool call completes", async () => {
    const { controller } = createManagementController();
    const store = createTuiStore({ cwd: "/work/ateam" });
    const received: Array<{ goal: string; aborted: boolean }> = [];
    let secondResolve!: (res: { status: "completed"; summary: string }) => void;

    const runGoal: TuiRunGoal = vi.fn(async (goal, signal) => {
      const entry = { goal, aborted: false };
      received.push(entry);
      if (received.length === 1) {
        return await new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            entry.aborted = true;
            reject(new Error("aborted"));
          });
        });
      }
      return await new Promise((resolve) => {
        secondResolve = resolve;
      });
    });

    const app = render(
      <ATeamApp
        store={store}
        managementController={controller}
        viewport={{ columns: 112, rows: 26 }}
        runGoal={runGoal}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));

    app.stdin.write("Implement session cookies");
    app.stdin.write("\r");
    await waitFor(() => expect(received).toHaveLength(1));

    // Simulate an in-flight tool call
    const runId = store.getSnapshot().runId!;
    store.events.emit({
      type: "tool.started",
      runId,
      toolCallId: "tc-1",
      title: "edit_auth_file"
    });

    // Pressing Enter while busy triggers Steer — MUST wait for tc-1 to finish!
    app.stdin.write("Switch to JWT instead");
    app.stdin.write("\r");
    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("Steer pending");
      expect(output).toContain("edit_auth_file");
    });
    expect(received[0]?.aborted).toBe(false);
    expect(received).toHaveLength(1);

    // As soon as tc-1 finishes, Steer interrupts immediately and injects the new direction!
    store.events.emit({
      type: "tool.finished",
      runId,
      toolCallId: "tc-1",
      status: "completed"
    });

    await waitFor(() => {
      expect(received[0]?.aborted).toBe(true);
      expect(received).toHaveLength(2);
      expect(received[1]?.goal).toContain("Switch to JWT instead");
    });

    secondResolve({ status: "completed", summary: "Switched to JWT." });
    await waitFor(() => expect(frame(app)).toContain("Switched to JWT."));
  });

  it("shows Task Group workers in Sessions and enables direct User <-> Worker chat", async () => {
    const { controller } = createManagementController();
    const store = createTuiStore({ cwd: "/work/ateam" });
    const onWorkerMessage = vi.fn(async (input) => {
      input.onText("Working on ");
      input.onText("token refresh.");
      return "Working on token refresh.";
    });

    let finishGoal!: (res: { status: "completed"; summary: string }) => void;
    const runGoal: TuiRunGoal = async () =>
      await new Promise((resolve) => {
        finishGoal = resolve;
      });

    const app = render(
      <ATeamApp
        store={store}
        managementController={controller}
        initialPanels={{ sessions: true }}
        viewport={{ columns: 120, rows: 28 }}
        runGoal={runGoal}
        onWorkerMessage={onWorkerMessage}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Sessions"));

    // Start a run and spawn a worker via orchestrator events
    app.stdin.write("Build auth");
    app.stdin.write("\r");
    await waitFor(() => expect(store.getSnapshot().busy).toBe(true));

    const runId = store.getSnapshot().runId!;
    store.events.emit({
      type: "plan.created",
      runId,
      timestamp: new Date().toISOString(),
      tasks: [
        {
          id: "t1",
          title: "Implement JWT middleware",
          description: "Write middleware",
          role: "coder",
          workspace: "shared",
          dependsOn: []
        }
      ]
    });
    store.events.emit({
      type: "task.started",
      runId,
      taskId: "t1",
      role: "coder",
      workspace: "shared",
      timestamp: new Date().toISOString()
    });

    // Worker automatically appears nested under the active Task Group in Sessions
    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("· 1w");
      expect(output).toContain("└─");
      expect(output).toContain("coder");
    });

    // Switch into direct Worker Chat via /worker t1
    app.stdin.write("/worker t1");
    app.stdin.write("\r");
    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("Worker Chat");
      expect(output).toContain("← Planner");
      expect(output).toContain("@t1 ›");
    });

    // Send a direct message to the worker without interrupting the Planner run
    app.stdin.write("How is refresh token handled?");
    app.stdin.write("\r");
    await waitFor(() => {
      expect(onWorkerMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: "t1",
          role: "coder",
          message: "How is refresh token handled?"
        })
      );
      expect(frame(app)).toContain("Working on token refresh.");
    });
    expect(store.getSnapshot().busy).toBe(true);

    // Return to Planner conversation via /planner
    app.stdin.write("/planner");
    app.stdin.write("\r");
    await waitFor(() => {
      const output = frame(app);
      expect(output).not.toContain("Worker Chat");
      expect(output).toContain("Build auth");
    });

    finishGoal({ status: "completed", summary: "Auth complete." });
    await waitFor(() => expect(frame(app)).toContain("Auth complete."));
  });

  it("dispatches a concurrent /btw observer worker without interrupting an active run", async () => {
    const { controller } = createManagementController();
    const store = createTuiStore({ cwd: "/work/ateam" });
    const onBtwObserve = vi.fn(async (input) => {
      input.onText("Planner is actively running; ");
      input.onText("t1 coder is editing auth.");
      return "Planner is actively running; t1 coder is editing auth.";
    });

    let aborted = false;
    let finishGoal!: (res: { status: "completed"; summary: string }) => void;
    const runGoal: TuiRunGoal = async (_goal, signal) =>
      await new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        finishGoal = resolve;
      });

    const app = render(
      <ATeamApp
        store={store}
        managementController={controller}
        initialPanels={{ sessions: true }}
        viewport={{ columns: 120, rows: 28 }}
        runGoal={runGoal}
        onBtwObserve={onBtwObserve}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));

    app.stdin.write("Refactor auth module");
    app.stdin.write("\r");
    await waitFor(() => expect(store.getSnapshot().busy).toBe(true));

    // Run /btw while main turn is busy
    app.stdin.write("/btw What is happening right now?");
    app.stdin.write("\r");

    await waitFor(() => {
      expect(onBtwObserve).toHaveBeenCalledWith(
        expect.objectContaining({
          question: "What is happening right now?",
          sessionSummary: expect.stringContaining("Refactor auth module")
        })
      );
      const output = frame(app);
      expect(output).toContain("BTW Observer");
      expect(output).toContain("Planner is actively running; t1 coder is editing auth.");
      // Observer worker also appears under the Task Group in Sessions
      expect(output).toContain("btw-1");
    });

    // Main run was NEVER interrupted or aborted
    expect(aborted).toBe(false);
    expect(store.getSnapshot().busy).toBe(true);

    // Dismiss BTW observer card by clicking [×]
    const lines = frame(app).split("\n");
    const dismissRow = lines.findIndex((line) => line.includes("[×]"));
    const dismissCol = lines[dismissRow]?.indexOf("[×]") ?? -1;
    expect(dismissRow).toBeGreaterThanOrEqual(0);
    expect(dismissCol).toBeGreaterThanOrEqual(0);
    app.stdin.write(
      `\u001B[<0;${dismissCol + 2};${dismissRow + 1}M\u001B[<0;${dismissCol + 2};${dismissRow + 1}m`
    );
    await waitFor(() => expect(frame(app)).not.toContain("BTW Observer"));

    finishGoal({ status: "completed", summary: "Refactor finished." });
    await waitFor(() => expect(frame(app)).toContain("Refactor finished."));
  });

  it("registers Reviewer in Task Group, shows single-prompt worker duration, and renders Markdown + folds long output", async () => {
    const { controller } = createManagementController();
    let now = Date.now();
    const store = createTuiStore({
      cwd: "/work/ateam",
      now: () => new Date(now)
    });

    const onWorkerMessage = vi.fn(async (input) => {
      now += 2_500;
      input.onText("## Status\\n- Checked `auth.ts`");
      return "## Status\\n- Checked `auth.ts`";
    });

    let finishGoal!: (res: { status: "completed"; summary: string }) => void;
    const runGoal: TuiRunGoal = async () =>
      await new Promise((resolve) => {
        finishGoal = resolve;
      });

    const app = render(
      <ATeamApp
        store={store}
        managementController={controller}
        initialPanels={{ sessions: true }}
        viewport={{ columns: 120, rows: 28 }}
        runGoal={runGoal}
        onWorkerMessage={onWorkerMessage}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));

    app.stdin.write("Audit auth");
    app.stdin.write("\r");
    await waitFor(() => expect(store.getSnapshot().busy).toBe(true));

    const runId = store.getSnapshot().runId!;
    store.events.emit({
      type: "plan.created",
      runId,
      tasks: [
        {
          id: "t1",
          title: "Inspect auth pipeline",
          instruction: "Inspect",
          role: "researcher",
          workspace: "readonly",
          dependsOn: [],
          acceptance: ["done"],
          priority: "high"
        }
      ]
    });
    store.events.emit({ type: "task.started", runId, taskId: "t1", role: "researcher" });
    now += 4_200;
    store.events.emit({ type: "review.started", runId, taskId: "t1" });
    now += 1_500;
    store.events.emit({
      type: "review.finished",
      runId,
      taskId: "t1",
      approved: true,
      summary: "All paths verified.",
      issues: []
    });

    // Reviewer appears inside the Task Group in Sessions with ◈ icon and duration
    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("◈");
      expect(output).toContain("reviewer");
      expect(output).toContain("1.5s");
    });

    // Switch to worker t1, send direct prompt, verify single-prompt duration (⏱ 2.5s) and rendered Markdown
    app.stdin.write("/worker t1");
    app.stdin.write("\r");
    await waitFor(() => expect(frame(app)).toContain("Worker Chat"));

    app.stdin.write("Report status");
    app.stdin.write("\r");
    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("⏱ 2.5s");
      expect(output).toContain("Status");
      expect(output).toContain("• Checked auth.ts");
      expect(output).not.toContain("\\n");
    });

    app.stdin.write("/planner");
    app.stdin.write("\r");
    const longOutput = [
      "# Summary",
      "```ts",
      ...Array.from({ length: 35 }, (_, i) => `export const line${i} = ${i};`),
      "```"
    ].join("\n");
    finishGoal({ status: "completed", summary: longOutput });
    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("export const line34 = 34;");
      expect(output).toContain("code lines folded");
    });

    // Ctrl+L expands folded long code block
    app.stdin.write("\u000C");
    await waitFor(() => expect(frame(app)).not.toContain("code lines folded"));
  });

  it("supports hot-pluggable theme & renderer contributions and steer/worker/btw lifecycle hooks", async () => {
    const { controller } = createManagementController();
    const store = createTuiStore({ cwd: "/work/ateam" });
    const registry = new PluginRegistry();
    const seenHooks: string[] = [];

    await registry.activate({
      manifest: {
        id: "@test/dsh-ext",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION
      },
      activate(ctx) {
        ctx.register({
          kind: "theme",
          id: "nord-theme",
          name: "nord",
          label: "Nord Frost",
          base: "dark",
          palette: { accent: "cyan" }
        });
        ctx.register({
          kind: "renderer",
          id: "badge-renderer",
          priority: 10,
          match: (entry) => entry.kind === "planner" && entry.text.includes("METRICS:"),
          render: (entry) => entry.text.replace("METRICS:", "**[Plugin Metrics]**")
        });
        ctx.register({
          kind: "hook",
          id: "hook-steer",
          event: "tui/steer.requested",
          handler: (payload: { text: string; cwd: string }) => {
            seenHooks.push(`steer:${payload.text}`);
            return { ...payload, text: `${payload.text} [enriched]` };
          }
        });
        ctx.register({
          kind: "hook",
          id: "hook-btw",
          event: "tui/btw.observe",
          handler: (payload: { question: string; sessionSummary: string; cwd: string }) => {
            seenHooks.push(`btw:${payload.question}`);
            return {
              ...payload,
              sessionSummary: `${payload.sessionSummary}\nPluginTelemetry: ok`
            };
          }
        });
      }
    });

    const receivedGoals: string[] = [];
    const onBtwObserve = vi.fn(async (input) => {
      expect(input.sessionSummary).toContain("PluginTelemetry: ok");
      return "Observed with plugin telemetry.";
    });

    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: (res: { status: "completed"; summary: string }) => void;
    const runGoal: TuiRunGoal = vi.fn(async (goal, signal) => {
      receivedGoals.push(goal);
      if (receivedGoals.length === 1) {
        return await new Promise((_res, rej) => {
          rejectFirst = rej;
          signal.addEventListener("abort", () => rej(new Error("aborted")));
        });
      }
      return await new Promise((res) => {
        resolveSecond = res;
      });
    });

    const app = render(
      <ATeamApp
        store={store}
        managementController={controller}
        pluginRegistry={registry}
        viewport={{ columns: 112, rows: 26 }}
        runGoal={runGoal}
        onBtwObserve={onBtwObserve}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));

    // 1. Switch to hot-plugged theme via /theme nord
    app.stdin.write("/theme nord");
    app.stdin.write("\r");
    await waitFor(() =>
      expect(frame(app)).toContain('Theme set to plugin theme "Nord Frost".')
    );

    // 2. Start turn, run /btw -> triggers tui/btw.observe hook
    app.stdin.write("Start job");
    app.stdin.write("\r");
    await waitFor(() => expect(receivedGoals).toHaveLength(1));

    app.stdin.write("/btw check");
    app.stdin.write("\r");
    await waitFor(() => {
      expect(seenHooks).toContain("btw:check");
      expect(frame(app)).toContain("Observed with plugin telemetry.");
    });

    // 3. Steer via Enter while busy -> triggers tui/steer.requested hook
    app.stdin.write("pivot now");
    app.stdin.write("\r");
    await waitFor(() => {
      expect(seenHooks).toContain("steer:pivot now");
      expect(receivedGoals).toHaveLength(2);
      expect(receivedGoals[1]).toContain("pivot now [enriched]");
    });

    // 4. Custom renderer contribution transforms matching planner output
    resolveSecond({ status: "completed", summary: "METRICS: latency 12ms" });
    await waitFor(() => {
      expect(frame(app)).toContain("[Plugin Metrics] latency 12ms");
    });
    void rejectFirst;
  });

  it("edits Chinese and emoji text cleanly with arrow movement, Backspace, Delete, and Ctrl+W", async () => {
    const store = createTuiStore({ cwd: "/work/ateam" });
    const receivedGoals: string[] = [];
    const runGoal: TuiRunGoal = vi.fn(async (goal) => {
      receivedGoals.push(goal);
      return { status: "completed", summary: "收到" };
    });

    const app = render(
      <ATeamApp
        store={store}
        viewport={{ columns: 96, rows: 24 }}
        runGoal={runGoal}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("Ask the planner"));

    // Type Chinese + emoji + punctuation + Chinese
    app.stdin.write("你好🚀，测试代码");
    await waitFor(() => expect(frame(app)).toContain("你好🚀，测试代码"));

    // Ctrl+W deletes only the trailing CJK segment "测试代码" (not the whole line)
    app.stdin.write("\u0017");
    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("你好🚀，");
      expect(output).not.toContain("测试代码");
    });

    // Move left twice (over '，' and over full surrogate pair '🚀') and forward-delete '🚀'
    app.stdin.write("\u001B[D");
    app.stdin.write("\u001B[D");
    app.stdin.write("\u001B[3~"); // Delete key
    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("你好，");
      expect(output).not.toContain("🚀");
    });

    // Backspace deletes '好', then type '世界' in place
    app.stdin.write("\u007F");
    app.stdin.write("世界");
    await waitFor(() => expect(frame(app)).toContain("你世界，"));

    // Submit and verify exact edited Chinese prompt is delivered
    app.stdin.write("\r");
    await waitFor(() => {
      expect(receivedGoals).toEqual(["你世界，"]);
    });
  });

});
