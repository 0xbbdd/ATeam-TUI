import { createHash, randomUUID } from "node:crypto";
import { execFile as execFileCb } from "node:child_process";
import { constants } from "node:fs";
import {
  access,
  cp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  ATEAM_HOST_VERSION,
  DEFAULT_PLUGIN_AUTO_UPDATE,
  PLUGIN_MANIFEST_FILE,
  PLUGIN_STATE_VERSION,
  computePluginIntegrity,
  discoverPluginPackages,
  loadPluginPackage,
  parsePluginManifest,
  readPluginState,
  writePluginState,
  type PluginAutoUpdateConfig,
  type PluginPackage,
  type PluginPackageManifest,
  type PluginSource,
  type PluginState,
  type PluginVersionRecord
} from "./loader.js";
import { isNewerVersion, isValidSemver, satisfiesRange } from "./semver.js";
import { PLUGIN_API_VERSION } from "./types.js";

const execFile = promisify(execFileCb);

export const PLUGIN_STAGING_DIR = ".staging";
export const PLUGIN_BACKUP_DIR = ".backups";
export const DEFAULT_MAX_BACKUPS = 3;

export interface PluginReleaseFile {
  readonly path: string;
  readonly url: string;
  readonly sha256?: string;
}

export interface PluginReleaseManifest {
  readonly id?: string;
  readonly version: string;
  readonly apiVersion: typeof PLUGIN_API_VERSION;
  readonly main?: string;
  readonly description?: string;
  readonly ateamVersion?: string;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly source?: PluginSource;
  readonly entrypointUrl?: string;
  readonly sha256?: string;
  readonly files?: readonly PluginReleaseFile[];
}

export interface PluginFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText?: string;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type PluginFetchLike = (input: string) => Promise<PluginFetchResponse>;

export interface PluginUpdateOptions {
  readonly hostVersion?: string;
  readonly force?: boolean;
  readonly maxBackups?: number;
  readonly fetch?: PluginFetchLike;
  readonly now?: () => Date;
}

export interface PluginUpdateCheckResult {
  readonly id: string;
  readonly currentVersion: string;
  readonly availableVersion: string | null;
  readonly updateAvailable: boolean;
  readonly compatible: boolean;
  readonly pinnedVersion: string | null;
  readonly blockedByPin: boolean;
  readonly sourceType: PluginSource["type"] | "none";
  readonly error?: string;
}

export interface PluginUpdateResult {
  readonly id: string;
  readonly previousVersion: string;
  readonly version: string;
  readonly updated: boolean;
  readonly backupPath: string | null;
  readonly integrity: string;
  readonly reason?: string;
}

export interface PluginBatchUpdateResult {
  readonly checked: readonly PluginUpdateCheckResult[];
  readonly updated: readonly PluginUpdateResult[];
  readonly skipped: readonly { readonly id: string; readonly reason: string }[];
  readonly failed: readonly { readonly id: string; readonly error: string }[];
}

export interface PluginRollbackResult {
  readonly id: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly integrity: string;
}

interface ResolvedRemoteRelease {
  readonly sourceType: PluginSource["type"];
  readonly manifest: PluginPackageManifest;
  readonly localSourceDir?: string;
  readonly releaseManifest?: PluginReleaseManifest;
}

export function isAutoUpdateDue(
  config: PluginAutoUpdateConfig,
  now: Date = new Date()
): boolean {
  if (!config.enabled) return false;
  if (!config.lastCheckedAt) return true;
  const last = Date.parse(config.lastCheckedAt);
  if (!Number.isFinite(last)) return true;
  return now.getTime() - last >= config.intervalMinutes * 60_000;
}

export async function checkPluginUpdate(
  pkg: PluginPackage,
  state: PluginState,
  options: PluginUpdateOptions = {}
): Promise<PluginUpdateCheckResult> {
  const id = pkg.manifest.id;
  const currentVersion = pkg.manifest.version;
  const pinnedVersion = state.pinned?.[id] ?? null;
  const source = pkg.manifest.source;

  if (!source) {
    return {
      id,
      currentVersion,
      availableVersion: null,
      updateAvailable: false,
      compatible: true,
      pinnedVersion,
      blockedByPin: false,
      sourceType: "none"
    };
  }

  try {
    const remote = await inspectRemoteRelease(pkg, options);
    const hostVersion = options.hostVersion ?? ATEAM_HOST_VERSION;
    const compatError = checkHostCompatibility(remote.manifest, hostVersion);
    const compatible = compatError === null;
    const remoteVersion = remote.manifest.version;
    const updateAvailable = isNewerVersion(remoteVersion, currentVersion);
    const blockedByPin = pinnedVersion !== null && updateAvailable;

    return {
      id,
      currentVersion,
      availableVersion: updateAvailable ? remoteVersion : null,
      updateAvailable,
      compatible,
      pinnedVersion,
      blockedByPin,
      sourceType: source.type,
      ...(compatError ? { error: compatError } : {})
    };
  } catch (error: unknown) {
    return {
      id,
      currentVersion,
      availableVersion: null,
      updateAvailable: false,
      compatible: false,
      pinnedVersion,
      blockedByPin: false,
      sourceType: source.type,
      error: errorMessage(error)
    };
  }
}

export async function checkAllPluginUpdates(
  root: string,
  options: PluginUpdateOptions = {}
): Promise<PluginUpdateCheckResult[]> {
  const discovery = await discoverPluginPackages(root);
  const state = await readPluginState(root);
  const nowIso = (options.now?.() ?? new Date()).toISOString();
  const results: PluginUpdateCheckResult[] = [];
  const nextRecords: Record<string, PluginVersionRecord> = {
    ...(state.records ?? {})
  };

  for (const pkg of discovery.plugins) {
    const result = await checkPluginUpdate(pkg, state, options);
    results.push(result);
    const existing = nextRecords[pkg.manifest.id];
    const nextRecord: PluginVersionRecord = {
      ...(existing ?? {}),
      currentVersion: pkg.manifest.version,
      latestCheckedAt: nowIso
    };
    const mutable: Record<string, unknown> = { ...nextRecord };
    if (result.pinnedVersion) {
      mutable.pinnedVersion = result.pinnedVersion;
    } else {
      delete mutable.pinnedVersion;
    }
    if (result.updateAvailable && result.availableVersion && result.compatible) {
      mutable.availableVersion = result.availableVersion;
    } else {
      delete mutable.availableVersion;
    }
    if (result.error) {
      mutable.updateError = result.error;
    } else {
      delete mutable.updateError;
    }
    nextRecords[pkg.manifest.id] = mutable as unknown as PluginVersionRecord;
  }

  const nextAutoUpdate: PluginAutoUpdateConfig = {
    ...(state.autoUpdate ?? DEFAULT_PLUGIN_AUTO_UPDATE),
    lastCheckedAt: nowIso
  };

  await writePluginState(root, {
    ...state,
    version: PLUGIN_STATE_VERSION,
    autoUpdate: nextAutoUpdate,
    records: nextRecords
  });

  return results;
}

export async function updatePlugin(
  root: string,
  id: string,
  options: PluginUpdateOptions = {}
): Promise<PluginUpdateResult> {
  const discovery = await discoverPluginPackages(root);
  const pkg = discovery.plugins.find((candidate) => candidate.manifest.id === id);
  if (!pkg) {
    throw new Error(`Unknown plugin: ${id}`);
  }

  const state = await readPluginState(root);
  const pinnedVersion = state.pinned?.[id] ?? null;
  if (pinnedVersion && !options.force) {
    throw new Error(
      `Plugin "${id}" is pinned at ${pinnedVersion}. Unpin it or pass --force to update.`
    );
  }

  if (!pkg.manifest.source) {
    throw new Error(
      `Plugin "${id}" does not define an update source in ${PLUGIN_MANIFEST_FILE}.`
    );
  }

  const hostVersion = options.hostVersion ?? ATEAM_HOST_VERSION;
  const remote = await inspectRemoteRelease(pkg, options);
  const compatError = checkHostCompatibility(remote.manifest, hostVersion);
  if (compatError) {
    throw new Error(compatError);
  }

  const previousVersion = pkg.manifest.version;
  const nextVersion = remote.manifest.version;
  if (!isNewerVersion(nextVersion, previousVersion) && !options.force) {
    const integrity = await computePluginIntegrity(pkg.directory);
    return {
      id,
      previousVersion,
      version: previousVersion,
      updated: false,
      backupPath: state.records?.[id]?.backupPath ?? null,
      integrity,
      reason: "Already up to date."
    };
  }

  const safeId = sanitizeId(id);
  const stagingRoot = resolve(root, PLUGIN_STAGING_DIR);
  const backupRoot = resolve(root, PLUGIN_BACKUP_DIR);
  const stagingDir = resolve(stagingRoot, `${safeId}-${randomUUID()}`);
  assertInside(stagingRoot, stagingDir, "Staging directory escapes plugin staging root.");
  await mkdir(stagingDir, { recursive: true });

  const now = options.now?.() ?? new Date();
  const timestamp = now.toISOString().replaceAll(/[:.]/g, "-");
  const pluginBackupDir = resolve(backupRoot, safeId);
  const backupPath = resolve(
    pluginBackupDir,
    `${timestamp}-${sanitizeId(previousVersion)}-${randomUUID().slice(0, 8)}`
  );
  assertInside(backupRoot, backupPath, "Backup path escapes plugin backup root.");

  try {
    await stageRemoteRelease(pkg, remote, stagingDir, options);

    const stagedManifestPath = join(stagingDir, PLUGIN_MANIFEST_FILE);
    const stagedManifest = parsePluginManifest(
      JSON.parse(await readFile(stagedManifestPath, "utf8"))
    );
    if (stagedManifest.id !== id) {
      throw new Error(
        `Staged plugin id "${stagedManifest.id}" does not match installed id "${id}".`
      );
    }
    const stagedCompatError = checkHostCompatibility(stagedManifest, hostVersion);
    if (stagedCompatError) {
      throw new Error(stagedCompatError);
    }

    // Smoke-import the staged package before touching the live plugin directory.
    await loadPluginPackage({
      directory: stagingDir,
      manifestPath: stagedManifestPath,
      manifest: stagedManifest
    });

    const integrity = await computePluginIntegrity(stagingDir);

    await mkdir(pluginBackupDir, { recursive: true });
    await rename(pkg.directory, backupPath);
    try {
      await rename(stagingDir, pkg.directory);
    } catch (swapError: unknown) {
      try {
        await rename(backupPath, pkg.directory);
      } catch {
        // Best-effort restore before rethrowing.
      }
      throw swapError;
    }

    await pruneOldBackups(
      pluginBackupDir,
      Math.max(1, options.maxBackups ?? DEFAULT_MAX_BACKUPS),
      backupPath
    );

    const nextRecords: Record<string, PluginVersionRecord> = {
      ...(state.records ?? {})
    };
    const nextRecord: PluginVersionRecord = {
      currentVersion: stagedManifest.version,
      ...(pinnedVersion ? { pinnedVersion } : {}),
      latestCheckedAt: now.toISOString(),
      previousVersion,
      backupPath,
      integrity,
      updatedAt: now.toISOString()
    };
    nextRecords[id] = nextRecord;

    await writePluginState(root, {
      ...state,
      version: PLUGIN_STATE_VERSION,
      records: nextRecords
    });

    return {
      id,
      previousVersion,
      version: stagedManifest.version,
      updated: true,
      backupPath,
      integrity
    };
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function updateAllPlugins(
  root: string,
  options: PluginUpdateOptions = {}
): Promise<PluginBatchUpdateResult> {
  const checked = await checkAllPluginUpdates(root, options);
  const updated: PluginUpdateResult[] = [];
  const skipped: { id: string; reason: string }[] = [];
  const failed: { id: string; error: string }[] = [];

  for (const check of checked) {
    if (check.sourceType === "none") {
      skipped.push({ id: check.id, reason: "No update source configured." });
      continue;
    }
    if (check.error) {
      failed.push({ id: check.id, error: check.error });
      continue;
    }
    if (!check.updateAvailable && !options.force) {
      skipped.push({ id: check.id, reason: "Already up to date." });
      continue;
    }
    if (check.blockedByPin && !options.force) {
      skipped.push({
        id: check.id,
        reason: `Pinned at ${check.pinnedVersion}.`
      });
      continue;
    }
    if (!check.compatible) {
      failed.push({
        id: check.id,
        error: check.error ?? "Incompatible release."
      });
      continue;
    }

    try {
      const result = await updatePlugin(root, check.id, options);
      if (result.updated) updated.push(result);
      else skipped.push({ id: check.id, reason: result.reason ?? "No update applied." });
    } catch (error: unknown) {
      failed.push({ id: check.id, error: errorMessage(error) });
    }
  }

  return { checked, updated, skipped, failed };
}

export async function rollbackPlugin(
  root: string,
  id: string,
  options: Pick<PluginUpdateOptions, "now" | "maxBackups"> = {}
): Promise<PluginRollbackResult> {
  const discovery = await discoverPluginPackages(root);
  const pkg = discovery.plugins.find((candidate) => candidate.manifest.id === id);
  if (!pkg) {
    throw new Error(`Unknown plugin: ${id}`);
  }

  const state = await readPluginState(root);
  const record = state.records?.[id];
  const backupPath = record?.backupPath;
  if (!backupPath) {
    throw new Error(`No rollback backup available for plugin "${id}".`);
  }

  const backupRoot = resolve(root, PLUGIN_BACKUP_DIR);
  const resolvedBackup = resolve(backupPath);
  assertInside(backupRoot, resolvedBackup, "Backup path escapes plugin backup root.");
  await access(resolvedBackup, constants.R_OK);

  const backupManifestPath = join(resolvedBackup, PLUGIN_MANIFEST_FILE);
  const backupManifest = parsePluginManifest(
    JSON.parse(await readFile(backupManifestPath, "utf8"))
  );
  if (backupManifest.id !== id) {
    throw new Error(
      `Backup plugin id "${backupManifest.id}" does not match "${id}".`
    );
  }

  const safeId = sanitizeId(id);
  const stagingRoot = resolve(root, PLUGIN_STAGING_DIR);
  const stagingDir = resolve(stagingRoot, `${safeId}-rollback-${randomUUID()}`);
  assertInside(stagingRoot, stagingDir, "Staging directory escapes plugin staging root.");

  const now = options.now?.() ?? new Date();
  const timestamp = now.toISOString().replaceAll(/[:.]/g, "-");
  const fromVersion = pkg.manifest.version;
  const pluginBackupDir = resolve(backupRoot, safeId);
  const previousSnapshotPath = resolve(
    pluginBackupDir,
    `${timestamp}-${sanitizeId(fromVersion)}-${randomUUID().slice(0, 8)}`
  );
  assertInside(
    backupRoot,
    previousSnapshotPath,
    "Backup path escapes plugin backup root."
  );

  try {
    await mkdir(stagingRoot, { recursive: true });
    await cp(resolvedBackup, stagingDir, { recursive: true });

    await loadPluginPackage({
      directory: stagingDir,
      manifestPath: join(stagingDir, PLUGIN_MANIFEST_FILE),
      manifest: backupManifest
    });

    const integrity = await computePluginIntegrity(stagingDir);

    await mkdir(pluginBackupDir, { recursive: true });
    await rename(pkg.directory, previousSnapshotPath);
    try {
      await rename(stagingDir, pkg.directory);
    } catch (swapError: unknown) {
      try {
        await rename(previousSnapshotPath, pkg.directory);
      } catch {
        // Best-effort restore before rethrowing.
      }
      throw swapError;
    }

    await pruneOldBackups(
      pluginBackupDir,
      Math.max(1, options.maxBackups ?? DEFAULT_MAX_BACKUPS),
      previousSnapshotPath
    );

    const pinnedVersion = state.pinned?.[id];
    const nextRecords: Record<string, PluginVersionRecord> = {
      ...(state.records ?? {}),
      [id]: {
        currentVersion: backupManifest.version,
        ...(pinnedVersion ? { pinnedVersion } : {}),
        previousVersion: fromVersion,
        backupPath: previousSnapshotPath,
        integrity,
        updatedAt: now.toISOString()
      }
    };

    await writePluginState(root, {
      ...state,
      version: PLUGIN_STATE_VERSION,
      records: nextRecords
    });

    return {
      id,
      fromVersion,
      toVersion: backupManifest.version,
      integrity
    };
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function pinPluginVersion(
  root: string,
  id: string,
  version?: string
): Promise<PluginState> {
  const discovery = await discoverPluginPackages(root);
  const pkg = discovery.plugins.find((candidate) => candidate.manifest.id === id);
  if (!pkg) {
    throw new Error(`Unknown plugin: ${id}`);
  }
  const targetVersion = version?.trim() || pkg.manifest.version;
  if (!isValidSemver(targetVersion)) {
    throw new Error(`Pinned version must be valid SemVer (received "${targetVersion}").`);
  }

  const state = await readPluginState(root);
  const pinned: Record<string, string> = {
    ...(state.pinned ?? {}),
    [id]: targetVersion
  };
  const existingRecord = state.records?.[id];
  const records: Record<string, PluginVersionRecord> = {
    ...(state.records ?? {}),
    [id]: {
      ...(existingRecord ?? { currentVersion: pkg.manifest.version }),
      currentVersion: pkg.manifest.version,
      pinnedVersion: targetVersion
    }
  };
  const next: PluginState = {
    ...state,
    version: PLUGIN_STATE_VERSION,
    pinned,
    records
  };
  await writePluginState(root, next);
  return next;
}

export async function unpinPluginVersion(
  root: string,
  id: string
): Promise<PluginState> {
  const discovery = await discoverPluginPackages(root);
  const pkg = discovery.plugins.find((candidate) => candidate.manifest.id === id);
  if (!pkg) {
    throw new Error(`Unknown plugin: ${id}`);
  }

  const state = await readPluginState(root);
  const pinned: Record<string, string> = { ...(state.pinned ?? {}) };
  delete pinned[id];

  const records: Record<string, PluginVersionRecord> = { ...(state.records ?? {}) };
  if (records[id]) {
    const copy: Record<string, unknown> = { ...records[id] };
    delete copy.pinnedVersion;
    records[id] = copy as unknown as PluginVersionRecord;
  }

  const next: PluginState = {
    ...state,
    version: PLUGIN_STATE_VERSION,
    ...(Object.keys(pinned).length > 0 ? { pinned } : {}),
    ...(Object.keys(records).length > 0 ? { records } : {})
  };
  if (Object.keys(pinned).length === 0) {
    delete (next as { pinned?: unknown }).pinned;
  }
  await writePluginState(root, next);
  return next;
}

export async function setPluginAutoUpdate(
  root: string,
  patch: Partial<Pick<PluginAutoUpdateConfig, "enabled" | "intervalMinutes" | "autoApply">>
): Promise<PluginAutoUpdateConfig> {
  const state = await readPluginState(root);
  const current = state.autoUpdate ?? DEFAULT_PLUGIN_AUTO_UPDATE;
  let intervalMinutes = current.intervalMinutes;
  if (patch.intervalMinutes !== undefined) {
    if (!Number.isFinite(patch.intervalMinutes) || patch.intervalMinutes < 1) {
      throw new Error("Auto-update intervalMinutes must be a positive integer.");
    }
    intervalMinutes = Math.floor(patch.intervalMinutes);
  }
  const nextConfig: PluginAutoUpdateConfig = {
    enabled: patch.enabled ?? current.enabled,
    intervalMinutes,
    autoApply: patch.autoApply ?? current.autoApply,
    ...(current.lastCheckedAt ? { lastCheckedAt: current.lastCheckedAt } : {})
  };

  await writePluginState(root, {
    ...state,
    version: PLUGIN_STATE_VERSION,
    autoUpdate: nextConfig
  });
  return nextConfig;
}

async function inspectRemoteRelease(
  pkg: PluginPackage,
  options: PluginUpdateOptions
): Promise<ResolvedRemoteRelease> {
  const source = pkg.manifest.source;
  if (!source) {
    throw new Error(`Plugin "${pkg.manifest.id}" has no update source.`);
  }

  if (source.type === "local") {
    const sourceDir = isAbsolute(source.path)
      ? resolve(source.path)
      : resolve(pkg.directory, source.path);
    const manifestPath = join(sourceDir, PLUGIN_MANIFEST_FILE);
    const manifest = parsePluginManifest(
      JSON.parse(await readFile(manifestPath, "utf8"))
    );
    return { sourceType: "local", manifest, localSourceDir: sourceDir };
  }

  if (source.type === "git") {
    const fetchArgs = ["fetch", "--quiet"];
    if (source.url) {
      fetchArgs.push(source.url);
      if (source.branch) fetchArgs.push(source.branch);
    } else if (source.branch) {
      fetchArgs.push("origin", source.branch);
    }
    await execFile("git", fetchArgs, { cwd: pkg.directory });
    const { stdout } = await execFile(
      "git",
      ["show", `FETCH_HEAD:${PLUGIN_MANIFEST_FILE}`],
      { cwd: pkg.directory }
    );
    const manifest = parsePluginManifest(JSON.parse(stdout));
    return { sourceType: "git", manifest };
  }

  // source.type === "manifest"
  const rawText = await readRemoteText(source.url, options.fetch);
  const parsed = parseReleaseManifest(JSON.parse(rawText), pkg.manifest);
  const manifest = parsePluginManifest({
    id: parsed.id ?? pkg.manifest.id,
    version: parsed.version,
    apiVersion: parsed.apiVersion,
    main: parsed.main ?? pkg.manifest.main,
    ...(parsed.description ?? pkg.manifest.description
      ? { description: parsed.description ?? pkg.manifest.description }
      : {}),
    ...(parsed.ateamVersion ? { ateamVersion: parsed.ateamVersion } : {}),
    ...(parsed.dependencies ? { dependencies: parsed.dependencies } : {}),
    source: parsed.source ?? pkg.manifest.source
  });
  return { sourceType: "manifest", manifest, releaseManifest: parsed };
}

async function stageRemoteRelease(
  pkg: PluginPackage,
  remote: ResolvedRemoteRelease,
  stagingDir: string,
  options: PluginUpdateOptions
): Promise<void> {
  if (remote.sourceType === "local") {
    if (!remote.localSourceDir) {
      throw new Error("Local source directory missing.");
    }
    await copyPackageContents(remote.localSourceDir, stagingDir);
    return;
  }

  if (remote.sourceType === "git") {
    const gitDir = join(pkg.directory, ".git");
    await cp(gitDir, join(stagingDir, ".git"), { recursive: true });
    await execFile("git", ["reset", "--hard", "FETCH_HEAD"], { cwd: stagingDir });
    return;
  }

  const release = remote.releaseManifest;
  if (!release) {
    throw new Error("Release manifest missing.");
  }
  const sourceUrl = pkg.manifest.source?.type === "manifest" ? pkg.manifest.source.url : "";
  let wroteManifest = false;

  if (release.files && release.files.length > 0) {
    for (const file of release.files) {
      assertSafeRelativePath(file.path);
      const targetPath = resolve(stagingDir, file.path);
      assertInside(stagingDir, targetPath, `Release file "${file.path}" escapes plugin directory.`);
      const resolvedUrl = resolveReleaseAssetUrl(sourceUrl, file.url);
      const bytes = await readRemoteBytes(resolvedUrl, options.fetch);
      if (file.sha256) {
        verifySha256(bytes, file.sha256, file.path);
      }
      await mkdir(dirname(targetPath), { recursive: true });
      await writeFile(targetPath, bytes);
      if (file.path === PLUGIN_MANIFEST_FILE) wroteManifest = true;
    }
  } else if (release.entrypointUrl) {
    const mainPath = remote.manifest.main;
    assertSafeRelativePath(mainPath);
    const targetPath = resolve(stagingDir, mainPath);
    assertInside(stagingDir, targetPath, `Entrypoint "${mainPath}" escapes plugin directory.`);
    const resolvedUrl = resolveReleaseAssetUrl(sourceUrl, release.entrypointUrl);
    const bytes = await readRemoteBytes(resolvedUrl, options.fetch);
    if (release.sha256) {
      verifySha256(bytes, release.sha256, mainPath);
    }
    await mkdir(dirname(targetPath), { recursive: true });
    await writeFile(targetPath, bytes);
  } else {
    throw new Error(
      `Release manifest for "${pkg.manifest.id}" must specify either "files" or "entrypointUrl".`
    );
  }

  if (!wroteManifest) {
    await writeFile(
      join(stagingDir, PLUGIN_MANIFEST_FILE),
      `${JSON.stringify(remote.manifest, null, 2)}\n`,
      "utf8"
    );
  }
}

async function copyPackageContents(srcDir: string, destDir: string): Promise<void> {
  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const from = join(srcDir, entry.name);
    const to = join(destDir, entry.name);
    if (entry.isDirectory()) {
      await mkdir(to, { recursive: true });
      await copyPackageContents(from, to);
    } else if (entry.isFile()) {
      await cp(from, to);
    }
  }
}

function checkHostCompatibility(
  manifest: PluginPackageManifest,
  hostVersion: string
): string | null {
  if (manifest.apiVersion !== PLUGIN_API_VERSION) {
    return `Unsupported plugin apiVersion ${String(manifest.apiVersion)}; expected ${PLUGIN_API_VERSION}.`;
  }
  if (manifest.ateamVersion && !satisfiesRange(hostVersion, manifest.ateamVersion)) {
    return `Plugin "${manifest.id}@${manifest.version}" requires ATeam ${manifest.ateamVersion} (current host: ${hostVersion}).`;
  }
  return null;
}

function parseReleaseManifest(
  value: unknown,
  fallback: PluginPackageManifest
): PluginReleaseManifest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Release manifest must be a JSON object.");
  }
  const obj = value as Record<string, unknown>;
  if (typeof obj.version !== "string" || !isValidSemver(obj.version.trim())) {
    throw new Error(
      `Release manifest field "version" must be valid SemVer (received "${String(obj.version)}").`
    );
  }
  if (obj.apiVersion !== PLUGIN_API_VERSION) {
    throw new Error(
      `Unsupported release apiVersion ${String(obj.apiVersion)}; expected ${PLUGIN_API_VERSION}.`
    );
  }

  let files: PluginReleaseFile[] | undefined;
  if (obj.files !== undefined) {
    if (!Array.isArray(obj.files)) {
      throw new Error('Release manifest field "files" must be an array.');
    }
    files = obj.files.map((item, idx) => {
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        throw new Error(`Release manifest files[${idx}] must be an object.`);
      }
      const rec = item as Record<string, unknown>;
      if (typeof rec.path !== "string" || rec.path.trim().length === 0) {
        throw new Error(`Release manifest files[${idx}].path must be a non-empty string.`);
      }
      if (typeof rec.url !== "string" || rec.url.trim().length === 0) {
        throw new Error(`Release manifest files[${idx}].url must be a non-empty string.`);
      }
      return {
        path: rec.path.trim(),
        url: rec.url.trim(),
        ...(typeof rec.sha256 === "string" && rec.sha256.trim().length > 0
          ? { sha256: rec.sha256.trim() }
          : {})
      };
    });
  }

  return {
    id: typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : fallback.id,
    version: obj.version.trim(),
    apiVersion: PLUGIN_API_VERSION,
    ...(typeof obj.main === "string" && obj.main.trim() ? { main: obj.main.trim() } : {}),
    ...(typeof obj.description === "string" && obj.description.trim()
      ? { description: obj.description.trim() }
      : {}),
    ...(typeof obj.ateamVersion === "string" && obj.ateamVersion.trim()
      ? { ateamVersion: obj.ateamVersion.trim() }
      : {}),
    ...(typeof obj.dependencies === "object" &&
    obj.dependencies !== null &&
    !Array.isArray(obj.dependencies)
      ? { dependencies: obj.dependencies as Record<string, string> }
      : {}),
    ...(typeof obj.entrypointUrl === "string" && obj.entrypointUrl.trim()
      ? { entrypointUrl: obj.entrypointUrl.trim() }
      : {}),
    ...(typeof obj.sha256 === "string" && obj.sha256.trim()
      ? { sha256: obj.sha256.trim() }
      : {}),
    ...(files ? { files } : {})
  };
}

async function readRemoteText(
  url: string,
  customFetch?: PluginFetchLike
): Promise<string> {
  if (url.startsWith("file://")) {
    return readFile(fileURLToPath(url), "utf8");
  }
  const fetchFn = customFetch ?? (globalThis.fetch as unknown as PluginFetchLike | undefined);
  if (!fetchFn) {
    throw new Error("HTTP fetch is unavailable in this environment.");
  }
  const res = await fetchFn(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch ${url}: HTTP ${res.status} ${res.statusText ?? ""}`.trim());
  }
  return res.text();
}

async function readRemoteBytes(
  url: string,
  customFetch?: PluginFetchLike
): Promise<Buffer> {
  if (url.startsWith("file://")) {
    return readFile(fileURLToPath(url));
  }
  const fetchFn = customFetch ?? (globalThis.fetch as unknown as PluginFetchLike | undefined);
  if (!fetchFn) {
    throw new Error("HTTP fetch is unavailable in this environment.");
  }
  const res = await fetchFn(url);
  if (!res.ok) {
    throw new Error(`Failed to download ${url}: HTTP ${res.status} ${res.statusText ?? ""}`.trim());
  }
  return Buffer.from(await res.arrayBuffer());
}

function resolveReleaseAssetUrl(manifestUrl: string, assetUrl: string): string {
  if (/^(https?|file):\/\//i.test(assetUrl)) return assetUrl;
  return new URL(assetUrl, manifestUrl).href;
}

function verifySha256(bytes: Buffer, expected: string, label: string): void {
  const normalizedExpected = expected.replace(/^sha256-/i, "").toLowerCase();
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== normalizedExpected) {
    throw new Error(
      `SHA-256 verification failed for "${label}" (expected ${normalizedExpected}, got ${actual}).`
    );
  }
}

async function pruneOldBackups(
  pluginBackupDir: string,
  maxBackups: number,
  keepPath: string
): Promise<void> {
  const entries = await readdir(pluginBackupDir, { withFileTypes: true });
  const dirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => resolve(pluginBackupDir, entry.name))
    .sort((a, b) => b.localeCompare(a));

  let kept = 0;
  for (const dir of dirs) {
    if (dir === resolve(keepPath)) {
      kept += 1;
      continue;
    }
    if (kept < maxBackups) {
      kept += 1;
      continue;
    }
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function sanitizeId(value: string): string {
  return value.replaceAll(/[^a-zA-Z0-9._-]+/g, "_");
}

function assertSafeRelativePath(filePath: string): void {
  if (isAbsolute(filePath) || filePath.includes("\0")) {
    throw new Error(`Unsafe plugin file path: ${filePath}`);
  }
  const normalized = relative(".", resolve(".", filePath));
  if (
    normalized === ".." ||
    normalized.startsWith(`..${sep}`) ||
    isAbsolute(normalized)
  ) {
    throw new Error(`Plugin file path escapes target directory: ${filePath}`);
  }
}

function assertInside(root: string, candidate: string, message: string): void {
  const rel = relative(root, candidate);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(message);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
