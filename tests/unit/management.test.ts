import { mkdtemp, rm } from "node:fs/promises";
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
import { PLUGIN_API_VERSION, PluginRegistry } from "../../src/plugins/index.js";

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
});
