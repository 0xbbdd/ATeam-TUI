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

  it("exposes full TUI parity APIs (state, steer, queue, btw, worker chat, schedules, goal mode) with Bearer auth and upgraded HTML controls", async () => {
    const registry = new PluginRegistry();
    registries.push(registry);
    await registry.activate(
      createWebUiPlugin({
        host: "127.0.0.1",
        port: 0,
        token: "parity-token"
      })
    );

    const store = createTuiStore({ cwd: "/work/ateam" });
    store.events.emit({
      type: "run.budget",
      runId: "run-1",
      at: "2026-12-22T07:00:00.000Z",
      spentUSD: 1.25,
      limitUSD: 5,
      inputTokens: 1200,
      outputTokens: 800,
      warning: false,
      exceeded: false
    });
    store.events.emit({
      type: "task.started",
      runId: "run-1",
      at: "2026-12-22T07:00:01.000Z",
      taskId: "worker-1",
      role: "worker"
    });
    store.enqueuePrompt("Follow-up after turn", "queue");
    store.startBtwObserver("How is the build looking?");

    let currentSchedules = {
      jobs: [
        {
          id: "sched-1",
          kind: "timer" as const,
          spec: "in 5m",
          prompt: "check build",
          durationMs: 300_000,
          exactTiming: true,
          isDaemon: false,
          maxIterations: 1,
          runCount: 0,
          status: "active" as const,
          createdAt: "2026-12-22T07:00:00.000Z",
          nextRunAt: Date.now() + 300_000,
          lastRunAt: null
        }
      ],
      activeCount: 1,
      nextJob: null
    };

    let currentGoalMode: {
      id: string;
      objective: string;
      status: "running" | "paused" | "stopped";
      currentRound: number;
      maxRounds: number;
      verifyCommand?: string;
      startedAt: number;
      updatedAt: number;
      rounds: readonly [];
      lastNote?: string;
    } | null = {
      id: "goal-1",
      objective: "Fix all failing tests",
      status: "running",
      currentRound: 2,
      maxRounds: 8,
      verifyCommand: "pnpm test",
      startedAt: Date.now() - 10_000,
      updatedAt: Date.now(),
      rounds: [],
      lastNote: "2 suites remaining"
    };

    const steer = vi.fn(() => true);
    const queue = vi.fn((text: string) => {
      store.enqueuePrompt(text, "queue");
      return true;
    });
    const clearQueue = vi.fn(() => store.clearQueuedPrompts());
    const observeBtw = vi.fn((question?: string) => {
      store.startBtwObserver(question ?? "");
      return true;
    });
    const dismissBtw = vi.fn(() => store.dismissBtwObserver());
    const selectWorker = vi.fn((taskId: string) => {
      store.setActiveTarget({ kind: "worker", taskId });
      return true;
    });
    const returnToPlanner = vi.fn(() => {
      store.setActiveTarget({ kind: "planner" });
    });
    const sendWorkerMessage = vi.fn(() => true);
    const runScheduleCommand = vi.fn((cmd: string) => {
      if (cmd.startsWith("pause ")) {
        currentSchedules = {
          ...currentSchedules,
          activeCount: 0,
          jobs: currentSchedules.jobs.map((job) => ({ ...job, status: "paused" as const }))
        };
        return "Paused sched-1";
      }
      return `Executed schedule: ${cmd}`;
    });
    const runGoalCommand = vi.fn((cmd: string) => {
      if (cmd === "pause" && currentGoalMode) {
        currentGoalMode = { ...currentGoalMode, status: "paused" };
        return "Goal Mode paused.";
      }
      if (cmd === "stop" && currentGoalMode) {
        currentGoalMode = { ...currentGoalMode, status: "stopped" };
        return "Goal Mode stopped.";
      }
      return `Executed goal: ${cmd}`;
    });

    const bridge: TuiWebBridge = {
      store,
      submitGoal: () => true,
      steer,
      queue,
      clearQueue,
      observeBtw,
      dismissBtw,
      selectWorker,
      returnToPlanner,
      sendWorkerMessage,
      schedules: () => currentSchedules,
      runScheduleCommand,
      goalMode: () => currentGoalMode,
      runGoalCommand,
      navigate: () => undefined,
      setPanel: () => undefined,
      snapshot: () => ({
        activeTab: "chat",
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
    const authHeaders = { Authorization: "Bearer parity-token" };
    const jsonHeaders = {
      Authorization: "Bearer parity-token",
      "Content-Type": "application/json"
    };

    // Bearer auth enforcement (401 without token) on all new endpoints.
    for (const [method, path, body] of [
      ["GET", "/api/state", undefined],
      ["POST", "/api/steer", { text: "x" }],
      ["POST", "/api/queue", { text: "x" }],
      ["DELETE", "/api/queue", undefined],
      ["POST", "/api/btw", { question: "x" }],
      ["DELETE", "/api/btw", undefined],
      ["POST", "/api/worker/select", { taskId: "worker-1" }],
      ["POST", "/api/worker/planner", undefined],
      ["POST", "/api/worker/message", { taskId: "worker-1", message: "hi" }],
      ["GET", "/api/schedules", undefined],
      ["POST", "/api/schedules", { command: "in 5m check" }],
      ["GET", "/api/goal", undefined],
      ["POST", "/api/goal", { command: "pause" }]
    ] as const) {
      const res = await fetch(`${origin}${path}`, {
        method,
        ...(body !== undefined
          ? {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body)
            }
          : {})
      });
      expect(res.status, `${method} ${path} should require auth`).toBe(401);
    }

    // GET /api/state exposes schedules, goalMode, budget, queuedPrompts, btwObserver, workerSessions.
    const stateRes = await fetch(`${origin}/api/state`, { headers: authHeaders });
    expect(stateRes.status).toBe(200);
    const stateBody = (await stateRes.json()) as {
      schedules: typeof currentSchedules;
      goalMode: typeof currentGoalMode;
      state: {
        budget: { spentUSD: number; limitUSD: number };
        queuedPrompts: unknown[];
        btwObserver: { question: string };
        workerSessions: Array<{ taskId: string }>;
      };
    };
    expect(stateBody.schedules.activeCount).toBe(1);
    expect(stateBody.schedules.jobs[0]?.id).toBe("sched-1");
    expect(stateBody.goalMode?.objective).toBe("Fix all failing tests");
    expect(stateBody.state.budget).toMatchObject({ spentUSD: 1.25, limitUSD: 5 });
    expect(stateBody.state.queuedPrompts).toHaveLength(1);
    expect(stateBody.state.btwObserver.question).toBe("How is the build looking?");
    expect(stateBody.state.workerSessions.some((w) => w.taskId === "worker-1")).toBe(true);

    // POST /api/steer (valid + 400 on empty).
    const emptySteer = await fetch(`${origin}/api/steer`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ text: "   " })
    });
    expect(emptySteer.status).toBe(400);

    const steerRes = await fetch(`${origin}/api/steer`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ text: "Pivot to OAuth" })
    });
    expect(steerRes.status).toBe(200);
    expect(await steerRes.json()).toEqual({ ok: true, accepted: true });
    expect(steer).toHaveBeenCalledWith("Pivot to OAuth");

    // POST /api/queue and DELETE /api/queue.
    const queueRes = await fetch(`${origin}/api/queue`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ text: "Run lint after" })
    });
    expect(queueRes.status).toBe(200);
    expect(await queueRes.json()).toMatchObject({ ok: true, accepted: true, queuedCount: 2 });
    expect(queue).toHaveBeenCalledWith("Run lint after");

    const delQueueRes = await fetch(`${origin}/api/queue`, {
      method: "DELETE",
      headers: authHeaders
    });
    expect(delQueueRes.status).toBe(200);
    expect(await delQueueRes.json()).toEqual({ ok: true, cleared: 2 });
    expect(clearQueue).toHaveBeenCalledTimes(1);

    // POST /api/btw and DELETE /api/btw.
    const btwRes = await fetch(`${origin}/api/btw`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ question: "Any failures?" })
    });
    expect(btwRes.status).toBe(202);
    expect(await btwRes.json()).toMatchObject({ ok: true, accepted: true });
    expect(observeBtw).toHaveBeenCalledWith("Any failures?");

    const delBtwRes = await fetch(`${origin}/api/btw`, {
      method: "DELETE",
      headers: authHeaders
    });
    expect(delBtwRes.status).toBe(200);
    expect(await delBtwRes.json()).toMatchObject({ ok: true, dismissed: true });
    expect(dismissBtw).toHaveBeenCalledTimes(1);

    // POST /api/worker/select, /api/worker/message, /api/worker/planner.
    const selRes = await fetch(`${origin}/api/worker/select`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ taskId: "worker-1" })
    });
    expect(selRes.status).toBe(200);
    expect(await selRes.json()).toMatchObject({ ok: true, selected: true, taskId: "worker-1" });
    expect(selectWorker).toHaveBeenCalledWith("worker-1");

    const msgRes = await fetch(`${origin}/api/worker/message`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ taskId: "worker-1", message: "Check coverage" })
    });
    expect(msgRes.status).toBe(200);
    expect(await msgRes.json()).toMatchObject({ ok: true, accepted: true, taskId: "worker-1" });
    expect(sendWorkerMessage).toHaveBeenCalledWith("worker-1", "Check coverage");

    const plannerRes = await fetch(`${origin}/api/worker/planner`, {
      method: "POST",
      headers: authHeaders
    });
    expect(plannerRes.status).toBe(200);
    expect(await plannerRes.json()).toMatchObject({ ok: true, target: { kind: "planner" } });
    expect(returnToPlanner).toHaveBeenCalledTimes(1);

    // GET & POST /api/schedules.
    const getSchedRes = await fetch(`${origin}/api/schedules`, { headers: authHeaders });
    expect(getSchedRes.status).toBe(200);
    expect(await getSchedRes.json()).toMatchObject({
      schedules: { activeCount: 1 }
    });

    const postSchedRes = await fetch(`${origin}/api/schedules`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ command: "pause sched-1" })
    });
    expect(postSchedRes.status).toBe(200);
    expect(await postSchedRes.json()).toMatchObject({
      ok: true,
      message: "Paused sched-1",
      schedules: { activeCount: 0 }
    });
    expect(runScheduleCommand).toHaveBeenCalledWith("pause sched-1");

    // GET & POST /api/goal.
    const getGoalRes = await fetch(`${origin}/api/goal`, { headers: authHeaders });
    expect(getGoalRes.status).toBe(200);
    expect(await getGoalRes.json()).toMatchObject({
      goalMode: { id: "goal-1", status: "running", currentRound: 2, maxRounds: 8 }
    });

    const postGoalRes = await fetch(`${origin}/api/goal`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ command: "pause" })
    });
    expect(postGoalRes.status).toBe(200);
    expect(await postGoalRes.json()).toMatchObject({
      ok: true,
      message: "Goal Mode paused.",
      goalMode: { id: "goal-1", status: "paused" }
    });
    expect(runGoalCommand).toHaveBeenCalledWith("pause");

    // Rendered HTML contains Budget, Target Switcher, Steer/Queue/BTW, Goal Mode, Schedules controls, and valid inline JS.
    const page = await fetch(url);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('id="budget-pill"');
    expect(html).toContain("budget-warn");
    expect(html).toContain("budget-exceeded");
    expect(html).toContain('id="target-switcher"');
    expect(html).toContain("/api/worker/select");
    expect(html).toContain("/api/worker/planner");
    expect(html).toContain("/api/worker/message");
    expect(html).toContain('id="steer"');
    expect(html).toContain('id="queue"');
    expect(html).toContain('id="btw"');
    expect(html).toContain('id="clear-queue"');
    expect(html).toContain('id="dismiss-btw"');
    expect(html).toContain("Goal Mode");
    expect(html).toContain('id="goal-start"');
    expect(html).toContain('id="goal-pause"');
    expect(html).toContain('id="goal-resume"');
    expect(html).toContain('id="goal-stop"');
    expect(html).toContain("Schedules");
    expect(html).toContain('id="sched-cmd"');
    expect(html).toContain('id="sched-add"');
    expect(html).toContain("/api/schedules");
    expect(html).toContain("/api/goal");

    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    expect(scriptMatch?.[1]).toBeTruthy();
    expect(() => new Function(scriptMatch![1]!)).not.toThrow();
  });

  it("returns 501 when optional TUI bridge capabilities are absent", async () => {
    const registry = new PluginRegistry();
    registries.push(registry);
    await registry.activate(
      createWebUiPlugin({
        host: "127.0.0.1",
        port: 0,
        token: "minimal-token"
      })
    );
    const store = createTuiStore({ cwd: "/work/ateam" });
    const bridge: TuiWebBridge = {
      store,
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
    const jsonHeaders = {
      Authorization: "Bearer minimal-token",
      "Content-Type": "application/json"
    };

    for (const [path, body] of [
      ["/api/steer", { text: "steer" }],
      ["/api/queue", { text: "queue" }],
      ["/api/btw", { question: "status?" }],
      ["/api/worker/select", { taskId: "w1" }],
      ["/api/worker/message", { taskId: "w1", message: "hi" }],
      ["/api/schedules", { command: "in 5m test" }],
      ["/api/goal", { command: "start fix tests" }]
    ] as const) {
      const res = await fetch(`${origin}${path}`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify(body)
      });
      expect(res.status, `POST ${path} should return 501 when unsupported`).toBe(501);
    }

    const schedGet = await fetch(`${origin}/api/schedules`, {
      headers: { Authorization: "Bearer minimal-token" }
    });
    expect(schedGet.status).toBe(200);
    expect(await schedGet.json()).toEqual({
      schedules: { jobs: [], activeCount: 0, nextJob: null }
    });

    const goalGet = await fetch(`${origin}/api/goal`, {
      headers: { Authorization: "Bearer minimal-token" }
    });
    expect(goalGet.status).toBe(200);
    expect(await goalGet.json()).toEqual({ goalMode: null });
  });
});
