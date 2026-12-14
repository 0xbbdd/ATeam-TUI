import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import YAML from "yaml";
import {
  createDefaultConfig,
  defaultConfig
} from "./defaults.js";
import {
  teamConfigSchema,
  type TeamConfig
} from "./schema.js";

export interface ConfigIssue {
  path: string;
  message: string;
}

export interface ConfigErrorOptions {
  configPath?: string | undefined;
  issues?: ConfigIssue[] | undefined;
  cause?: unknown;
}

export class ConfigError extends Error {
  readonly configPath: string | undefined;
  readonly issues: ConfigIssue[] | undefined;

  constructor(message: string, options: ConfigErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ConfigError";
    this.configPath = options.configPath;
    this.issues = options.issues;
  }
}

export interface LoadConfigOptions {
  cwd?: string;
  configPath?: string;
  /** Fail when the config file does not exist. Explicit paths fail by default. */
  required?: boolean;
}

export interface ParseConfigOptions {
  source?: string;
}

export interface SaveDefaultConfigOptions {
  force?: boolean;
  configPath?: string;
}

export interface InitProjectOptions extends SaveDefaultConfigOptions {
  createPromptDirectory?: boolean;
}

export interface InitProjectResult {
  cwd: string;
  configPath: string;
  config: TeamConfig;
  created: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((entry) => cloneValue(entry)) as T;
  }
  if (isPlainRecord(value)) {
    const copy: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      copy[key] = cloneValue(child);
    }
    return copy as T;
  }
  return value;
}

/** Merge user configuration over defaults without allowing prototype pollution. */
function mergeConfig(
  base: Record<string, unknown>,
  override: Record<string, unknown>
): Record<string, unknown> {
  const merged = cloneValue(base);
  for (const [key, value] of Object.entries(override)) {
    if (key === "__proto__" || key === "prototype" || key === "constructor") {
      throw new ConfigError(`Unsafe configuration key: ${key}`);
    }
    const current = merged[key];
    if (isPlainRecord(current) && isPlainRecord(value)) {
      merged[key] = mergeConfig(current, value);
    } else {
      merged[key] = cloneValue(value);
    }
  }
  return merged;
}

function issuePath(path: readonly PropertyKey[]): string {
  if (path.length === 0) {
    return "<root>";
  }
  return path.map((part) => String(part)).join(".");
}

function formatIssues(issues: readonly { path: readonly PropertyKey[]; message: string }[]): ConfigIssue[] {
  return issues.map((issue) => ({
    path: issuePath(issue.path),
    message: issue.message
  }));
}

export function resolveConfigPath(cwd: string = process.cwd(), configPath?: string): string {
  const absoluteCwd = resolve(cwd);
  return configPath === undefined
    ? join(absoluteCwd, ".ateam", "team.yaml")
    : resolve(absoluteCwd, configPath);
}

export function parseConfig(input: unknown, options: ParseConfigOptions = {}): TeamConfig {
  let raw = input;
  if (typeof raw === "string") {
    try {
      raw = YAML.parse(raw);
    } catch (error) {
      throw new ConfigError(`Failed to parse YAML in ${options.source ?? "configuration"}`, {
        configPath: options.source,
        cause: error
      });
    }
  }

  if (raw === null || raw === undefined) {
    raw = {};
  }
  if (!isPlainRecord(raw)) {
    throw new ConfigError("Configuration root must be a mapping/object", {
      configPath: options.source
    });
  }

  let merged: Record<string, unknown>;
  try {
    merged = mergeConfig(
      cloneValue(defaultConfig) as Record<string, unknown>,
      raw
    );
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new ConfigError(error.message, {
        configPath: options.source,
        cause: error
      });
    }
    throw error;
  }

  const result = teamConfigSchema.safeParse(merged);
  if (!result.success) {
    const issues = formatIssues(result.error.issues);
    const details = issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
    throw new ConfigError(`Invalid ATeam configuration: ${details}`, {
      configPath: options.source,
      issues,
      cause: result.error
    });
  }
  return result.data;
}

/**
 * Load `.ateam/team.yaml` from a project directory. A missing default config
 * file is not an error: callers receive the built-in defaults. If an explicit
 * path is supplied (or required is true), a missing file is an error.
 */
export function loadConfig(input: string | LoadConfigOptions = process.cwd()): TeamConfig {
  const options: LoadConfigOptions = typeof input === "string" ? { cwd: input } : input;
  const cwd = resolve(options.cwd ?? process.cwd());
  const configPath = resolveConfigPath(cwd, options.configPath);
  const required = options.required ?? options.configPath !== undefined;

  if (!existsSync(configPath)) {
    if (required) {
      throw new ConfigError(`ATeam configuration not found: ${configPath}`, { configPath });
    }
    return createDefaultConfig();
  }

  let source: string;
  try {
    source = readFileSync(configPath, "utf8");
  } catch (error) {
    throw new ConfigError(`Failed to read ATeam configuration: ${configPath}`, {
      configPath,
      cause: error
    });
  }

  return parseConfig(source, { source: configPath });
}

export const loadTeamConfig = loadConfig;

export function saveDefaultConfig(
  cwd: string = process.cwd(),
  options: SaveDefaultConfigOptions = {}
): string {
  const absoluteCwd = resolve(cwd);
  const configPath = resolveConfigPath(absoluteCwd, options.configPath);
  if (existsSync(configPath) && options.force !== true) {
    throw new ConfigError(`ATeam configuration already exists: ${configPath}`, { configPath });
  }

  try {
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, YAML.stringify(createDefaultConfig()), "utf8");
  } catch (error) {
    if (error instanceof ConfigError) {
      throw error;
    }
    throw new ConfigError(`Failed to write ATeam configuration: ${configPath}`, {
      configPath,
      cause: error
    });
  }
  return configPath;
}

export function initProject(
  cwd: string = process.cwd(),
  options: InitProjectOptions = {}
): InitProjectResult {
  const absoluteCwd = resolve(cwd);
  const configPath = resolveConfigPath(absoluteCwd, options.configPath);
  const existed = existsSync(configPath);
  const savedPath = saveDefaultConfig(absoluteCwd, options);
  if (options.createPromptDirectory !== false) {
    mkdirSync(join(absoluteCwd, ".ateam", "prompts"), { recursive: true });
  }
  mkdirSync(join(absoluteCwd, ".ateam", "runs"), { recursive: true });
  return {
    cwd: absoluteCwd,
    configPath: savedPath,
    config: loadConfig({
      cwd: absoluteCwd,
      configPath: savedPath,
      required: true
    }),
    created: !existed
  };
}
