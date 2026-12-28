import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import YAML from "yaml";
import { createDefaultConfig } from "./defaults.js";
import { ConfigError, parseConfig } from "./loader.js";
import { teamConfigSchema, type TeamConfig } from "./schema.js";

export interface GlobalConfigResult {
  configPath: string;
  config: TeamConfig;
  created: boolean;
}

export function ateamHome(env: NodeJS.ProcessEnv = process.env): string {
  return !env.ATEAM_HOME || env.ATEAM_HOME.trim().length === 0
    ? join(homedir(), ".ateam")
    : resolve(env.ATEAM_HOME);
}

export function globalConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(ateamHome(env), "config.yaml");
}

export function globalDatabasePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(ateamHome(env), "state.sqlite");
}

export function globalRunsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(ateamHome(env), "runs");
}

export function ensureGlobalConfig(
  configPath: string = globalConfigPath()
): GlobalConfigResult {
  const absolutePath = resolve(configPath);
  const created = !existsSync(absolutePath);
  if (created) {
    mkdirSync(dirname(absolutePath), { recursive: true });
    writeFileSync(absolutePath, YAML.stringify(createDefaultConfig()), "utf8");
  }
  mkdirSync(globalRunsPath(), { recursive: true });
  mkdirSync(join(ateamHome(), "workspaces"), { recursive: true });
  return {
    configPath: absolutePath,
    config: readGlobalConfig(absolutePath),
    created
  };
}

export function readGlobalConfig(
  configPath: string = globalConfigPath()
): TeamConfig {
  const absolutePath = resolve(configPath);
  try {
    return parseConfig(readFileSync(absolutePath, "utf8"), {
      source: absolutePath
    });
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(`Failed to read ATeam config: ${absolutePath}`, {
      configPath: absolutePath,
      cause: error
    });
  }
}

export function writeGlobalConfig(
  config: TeamConfig,
  configPath: string = globalConfigPath()
): string {
  const absolutePath = resolve(configPath);
  const parsed = teamConfigSchema.safeParse(config);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    throw new ConfigError(`Invalid ATeam configuration: ${details}`, {
      configPath: absolutePath,
      cause: parsed.error
    });
  }
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, YAML.stringify(parsed.data), "utf8");
  return absolutePath;
}
