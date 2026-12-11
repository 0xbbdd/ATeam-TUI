import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureGlobalConfig,
  globalConfigPath,
  globalDatabasePath,
  globalRunsPath,
  readGlobalConfig,
  writeGlobalConfig
} from "../../src/config/home.js";

const tempDirs: string[] = [];
const originalHome = process.env.ATEAM_HOME;

afterEach(async () => {
  if (originalHome === undefined) delete process.env.ATEAM_HOME;
  else process.env.ATEAM_HOME = originalHome;
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  );
});

describe("global config", () => {
  it("bootstraps ~/.ateam/config.yaml with agy planner and codex workers", async () => {
    const home = await mkdtemp(join(tmpdir(), "ateam-home-"));
    tempDirs.push(home);
    process.env.ATEAM_HOME = home;

    const result = ensureGlobalConfig();
    expect(result.created).toBe(true);
    expect(result.configPath).toBe(globalConfigPath());
    expect(globalConfigPath()).toBe(join(home, "config.yaml"));
    expect(globalDatabasePath()).toBe(join(home, "state.sqlite"));
    expect(globalRunsPath()).toBe(join(home, "runs"));
    expect(result.config.planner.harness).toBe("agy");
    expect(result.config.defaultWorker.harness).toBe("codex");
    expect(result.config.reviewer?.harness).toBe("codex");

    const raw = await readFile(result.configPath, "utf8");
    expect(raw).toContain("harness: agy");
  });

  it("updates the global config through the TUI-facing writer", async () => {
    const home = await mkdtemp(join(tmpdir(), "ateam-home-update-"));
    tempDirs.push(home);
    process.env.ATEAM_HOME = home;
    const initial = ensureGlobalConfig().config;
    const updated = {
      ...initial,
      planner: { harness: "codex" },
      orchestration: { ...initial.orchestration, maxConcurrency: 2 }
    };
    const path = writeGlobalConfig(updated);
    const loaded = readGlobalConfig(path);
    expect(loaded.planner.harness).toBe("codex");
    expect(loaded.orchestration.maxConcurrency).toBe(2);
  });
});
