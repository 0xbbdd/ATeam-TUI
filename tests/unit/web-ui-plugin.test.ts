import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PLUGIN_API_VERSION,
  PluginRegistry,
  createWebUiPlugin,
  type TuiWebBridge
} from "../../src/plugins/index.js";
import { createTuiStore } from "../../src/tui/store.js";

const registries: PluginRegistry[] = [];

afterEach(async () => {
  await Promise.all(registries.splice(0).map((registry) => registry.dispose()));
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
});
