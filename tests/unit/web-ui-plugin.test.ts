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
    expect(await page.text()).toContain("ATeam Web UI");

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
      agents: [],
      runs: [],
      pluginRoot: "/tmp/plugins",
      plugins: []
    };
    const save = vi.fn(async () => snapshot);
    const setPluginEnabled = vi.fn(async () => snapshot);
    const reloadPlugins = vi.fn(async () => snapshot);
    const bridge: TuiWebBridge = {
      store,
      fileController: createFileController(dir),
      managementController: {
        refresh: save,
        save,
        installAgent: save,
        updateAgent: save,
        installAll: save,
        setPluginEnabled,
        reloadPlugins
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
