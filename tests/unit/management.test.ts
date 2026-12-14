import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createManagementController } from "../../src/cli/management.js";
import {
  ensureGlobalConfig,
  globalDatabasePath,
  readGlobalConfig
} from "../../src/config/index.js";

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
});
