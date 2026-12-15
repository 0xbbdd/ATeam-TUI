import { createHash } from "node:crypto";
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
import { isValidSemver } from "./semver.js";
import {
  PLUGIN_API_VERSION,
  type Plugin,
  type PluginActivationResult
} from "./types.js";

export const PLUGIN_MANIFEST_FILE = "plugin.json";
export const PLUGIN_STATE_FILE = "plugins.json";
export const PLUGIN_STATE_VERSION = 1;
export const ATEAM_HOST_VERSION = "0.6.0";

export type PluginSource =
  | { readonly type: "local"; readonly path: string }
  | { readonly type: "git"; readonly url?: string; readonly branch?: string }
  | { readonly type: "manifest"; readonly url: string };

export interface PluginPackageManifest {
  readonly id: string;
  readonly version: string;
  readonly apiVersion: typeof PLUGIN_API_VERSION;
  /** Relative path to the ESM module that exports `activate`. */
  readonly main: string;
  readonly description?: string;
  /** Optional SemVer range of compatible ATeam host versions (e.g. "^0.6.0"). */
  readonly ateamVersion?: string;
  /** Optional peer plugin dependencies mapped to SemVer ranges. */
  readonly dependencies?: Readonly<Record<string, string>>;
  /** Optional update source descriptor for version checking and auto-update. */
  readonly source?: PluginSource;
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

export interface PluginAutoUpdateConfig {
  readonly enabled: boolean;
  /** Interval in minutes between automatic update checks. */
  readonly intervalMinutes: number;
  /** When true, automatically apply compatible updates for unpinned plugins. */
  readonly autoApply: boolean;
  readonly lastCheckedAt?: string;
}

export interface PluginVersionRecord {
  readonly currentVersion: string;
  readonly pinnedVersion?: string;
  readonly availableVersion?: string;
  readonly latestCheckedAt?: string;
  readonly previousVersion?: string;
  readonly backupPath?: string;
  readonly integrity?: string;
  readonly updatedAt?: string;
  readonly updateError?: string;
}

export interface PluginState {
  readonly version: typeof PLUGIN_STATE_VERSION;
  readonly disabled: readonly string[];
  readonly autoUpdate?: PluginAutoUpdateConfig;
  readonly pinned?: Readonly<Record<string, string>>;
  readonly records?: Readonly<Record<string, PluginVersionRecord>>;
}

export const DEFAULT_PLUGIN_AUTO_UPDATE: PluginAutoUpdateConfig = Object.freeze({
  enabled: false,
  intervalMinutes: 60,
  autoApply: false
});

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
    // Skip internal staging/backup directories managed by the updater.
    if (entry.name.startsWith(".")) continue;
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
  const versionStamp = encodeURIComponent(pkg.manifest.version);
  const module = (await import(
    `${pathToFileURL(realMainPath).href}?v=${versionStamp}&mtime=${modified}`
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
    const autoUpdate = parseAutoUpdateConfig(parsed.autoUpdate);
    const pinned = parseStringRecord(parsed.pinned);
    const records = parseVersionRecords(parsed.records);
    return {
      version: PLUGIN_STATE_VERSION,
      disabled: [...new Set(disabled)],
      ...(autoUpdate === undefined ? {} : { autoUpdate }),
      ...(pinned === undefined ? {} : { pinned }),
      ...(records === undefined ? {} : { records })
    };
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
    ...state,
    version: PLUGIN_STATE_VERSION,
    disabled: [...disabled].sort()
  };
  await writePluginState(root, next);
  return next;
}

/**
 * Computes a deterministic SHA-256 integrity hash over all files in a plugin
 * package directory (excluding dotfiles and node_modules).
 */
export async function computePluginIntegrity(directory: string): Promise<string> {
  const hash = createHash("sha256");
  const root = await realpath(directory);
  const files: string[] = [];

  const walk = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        files.push(full);
      }
    }
  };

  await walk(root);
  for (const file of files) {
    const rel = relative(root, file).replaceAll("\\", "/");
    hash.update(`file:${rel}\0`);
    hash.update(await readFile(file));
    hash.update("\0");
  }
  return `sha256-${hash.digest("hex")}`;
}

export function parsePluginManifest(value: unknown): PluginPackageManifest {
  if (!isRecord(value)) throw new Error("plugin.json must contain an object.");
  const id = requiredString(value.id, "id");
  const version = requiredString(value.version, "version");
  if (!isValidSemver(version)) {
    throw new Error(
      `plugin.json field "version" must be valid SemVer (received "${version}").`
    );
  }
  const main = requiredString(value.main, "main");
  if (value.apiVersion !== PLUGIN_API_VERSION) {
    throw new Error(
      `unsupported plugin apiVersion ${String(value.apiVersion)}; expected ${PLUGIN_API_VERSION}`
    );
  }
  const ateamVersion =
    typeof value.ateamVersion === "string" && value.ateamVersion.trim()
      ? value.ateamVersion.trim()
      : undefined;
  const dependencies = parseDependencies(value.dependencies);
  const source = parsePluginSource(value.source);

  return {
    id,
    version,
    apiVersion: PLUGIN_API_VERSION,
    main,
    ...(typeof value.description === "string" && value.description.trim()
      ? { description: value.description.trim() }
      : {}),
    ...(ateamVersion === undefined ? {} : { ateamVersion }),
    ...(dependencies === undefined ? {} : { dependencies }),
    ...(source === undefined ? {} : { source })
  };
}

function parseDependencies(
  value: unknown
): Readonly<Record<string, string>> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new Error('plugin.json field "dependencies" must be an object.');
  }
  const out: Record<string, string> = {};
  for (const [depId, range] of Object.entries(value)) {
    if (typeof range !== "string" || range.trim().length === 0) {
      throw new Error(
        `plugin.json dependency "${depId}" must specify a non-empty SemVer range.`
      );
    }
    out[depId] = range.trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parsePluginSource(value: unknown): PluginSource | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || typeof value.type !== "string") {
    throw new Error('plugin.json field "source" must be an object with a type.');
  }
  if (value.type === "local") {
    const path = requiredString(value.path, "source.path");
    return { type: "local", path };
  }
  if (value.type === "git") {
    const url =
      typeof value.url === "string" && value.url.trim().length > 0
        ? value.url.trim()
        : undefined;
    const branch =
      typeof value.branch === "string" && value.branch.trim().length > 0
        ? value.branch.trim()
        : undefined;
    return {
      type: "git",
      ...(url === undefined ? {} : { url }),
      ...(branch === undefined ? {} : { branch })
    };
  }
  if (value.type === "manifest") {
    const url = requiredString(value.url, "source.url");
    return { type: "manifest", url };
  }
  throw new Error(
    `plugin.json field "source.type" must be "local", "git", or "manifest" (received "${value.type}").`
  );
}

function parseAutoUpdateConfig(
  value: unknown
): PluginAutoUpdateConfig | undefined {
  if (!isRecord(value)) return undefined;
  const enabled = value.enabled === true;
  const intervalRaw = Number(value.intervalMinutes);
  const intervalMinutes =
    Number.isFinite(intervalRaw) && intervalRaw >= 1
      ? Math.floor(intervalRaw)
      : DEFAULT_PLUGIN_AUTO_UPDATE.intervalMinutes;
  const autoApply = value.autoApply === true;
  const lastCheckedAt =
    typeof value.lastCheckedAt === "string" && value.lastCheckedAt.length > 0
      ? value.lastCheckedAt
      : undefined;
  return {
    enabled,
    intervalMinutes,
    autoApply,
    ...(lastCheckedAt === undefined ? {} : { lastCheckedAt })
  };
}

function parseStringRecord(
  value: unknown
): Readonly<Record<string, string>> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string" && v.trim().length > 0) {
      out[k] = v.trim();
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseVersionRecords(
  value: unknown
): Readonly<Record<string, PluginVersionRecord>> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, PluginVersionRecord> = {};
  for (const [id, raw] of Object.entries(value)) {
    if (!isRecord(raw) || typeof raw.currentVersion !== "string") continue;
    out[id] = {
      currentVersion: raw.currentVersion,
      ...(typeof raw.pinnedVersion === "string"
        ? { pinnedVersion: raw.pinnedVersion }
        : {}),
      ...(typeof raw.availableVersion === "string"
        ? { availableVersion: raw.availableVersion }
        : {}),
      ...(typeof raw.latestCheckedAt === "string"
        ? { latestCheckedAt: raw.latestCheckedAt }
        : {}),
      ...(typeof raw.previousVersion === "string"
        ? { previousVersion: raw.previousVersion }
        : {}),
      ...(typeof raw.backupPath === "string" ? { backupPath: raw.backupPath } : {}),
      ...(typeof raw.integrity === "string" ? { integrity: raw.integrity } : {}),
      ...(typeof raw.updatedAt === "string" ? { updatedAt: raw.updatedAt } : {}),
      ...(typeof raw.updateError === "string"
        ? { updateError: raw.updateError }
        : {})
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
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
