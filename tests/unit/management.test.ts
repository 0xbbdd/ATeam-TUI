import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createManagementController } from "../../src/cli/management.js";
import {
  ensureGlobalConfig,
  globalDatabasePath,
  readGlobalConfig,
  writeGlobalConfig
} from "../../src/config/index.js";
import {
  PLUGIN_API_VERSION,
  PluginHost,
  PluginRegistry
} from "../../src/plugins/index.js";

const tempDirs: string[] = [];
const originalHome = process.env.ATEAM_HOME;

afterEach(async () => {
  if (originalHome === undefined) delete process.env.ATEAM_HOME;
  else process.env.ATEAM_HOME = originalHome;
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  );
});

describe("TUI management controller", () => {
  it("refreshes harness health and persists edits to the home config", async () => {
    const home = await mkdtemp(join(tmpdir(), "ateam-management-"));
    tempDirs.push(home);
    process.env.ATEAM_HOME = home;
    const { configPath } = ensureGlobalConfig();
    const install = vi.fn(async () => ({
      id: "agy",
      command: "agy update",
      stdout: "",
      stderr: ""
    }));
    const controller = createManagementController({
      configPath,
      databasePath: globalDatabasePath(),
      install
    });

    const initial = await controller.refresh();
    expect(initial.plannerHarness).toBe("agy");
    expect(initial.plannerModel).toBe("");
    expect(initial.workerHarness).toBe("codex");
    expect(initial.workerModel).toBe("");
    const agy = initial.agents.find((agent) => agent.id === "agy");
    expect(agy).toBeDefined();
    expect(typeof agy?.updateAvailable).toBe("boolean");

    const updated = await controller.save({
      plannerHarness: "codex",
      plannerModel: "gpt-5.2-codex",
      workerHarness: "copilot",
      workerModel: "gpt-5.2",
      permissionPolicy: "safe",
      maxConcurrency: 2
    });
    expect(updated.plannerHarness).toBe("codex");
    expect(updated.workerHarness).toBe("copilot");
    expect(updated.permissionPolicy).toBe("safe");
    expect(updated.maxConcurrency).toBe(2);

    const config = readGlobalConfig(configPath);
    expect(config.planner.harness).toBe("codex");
    expect(config.planner.model).toBe("gpt-5.2-codex");
    expect(config.defaultWorker.harness).toBe("copilot");
    expect(config.defaultWorker.model).toBe("gpt-5.2");
    expect(config.reviewer?.model).toBe("gpt-5.2");
    expect(config.reviewer?.harness).toBe("copilot");
    expect(config.permissions.defaultPolicy).toBe("safe");
    expect(config.orchestration.maxConcurrency).toBe(2);

    await controller.installAgent("agy");
    expect(install).toHaveBeenCalledWith(expect.objectContaining({ id: "agy" }));
    await controller.installAll();
  });

  it("preserves custom per-role workers and surfaces plugin harnesses", async () => {
    const home = await mkdtemp(join(tmpdir(), "ateam-management-custom-"));
    tempDirs.push(home);
    process.env.ATEAM_HOME = home;
    const { configPath, config } = ensureGlobalConfig();
    writeGlobalConfig(
      {
        ...config,
        workers: {
          ...config.workers,
          coder: { harness: "claude", model: "claude-opus" }
        },
        reviewer: { harness: "gemini", model: "gemini-pro" }
      },
      configPath
    );

    const registry = new PluginRegistry();
    await registry.activate({
      manifest: {
        id: "@test/plugin-harness",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION
      },
      activate(ctx) {
        ctx.register({
          kind: "harness",
          id: "custom-plugin-harness",
          descriptor: {
            id: "custom-plugin",
            name: "Custom Plugin Agent",
            command: "custom-plugin-bin",
            args: [],
            roles: ["worker"],
            protocol: "acp-v2"
          }
        });
      }
    });

    const controller = createManagementController({
      configPath,
      databasePath: globalDatabasePath(),
      pluginRegistry: registry
    });

    const snapshot = await controller.refresh();
    expect(snapshot.agents.some((agent) => agent.id === "custom-plugin")).toBe(true);

    // Updating only maxConcurrency must not overwrite custom coder/reviewer bindings.
    await controller.save({
      plannerHarness: snapshot.plannerHarness,
      plannerModel: snapshot.plannerModel,
      workerHarness: snapshot.workerHarness,
      workerModel: snapshot.workerModel,
      permissionPolicy: snapshot.permissionPolicy,
      maxConcurrency: 8
    });

    const saved = readGlobalConfig(configPath);
    expect(saved.orchestration.maxConcurrency).toBe(8);
    expect(saved.workers.coder).toEqual({ harness: "claude", model: "claude-opus" });
    expect(saved.reviewer).toEqual({ harness: "gemini", model: "gemini-pro" });
    await registry.dispose();
  });

  it("lists, toggles, and reloads plugins through PluginHost", async () => {
    const home = await mkdtemp(join(tmpdir(), "ateam-management-plugins-"));
    tempDirs.push(home);
    process.env.ATEAM_HOME = home;
    const { configPath } = ensureGlobalConfig();
    const pluginsRoot = join(home, "plugins");
    const pluginDir = join(pluginsRoot, "demo");
    await mkdir(pluginDir, { recursive: true });
    await writeFile(
      join(pluginDir, "plugin.json"),
      JSON.stringify({
        id: "@local/demo",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        main: "./index.mjs"
      }),
      "utf8"
    );
    await writeFile(
      join(pluginDir, "index.mjs"),
      `export function activate(ctx) {
        ctx.register({
          kind: "command",
          id: "demo-cmd",
          name: "demo",
          description: "demo",
          execute: () => "ok"
        });
      }`,
      "utf8"
    );

    const host = new PluginHost({ root: pluginsRoot });
    await host.load();
    const controller = createManagementController({
      configPath,
      databasePath: globalDatabasePath(),
      pluginHost: host
    });

    const initial = await controller.refresh();
    expect(initial.pluginRoot).toBe(pluginsRoot);
    expect(initial.plugins).toEqual([
      expect.objectContaining({
        id: "@local/demo",
        builtin: false,
        enabled: true,
        loaded: true,
        contributionCount: 1
      })
    ]);

    const disabled = await controller.setPluginEnabled!("@local/demo", false);
    expect(disabled.plugins?.[0]).toMatchObject({
      id: "@local/demo",
      enabled: false,
      loaded: false
    });
    expect(host.registry.list("command")).toEqual([]);

    const reenabled = await controller.setPluginEnabled!("@local/demo", true);
    expect(reenabled.plugins?.[0]).toMatchObject({
      id: "@local/demo",
      enabled: true,
      loaded: true
    });
    expect(host.registry.list("command")).toHaveLength(1);

    const reloaded = await controller.reloadPlugins!();
    expect(reloaded.plugins?.[0]?.loaded).toBe(true);
    await host.dispose();
  });
});
