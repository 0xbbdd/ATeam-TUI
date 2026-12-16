import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFileController } from "../../src/cli/file-controller.js";
import {
  PLUGIN_API_VERSION,
  PluginRegistry,
  createWebUiPlugin,
  type TuiWebBridge
} from "../../src/plugins/index.js";
import { createTuiStore } from "../../src/tui/store.js";

const registries: PluginRegistry[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(registries.splice(0).map((registry) => registry.dispose()));
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  );
});

describe("built-in Web UI plugin", () => {
  it("serves the Web UI and maps TUI actions to HTTP endpoints", async () => {
    const registry = new PluginRegistry();
    registries.push(registry);
    await registry.activate(
      createWebUiPlugin({
        host: "127.0.0.1",
        port: 0,
        token: "test-token"
      })
    );
    const store = createTuiStore({ cwd: "/work/ateam" });
    const submitGoal = vi.fn(() => true);
    const navigate = vi.fn();
    const setPanel = vi.fn();
    const bridge: TuiWebBridge = {
      store,
      submitGoal,
      navigate,
      setPanel,
      snapshot: () => ({
        activeTab: "dashboard",
        focusArea: "main",
        openPanels: { sessions: false, files: false, terminal: false },
        pluginPanels: []
      }),
      state: () => store.getSnapshot()
    };

    await registry.runHooks("tui/ready", bridge);
    const command = registry
      .list("command")
      .find((item) => item.name === "web");
    expect(command).toBeDefined();
    const message = await command!.execute("");
    expect(typeof message).toBe("string");
    const url = String(message).replace("Web UI: ", "");
    expect(url).toContain("token=test-token");

    const page = await fetch(url);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("ATeam Web UI");
    expect(html).toContain('data-theme="light"');
    expect(html).toContain("prefers-color-scheme: light");

    const unauthorized = await fetch(
      url.replace("?token=test-token", "")
    );
    expect(unauthorized.status).toBe(401);

    const state = await fetch(`${new URL(url).origin}/api/state`, {
      headers: { Authorization: "Bearer test-token" }
    });
    expect(state.status).toBe(200);
    expect(await state.json()).toMatchObject({
      state: { cwd: "/work/ateam", runStatus: "idle" },
      ui: { activeTab: "dashboard" }
    });

    const chat = await fetch(`${new URL(url).origin}/api/chat`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ goal: "Web goal" })
    });
    expect(chat.status).toBe(202);
    expect(submitGoal).toHaveBeenCalledWith("Web goal");

    const navigation = await fetch(`${new URL(url).origin}/api/navigate`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ tab: "chat" })
    });
    expect(navigation.status).toBe(200);
    expect(navigate).toHaveBeenCalledWith("chat");

    const panel = await fetch(`${new URL(url).origin}/api/panel`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ panel: "files", open: true })
    });
    expect(panel.status).toBe(200);
    expect(setPanel).toHaveBeenCalledWith("files", true);
  });

  it("registers as a built-in API-version-compatible plugin", () => {
    const plugin = createWebUiPlugin();
    expect(plugin.manifest).toEqual({
      id: "@ateam/builtin-web-ui",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION
    });
  });

  it("closes cleanly with active SSE streams, saves empty files, and validates management payloads", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ateam-web-ui-"));
    tempDirs.push(dir);
    await writeFile(join(dir, "notes.txt"), "initial");

    const registry = new PluginRegistry();
    registries.push(registry);
    await registry.activate(
      createWebUiPlugin({
        host: "127.0.0.1",
        port: 0,
        token: "test-token"
      })
    );
    const store = createTuiStore({ cwd: dir });
    const snapshot = {
      configPath: "/tmp/config.yaml",
      plannerHarness: "agy",
      plannerModel: "",
      workerHarness: "codex",
      workerModel: "",
      permissionPolicy: "ask" as const,
      maxConcurrency: 4,
      theme: "system" as const,
      agents: [],
      runs: [],
      sessions: [
        {
          id: "session-1",
          title: "Initial session",
          cwd: dir,
          status: "completed",
          createdAt: "2026-12-15T00:00:00.000Z",
          updatedAt: "2026-12-15T00:00:00.000Z",
          messageCount: 1
        }
      ],
      memories: [
        {
          id: "mem-1",
          scope: "project" as const,
          scopeKey: dir,
          kind: "fact" as const,
          content: "Use pnpm",
          tags: [],
          confidence: 0.9,
          updatedAt: "2026-12-15T00:00:00.000Z"
        }
      ],
      pluginRoot: "/tmp/plugins",
      plugins: []
    };
    const save = vi.fn(async () => snapshot);
    const setTheme = vi.fn(async (theme: "system" | "dark" | "light") => ({
      ...snapshot,
      theme
    }));
    const setPluginEnabled = vi.fn(async () => snapshot);
    const reloadPlugins = vi.fn(async () => snapshot);
    const checkPluginUpdates = vi.fn(async () => snapshot);
    const updatePlugin = vi.fn(async () => snapshot);
    const updateAllPlugins = vi.fn(async () => snapshot);
    const rollbackPlugin = vi.fn(async () => snapshot);
    const togglePluginPin = vi.fn(async () => snapshot);
    const setPluginAutoUpdate = vi.fn(async () => snapshot);
    const addMemory = vi.fn(async () => snapshot);
    const deleteMemory = vi.fn(async () => snapshot);
    const loadSession = vi.fn(async (id: string) => ({
      session: snapshot.sessions[0]!,
      messages: [
        {
          id: "msg-1",
          kind: "user" as const,
          content: `Loaded from ${id}`,
          createdAt: "2026-12-15T00:00:00.000Z"
        }
      ]
    }));
    const bridge: TuiWebBridge = {
      store,
      fileController: createFileController(dir),
      managementController: {
        refresh: save,
        save,
        setTheme,
        installAgent: save,
        updateAgent: save,
        installAll: save,
        setPluginEnabled,
        reloadPlugins,
        checkPluginUpdates,
        updatePlugin,
        updateAllPlugins,
        rollbackPlugin,
        togglePluginPin,
        setPluginAutoUpdate,
        loadSession,
        addMemory,
        deleteMemory
      },
      submitGoal: () => true,
      navigate: () => undefined,
      setPanel: () => undefined,
      snapshot: () => ({
        activeTab: "dashboard",
        focusArea: "main",
        openPanels: { sessions: false, files: false, terminal: false },
        pluginPanels: []
      }),
      state: () => store.getSnapshot()
    };

    await registry.runHooks("tui/ready", bridge);
    const command = registry.list("command").find((item) => item.name === "web");
    const url = String(await command!.execute("")).replace("Web UI: ", "");
    const origin = new URL(url).origin;

    // Empty file saves should succeed.
    const putEmpty = await fetch(`${origin}/api/file`, {
      method: "PUT",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ path: "notes.txt", content: "" })
    });
    expect(putEmpty.status).toBe(200);
    expect(await readFile(join(dir, "notes.txt"), "utf8")).toBe("");

    // Malformed management payloads must be rejected before reaching save().
    const badSave = await fetch(`${origin}/api/management/save`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        plannerHarness: "agy",
        workerHarness: "codex",
        permissionPolicy: "invalid",
        maxConcurrency: "bad"
      })
    });
    expect(badSave.status).toBe(400);
    expect(save).not.toHaveBeenCalled();

    // Theme endpoints return current theme, validate input, and persist changes.
    const getThemeRes = await fetch(`${origin}/api/theme`, {
      headers: { Authorization: "Bearer test-token" }
    });
    expect(getThemeRes.status).toBe(200);
    expect(await getThemeRes.json()).toMatchObject({
      theme: "system",
      modes: ["system", "dark", "light"]
    });

    const postThemeRes = await fetch(`${origin}/api/theme`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ theme: "light" })
    });
    expect(postThemeRes.status).toBe(200);
    expect(setTheme).toHaveBeenCalledWith("light");

    const badThemeRes = await fetch(`${origin}/api/theme`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ theme: "neon" })
    });
    expect(badThemeRes.status).toBe(400);

    // Plugin toggle & reload endpoints map to managementController.
    const toggleRes = await fetch(`${origin}/api/plugins/toggle`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ id: "@local/demo", enabled: false })
    });
    expect(toggleRes.status).toBe(200);
    expect(setPluginEnabled).toHaveBeenCalledWith("@local/demo", false);

    const reloadRes = await fetch(`${origin}/api/plugins/reload`, {
      method: "POST",
      headers: { Authorization: "Bearer test-token" }
    });
    expect(reloadRes.status).toBe(200);
    expect(reloadPlugins).toHaveBeenCalledTimes(1);

    const checkRes = await fetch(`${origin}/api/plugins/check`, {
      method: "POST",
      headers: { Authorization: "Bearer test-token" }
    });
    expect(checkRes.status).toBe(200);
    expect(checkPluginUpdates).toHaveBeenCalledTimes(1);

    const updateOneRes = await fetch(`${origin}/api/plugins/update`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ id: "@local/demo" })
    });
    expect(updateOneRes.status).toBe(200);
    expect(updatePlugin).toHaveBeenCalledWith("@local/demo");

    const updateAllRes = await fetch(`${origin}/api/plugins/update`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({})
    });
    expect(updateAllRes.status).toBe(200);
    expect(updateAllPlugins).toHaveBeenCalledTimes(1);

    const rollbackRes = await fetch(`${origin}/api/plugins/rollback`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ id: "@local/demo" })
    });
    expect(rollbackRes.status).toBe(200);
    expect(rollbackPlugin).toHaveBeenCalledWith("@local/demo");

    const pinRes = await fetch(`${origin}/api/plugins/pin`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ id: "@local/demo" })
    });
    expect(pinRes.status).toBe(200);
    expect(togglePluginPin).toHaveBeenCalledWith("@local/demo");

    const autoRes = await fetch(`${origin}/api/plugins/auto-update`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ enabled: true, intervalMinutes: 30, autoApply: true })
    });
    expect(autoRes.status).toBe(200);
    expect(setPluginAutoUpdate).toHaveBeenCalledWith({
      enabled: true,
      intervalMinutes: 30,
      autoApply: true
    });

    // Sessions and memories endpoints work and sync store state.
    const openSessionRes = await fetch(`${origin}/api/sessions/open`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ id: "session-1" })
    });
    expect(openSessionRes.status).toBe(200);
    expect(loadSession).toHaveBeenCalledWith("session-1");
    expect(store.getSnapshot().sessionId).toBe("session-1");
    expect(store.getSnapshot().transcript[0]?.text).toBe("Loaded from session-1");

    const addMemRes = await fetch(`${origin}/api/memories`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        scope: "project",
        kind: "preference",
        content: "Use strict types"
      })
    });
    expect(addMemRes.status).toBe(201);
    expect(addMemory).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: "project",
        kind: "preference",
        content: "Use strict types"
      })
    );

    const delMemRes = await fetch(`${origin}/api/memories?id=mem-1`, {
      method: "DELETE",
      headers: { Authorization: "Bearer test-token" }
    });
    expect(delMemRes.status).toBe(200);
    expect(deleteMemory).toHaveBeenCalledWith("mem-1");

    // Verify new Queue, Steer, Worker Chat, BTW, and Session Compaction API endpoints.
    const steerMock = vi.fn(() => true);
    const queueMock = vi.fn(() => true);
    const clearQueueMock = vi.fn(() => 2);
    const selectWorkerMock = vi.fn(() => true);
    const sendWorkerMessageMock = vi.fn(() => true);
    const observeBtwMock = vi.fn(() => true);
    const dismissBtwMock = vi.fn();
    const compactSessionMock = vi.fn(async () => ({
      sessionId: "sess-1",
      strategy: "llm" as const,
      compactedCount: 3,
      retainedCount: 2,
      tokensBefore: 1000,
      tokensAfter: 250,
      savedTokens: 750,
      summary: "Compact summary",
      snapshot
    }));
    bridge.steer = steerMock;
    bridge.queue = queueMock;
    bridge.clearQueue = clearQueueMock;
    bridge.selectWorker = selectWorkerMock;
    bridge.sendWorkerMessage = sendWorkerMessageMock;
    bridge.observeBtw = observeBtwMock;
    bridge.dismissBtw = dismissBtwMock;
    bridge.managementController!.compactSession = compactSessionMock;

    const jsonHeaders = {
      Authorization: "Bearer test-token",
      "Content-Type": "application/json"
    };

    expect(
      (
        await fetch(`${origin}/api/chat/steer`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ text: "Switch to JWT" })
        })
      ).status
    ).toBe(202);
    expect(steerMock).toHaveBeenCalledWith("Switch to JWT");

    expect(
      (
        await fetch(`${origin}/api/chat/queue`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ text: "Run tests next" })
        })
      ).status
    ).toBe(202);
    expect(queueMock).toHaveBeenCalledWith("Run tests next");

    expect(
      (
        await fetch(`${origin}/api/chat/queue`, {
          method: "DELETE",
          headers: { Authorization: "Bearer test-token" }
        })
      ).status
    ).toBe(200);
    expect(clearQueueMock).toHaveBeenCalledTimes(1);

    expect(
      (
        await fetch(`${origin}/api/workers/select`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ taskId: "t1" })
        })
      ).status
    ).toBe(200);
    expect(selectWorkerMock).toHaveBeenCalledWith("t1");

    expect(
      (
        await fetch(`${origin}/api/workers/message`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ taskId: "t1", message: "Status?" })
        })
      ).status
    ).toBe(202);
    expect(sendWorkerMessageMock).toHaveBeenCalledWith("t1", "Status?");

    expect(
      (
        await fetch(`${origin}/api/btw`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ question: "Progress?" })
        })
      ).status
    ).toBe(202);
    expect(observeBtwMock).toHaveBeenCalledWith("Progress?");

    expect(
      (
        await fetch(`${origin}/api/btw`, {
          method: "DELETE",
          headers: { Authorization: "Bearer test-token" }
        })
      ).status
    ).toBe(200);
    expect(dismissBtwMock).toHaveBeenCalledTimes(1);

    const compactRes = await fetch(`${origin}/api/sessions/compact`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ sessionId: "sess-1", focus: "auth" })
    });
    expect(compactRes.status).toBe(200);
    expect(compactSessionMock).toHaveBeenCalledWith({
      sessionId: "sess-1",
      focus: "auth"
    });

    // Open an SSE stream and verify dispose() completes without hanging.
    const sseAbort = new AbortController();
    const sse = await fetch(`${origin}/api/events?token=test-token`, {
      signal: sseAbort.signal
    });
    const reader = sse.body!.getReader();
    await reader.read();

    const disposed = await Promise.race([
      registry.dispose().then(() => "disposed"),
      new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 1_000))
    ]);
    sseAbort.abort();
    await reader.cancel().catch(() => undefined);
    expect(disposed).toBe("disposed");
  });
});
