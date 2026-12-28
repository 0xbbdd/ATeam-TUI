import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConfigError,
  defaultConfig,
  initProject,
  loadConfig,
  parseConfig,
  saveDefaultConfig,
  writeGlobalConfig
} from "../../src/config/index.js";

const tempDirectories: string[] = [];

function makeTempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "ateam-config-test-"));
  tempDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("config", () => {
  it("returns baked-in defaults when .ateam/team.yaml is absent", () => {
    const cwd = makeTempDirectory();
    const config = loadConfig(cwd);

    expect(config).toEqual(defaultConfig);
    expect(config.planner).toEqual({ harness: "agy" });
    expect(config.workers.coder).toEqual({ harness: "codex" });
    expect(config.workers.researcher).toEqual({ harness: "codex" });
    expect(config.defaultWorker).toEqual({ harness: "codex" });
    expect(config.orchestration.maxConcurrency).toBe(4);
    expect(config.orchestration.maxRetries).toBe(2);
    expect(config.workspace.mode).toBe("isolated");
    expect(config.permissions.defaultPolicy).toBe("confirm");
  });

  it("deep-merges YAML overrides and keeps the TeamBindings shape", () => {
    const cwd = makeTempDirectory();
    mkdirSync(join(cwd, ".ateam"), { recursive: true });
    writeFileSync(
      join(cwd, ".ateam", "team.yaml"),
      [
        "planner:",
        "  harness: codex",
        "  prompt: prompts/planner.md",
        "workers:",
        "  coder:",
        "    harness: claude",
        "reviewer:",
        "  harness: gemini",
        "orchestration:",
        "  maxConcurrency: 2",
        "  maxRetries: 1",
        "workspace:",
        "  mode: shared",
        "permissions:",
        "  defaultPolicy: deny",
        ""
      ].join("\n")
    );

    const config = loadConfig(cwd);

    expect(config.planner).toEqual({
      harness: "codex",
      prompt: "prompts/planner.md"
    });
    expect(config.workers.coder).toEqual({ harness: "claude" });
    expect(config.workers.researcher).toEqual({ harness: "codex" });
    expect(config.reviewer).toEqual({ harness: "gemini" });
    expect(config.defaultWorker).toEqual({ harness: "codex" });
    expect(config.orchestration).toEqual({
      maxConcurrency: 2,
      maxRetries: 1,
      maxNestedDepth: 1,
      taskTimeoutSeconds: 1_800,
      runBudgetUSD: 20
    });
    expect(config.workspace.mode).toBe("shared");
    expect(config.permissions.defaultPolicy).toBe("deny");
  });

  it("rejects unknown keys, invalid roles, and invalid orchestration values", () => {
    expect(() =>
      parseConfig({
        planner: { harness: "codex", unexpected: true }
      })
    ).toThrow(ConfigError);

    expect(() =>
      parseConfig({
        workers: {
          "Not A Valid Role!": { harness: "codex" }
        }
      })
    ).toThrow(ConfigError);

    expect(() =>
      parseConfig({
        workers: {
          planner: { harness: "codex" }
        }
      })
    ).toThrow(ConfigError);

    expect(
      parseConfig({
        workers: {
          "security-auditor": { harness: "codex" }
        }
      }).workers["security-auditor"]
    ).toEqual({ harness: "codex" });

    expect(() =>
      parseConfig({
        orchestration: { maxConcurrency: 0 }
      })
    ).toThrow(ConfigError);
  });

  it("supports explicit paths and requires explicit missing paths", () => {
    const cwd = makeTempDirectory();
    const explicitPath = join(cwd, "custom-team.yaml");
    writeFileSync(explicitPath, "planner:\n  harness: gemini\n");

    expect(loadConfig({ cwd, configPath: explicitPath }).planner.harness).toBe("gemini");
    expect(() =>
      loadConfig({ cwd, configPath: join(cwd, "missing.yaml") })
    ).toThrow(ConfigError);
  });

  it("saves defaults and initializes project state directories", () => {
    const cwd = makeTempDirectory();
    const configPath = saveDefaultConfig(cwd);

    expect(existsSync(configPath)).toBe(true);
    expect(loadConfig(cwd)).toEqual(defaultConfig);
    expect(() => saveDefaultConfig(cwd)).toThrow(ConfigError);
    expect(readFileSync(configPath, "utf8")).toContain("harness: agy");

    const project = makeTempDirectory();
    const initialized = initProject(project);
    expect(initialized.created).toBe(true);
    expect(initialized.config).toEqual(defaultConfig);
    expect(existsSync(join(project, ".ateam", "prompts"))).toBe(true);
    expect(existsSync(join(project, ".ateam", "runs"))).toBe(true);
    expect(initProject(project, { force: true }).created).toBe(false);

    const customProject = makeTempDirectory();
    const customInit = initProject(customProject, { configPath: "custom-team.yaml" });
    expect(customInit.created).toBe(true);
    expect(customInit.configPath).toBe(join(customProject, "custom-team.yaml"));
    expect(customInit.config).toEqual(defaultConfig);

    expect(() =>
      writeGlobalConfig(
        { ...defaultConfig, orchestration: { ...defaultConfig.orchestration, maxConcurrency: 0 } },
        join(customProject, "bad.yaml")
      )
    ).toThrow(ConfigError);
  });
});
