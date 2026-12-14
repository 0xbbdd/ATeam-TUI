import {
  access,
  mkdir,
  readFile,
  readdir,
  realpath,
  stat,
  writeFile
} from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  PLUGIN_API_VERSION,
  type Plugin,
  type PluginActivationResult
} from "./types.js";

export const PLUGIN_MANIFEST_FILE = "plugin.json";
export const PLUGIN_STATE_FILE = "plugins.json";
export const PLUGIN_STATE_VERSION = 1;

export interface PluginPackageManifest {
  readonly id: string;
  readonly version: string;
  readonly apiVersion: typeof PLUGIN_API_VERSION;
  /** Relative path to the ESM module that exports `activate`. */
  readonly main: string;
  readonly description?: string;
}

export interface PluginPackage {
  readonly directory: string;
  readonly manifestPath: string;
  readonly manifest: PluginPackageManifest;
}

export interface PluginDiscoveryError {
  readonly directory: string;
  readonly error: string;
}

export interface PluginDiscoveryResult {
  readonly plugins: PluginPackage[];
  readonly errors: PluginDiscoveryError[];
}

export interface PluginState {
  readonly version: typeof PLUGIN_STATE_VERSION;
  readonly disabled: readonly string[];
}

interface PluginModuleShape {
  activate?: unknown;
  default?: unknown;
  plugin?: unknown;
}

export async function discoverPluginPackages(
  root: string
): Promise<PluginDiscoveryResult> {
  await mkdir(root, { recursive: true });
  const entries = await readdir(root, { withFileTypes: true });
  const plugins: PluginPackage[] = [];
  const errors: PluginDiscoveryError[] = [];

  for (const entry of entries.sort((left, right) =>
    left.name.localeCompare(right.name)
  )) {
    if (!entry.isDirectory()) continue;
    const directory = resolve(root, entry.name);
    const manifestPath = join(directory, PLUGIN_MANIFEST_FILE);
    try {
      await access(manifestPath, constants.R_OK);
      const manifest = parsePluginManifest(
        JSON.parse(await readFile(manifestPath, "utf8"))
      );
      assertRelativeMain(manifest.main);
      plugins.push({ directory, manifestPath, manifest });
    } catch (error: unknown) {
      if (isNodeError(error, "ENOENT")) continue;
      errors.push({ directory, error: errorMessage(error) });
    }
  }

  return { plugins, errors };
}

export async function loadPluginPackage(pkg: PluginPackage): Promise<Plugin> {
  const mainPath = resolve(pkg.directory, pkg.manifest.main);
  assertInside(pkg.directory, mainPath, "Plugin entrypoint escapes its package.");
  const realMainPath = await realpath(mainPath);
  const realDirectory = await realpath(pkg.directory);
  assertInside(
    realDirectory,
    realMainPath,
    "Plugin entrypoint escapes its package through a symbolic link."
  );
  const entry = await stat(realMainPath);
  if (!entry.isFile()) {
    throw new Error(`Plugin entrypoint is not a file: ${pkg.manifest.main}`);
  }

  const modified = Math.floor(entry.mtimeMs);
  const module = (await import(
    `${pathToFileURL(realMainPath).href}?mtime=${modified}`
  )) as PluginModuleShape;
  const candidate =
    module.activate ??
    module.plugin ??
    module.default;

  let activate: (context: Parameters<Plugin["activate"]>[0]) =>
    | PluginActivationResult
    | Promise<PluginActivationResult>;
  if (typeof candidate === "function") {
    activate = candidate as typeof activate;
  } else if (
    typeof candidate === "object" &&
    candidate !== null &&
    "activate" in candidate &&
    typeof (candidate as { activate?: unknown }).activate === "function"
  ) {
    activate = (candidate as {
      activate: typeof activate;
    }).activate.bind(candidate);
  } else {
    throw new Error(
      "Plugin module must export an activate function or an object with activate()."
    );
  }

  return {
    manifest: {
      id: pkg.manifest.id,
      version: pkg.manifest.version,
      apiVersion: pkg.manifest.apiVersion
    },
    activate
  };
}

export async function readPluginState(root: string): Promise<PluginState> {
  await mkdir(root, { recursive: true });
  const statePath = join(root, PLUGIN_STATE_FILE);
  try {
    const parsed = JSON.parse(await readFile(statePath, "utf8")) as unknown;
    if (!isRecord(parsed) || parsed.version !== PLUGIN_STATE_VERSION) {
      throw new Error(`Unsupported plugin state file: ${statePath}`);
    }
    const disabled = Array.isArray(parsed.disabled)
      ? parsed.disabled.filter(
          (value): value is string => typeof value === "string"
        )
      : [];
    return { version: PLUGIN_STATE_VERSION, disabled: [...new Set(disabled)] };
  } catch (error: unknown) {
    if (isNodeError(error, "ENOENT")) {
      return { version: PLUGIN_STATE_VERSION, disabled: [] };
    }
    throw error;
  }
}

export async function writePluginState(
  root: string,
  state: PluginState
): Promise<void> {
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, PLUGIN_STATE_FILE),
    `${JSON.stringify(state, null, 2)}\n`,
    "utf8"
  );
}

export async function setPluginEnabled(
  root: string,
  id: string,
  enabled: boolean
): Promise<PluginState> {
  const discovery = await discoverPluginPackages(root);
  const plugin = discovery.plugins.find((candidate) => candidate.manifest.id === id);
  if (!plugin) {
    throw new Error(`Unknown plugin: ${id}`);
  }
  const state = await readPluginState(root);
  const disabled = new Set(state.disabled);
  if (enabled) disabled.delete(id);
  else disabled.add(id);
  const next: PluginState = {
    version: PLUGIN_STATE_VERSION,
    disabled: [...disabled].sort()
  };
  await writePluginState(root, next);
  return next;
}

function parsePluginManifest(value: unknown): PluginPackageManifest {
  if (!isRecord(value)) throw new Error("plugin.json must contain an object.");
  const id = requiredString(value.id, "id");
  const version = requiredString(value.version, "version");
  const main = requiredString(value.main, "main");
  if (value.apiVersion !== PLUGIN_API_VERSION) {
    throw new Error(
      `unsupported plugin apiVersion ${String(value.apiVersion)}; expected ${PLUGIN_API_VERSION}`
    );
  }
  return {
    id,
    version,
    apiVersion: PLUGIN_API_VERSION,
    main,
    ...(typeof value.description === "string" && value.description.trim()
      ? { description: value.description.trim() }
      : {})
  };
}

function requiredString(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.trim() !== value
  ) {
    throw new Error(`plugin.json field "${field}" must be a non-empty string.`);
  }
  return value;
}

function assertRelativeMain(main: string): void {
  if (isAbsolute(main) || main.includes("\0")) {
    throw new Error('plugin.json field "main" must be a safe relative path.');
  }
  const normalized = relative(".", resolve(".", main));
  if (
    normalized === ".." ||
    normalized.startsWith(`..${sep}`) ||
    isAbsolute(normalized)
  ) {
    throw new Error('plugin.json field "main" escapes the plugin directory.');
  }
}

function assertInside(root: string, candidate: string, message: string): void {
  const path = relative(root, candidate);
  if (path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) {
    throw new Error(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown, code: string): boolean {
  return (
    isRecord(error) &&
    error.code === code
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
