import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  ATEAM_HOST_VERSION,
  DEFAULT_PLUGIN_AUTO_UPDATE,
  discoverPluginPackages,
  loadPluginPackage,
  readPluginState,
  type PluginAutoUpdateConfig,
  type PluginDiscoveryError,
  type PluginPackage,
  type PluginSource,
  type PluginState
} from "./loader.js";
import { PluginRegistry, type ActivatedPlugin } from "./registry.js";
import { satisfiesRange } from "./semver.js";
import {
  PLUGIN_API_VERSION,
  type Plugin,
  type PluginContributionKind
} from "./types.js";
import {
  PLUGIN_BACKUP_DIR,
  checkAllPluginUpdates,
  isAutoUpdateDue,
  pinPluginVersion,
  rollbackPlugin,
  setPluginAutoUpdate,
  unpinPluginVersion,
  updateAllPlugins,
  updatePlugin,
  type PluginBatchUpdateResult,
  type PluginRollbackResult,
  type PluginUpdateCheckResult,
  type PluginUpdateOptions,
  type PluginUpdateResult
} from "./updater.js";

export interface PluginHostOptions {
  root: string;
  builtins?: readonly Plugin[];
  hostVersion?: string;
  updateOptions?: PluginUpdateOptions;
}

export interface PluginStatus {
  readonly id: string;
  readonly version: string | null;
  readonly path: string;
  readonly enabled: boolean;
  readonly loaded: boolean;
  readonly contributionCount: number;
  readonly error: string | null;
  readonly ateamVersion?: string | null;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly sourceType?: PluginSource["type"] | "none";
  readonly pinnedVersion?: string | null;
  readonly availableVersion?: string | null;
  readonly previousVersion?: string | null;
  readonly updatable?: boolean;
  readonly rollbackAvailable?: boolean;
  readonly integrity?: string | null;
}

export interface PluginHostSnapshot {
  readonly root: string;
  readonly plugins: readonly PluginStatus[];
  readonly autoUpdate?: PluginAutoUpdateConfig;
}

/**
 * Trusted in-process plugin host.
 *
 * Plugins are discovered locally under `$ATEAM_HOME/plugins`. This loader is
 * intentionally not a sandbox: only plugins the user explicitly places on disk
 * are executed.
 */
export class PluginHost {
  readonly registry = new PluginRegistry();
  readonly root: string;
  readonly #builtins: readonly Plugin[];
  readonly #hostVersion: string;
  readonly #updateOptions: PluginUpdateOptions;
  readonly #builtinStatuses = new Map<string, PluginStatus>();
  readonly #localHandles: ActivatedPlugin[] = [];
  #builtinsLoaded = false;
  #snapshot: PluginHostSnapshot | null = null;
  #autoUpdateConfig: PluginAutoUpdateConfig = DEFAULT_PLUGIN_AUTO_UPDATE;
  #autoUpdateTimer: NodeJS.Timeout | null = null;
  #autoUpdateCallback: ((snapshot: PluginHostSnapshot) => void) | undefined;
  #autoUpdaterStarted = false;
  #autoUpdateInFlight = false;
  #disposed = false;

  constructor(options: PluginHostOptions) {
    this.root = options.root;
    this.#builtins = options.builtins ?? [];
    this.#hostVersion = options.hostVersion ?? ATEAM_HOST_VERSION;
    this.#updateOptions = options.updateOptions ?? {};
  }

  get hostVersion(): string {
    return this.#hostVersion;
  }

  get snapshot(): PluginHostSnapshot | null {
    return this.#snapshot;
  }

  get autoUpdateConfig(): PluginAutoUpdateConfig {
    return this.#autoUpdateConfig;
  }

  async load(): Promise<PluginHostSnapshot> {
    if (this.#snapshot) return this.#snapshot;
    if (this.#disposed) throw new Error("Plugin host is disposed.");
    return this.#loadInternal(false);
  }

  /**
   * Re-discover and reload local plugins from disk without disrupting running
   * built-in plugins (such as the local Web UI server).
   */
  async reload(): Promise<PluginHostSnapshot> {
    if (this.#disposed) throw new Error("Plugin host is disposed.");
    return this.#loadInternal(true);
  }

  async checkUpdates(
    options: PluginUpdateOptions = {}
  ): Promise<PluginUpdateCheckResult[]> {
    if (this.#disposed) throw new Error("Plugin host is disposed.");
    const merged: PluginUpdateOptions = {
      ...this.#updateOptions,
      ...options,
      hostVersion: options.hostVersion ?? this.#hostVersion
    };
    const results = await checkAllPluginUpdates(this.root, merged);
    await this.#refreshSnapshotMetadata();
    return results;
  }

  async updatePlugin(
    id: string,
    options: PluginUpdateOptions = {}
  ): Promise<PluginUpdateResult> {
    if (this.#disposed) throw new Error("Plugin host is disposed.");
    const merged: PluginUpdateOptions = {
      ...this.#updateOptions,
      ...options,
      hostVersion: options.hostVersion ?? this.#hostVersion
    };
    const result = await updatePlugin(this.root, id, merged);
    if (result.updated) {
      await this.reload();
    } else {
      await this.#refreshSnapshotMetadata();
    }
    return result;
  }

  async updateAllPlugins(
    options: PluginUpdateOptions = {}
  ): Promise<PluginBatchUpdateResult> {
    if (this.#disposed) throw new Error("Plugin host is disposed.");
    const merged: PluginUpdateOptions = {
      ...this.#updateOptions,
      ...options,
      hostVersion: options.hostVersion ?? this.#hostVersion
    };
    const result = await updateAllPlugins(this.root, merged);
    if (result.updated.length > 0) {
      await this.reload();
    } else {
      await this.#refreshSnapshotMetadata();
    }
    return result;
  }

  async rollbackPlugin(id: string): Promise<PluginRollbackResult> {
    if (this.#disposed) throw new Error("Plugin host is disposed.");
    const result = await rollbackPlugin(this.root, id, {
      ...(this.#updateOptions.now ? { now: this.#updateOptions.now } : {}),
      ...(this.#updateOptions.maxBackups !== undefined
        ? { maxBackups: this.#updateOptions.maxBackups }
        : {})
    });
    await this.reload();
    return result;
  }

  async pinPlugin(id: string, version?: string): Promise<PluginHostSnapshot> {
    if (this.#disposed) throw new Error("Plugin host is disposed.");
    await pinPluginVersion(this.root, id, version);
    return this.#refreshSnapshotMetadata();
  }

  async unpinPlugin(id: string): Promise<PluginHostSnapshot> {
    if (this.#disposed) throw new Error("Plugin host is disposed.");
    await unpinPluginVersion(this.root, id);
    return this.#refreshSnapshotMetadata();
  }

  async setAutoUpdate(
    patch: Partial<
      Pick<PluginAutoUpdateConfig, "enabled" | "intervalMinutes" | "autoApply">
    >
  ): Promise<PluginAutoUpdateConfig> {
    if (this.#disposed) throw new Error("Plugin host is disposed.");
    const next = await setPluginAutoUpdate(this.root, patch);
    this.#autoUpdateConfig = next;
    await this.#refreshSnapshotMetadata();
    if (this.#autoUpdaterStarted) {
      this.#rescheduleAutoUpdater();
    }
    return next;
  }

  async runAutoUpdateCycle(): Promise<{
    checked: readonly PluginUpdateCheckResult[];
    updated: readonly PluginUpdateResult[];
  }> {
    if (this.#disposed) {
      return { checked: [], updated: [] };
    }
    if (this.#autoUpdateConfig.autoApply) {
      const batch = await this.updateAllPlugins();
      if (this.#snapshot) {
        this.#autoUpdateCallback?.(this.#snapshot);
      }
      return { checked: batch.checked, updated: batch.updated };
    }
    const checked = await this.checkUpdates();
    if (this.#snapshot) {
      this.#autoUpdateCallback?.(this.#snapshot);
    }
    return { checked, updated: [] };
  }

  startAutoUpdater(onReload?: (snapshot: PluginHostSnapshot) => void): void {
    if (this.#disposed) return;
    this.#autoUpdateCallback = onReload;
    this.#autoUpdaterStarted = true;
    this.#rescheduleAutoUpdater();
    if (
      this.#autoUpdateConfig.enabled &&
      isAutoUpdateDue(this.#autoUpdateConfig, this.#updateOptions.now?.())
    ) {
      void this.#runSafeAutoUpdateCycle();
    }
  }

  stopAutoUpdater(): void {
    this.#autoUpdaterStarted = false;
    if (this.#autoUpdateTimer) {
      clearInterval(this.#autoUpdateTimer);
      this.#autoUpdateTimer = null;
    }
  }

  async #runSafeAutoUpdateCycle(): Promise<void> {
    if (this.#autoUpdateInFlight || this.#disposed) return;
    this.#autoUpdateInFlight = true;
    try {
      await this.runAutoUpdateCycle();
    } catch {
      // Auto-update failures are recorded in plugin state and never crash the host.
    } finally {
      this.#autoUpdateInFlight = false;
    }
  }

  #rescheduleAutoUpdater(): void {
    if (this.#autoUpdateTimer) {
      clearInterval(this.#autoUpdateTimer);
      this.#autoUpdateTimer = null;
    }
    if (!this.#autoUpdaterStarted || !this.#autoUpdateConfig.enabled || this.#disposed) {
      return;
    }
    const intervalMs = Math.min(
      Math.max(1, this.#autoUpdateConfig.intervalMinutes) * 60_000,
      2_147_483_647
    );
    const timer = setInterval(() => {
      void this.#runSafeAutoUpdateCycle();
    }, intervalMs);
    timer.unref?.();
    this.#autoUpdateTimer = timer;
  }

  async #refreshSnapshotMetadata(): Promise<PluginHostSnapshot> {
    const state = await readPluginState(this.root);
    this.#autoUpdateConfig = state.autoUpdate ?? DEFAULT_PLUGIN_AUTO_UPDATE;
    if (!this.#snapshot) {
      return this.load();
    }
    const updatedPlugins: PluginStatus[] = [];
    for (const status of this.#snapshot.plugins) {
      if (status.path === "builtin") {
        updatedPlugins.push(status);
        continue;
      }
      const meta = await this.#buildVersionMetadata(status.id, state);
      updatedPlugins.push({
        ...status,
        ...meta
      });
    }
    this.#snapshot = {
      root: this.root,
      plugins: Object.freeze(updatedPlugins),
      autoUpdate: this.#autoUpdateConfig
    };
    return this.#snapshot;
  }

  async #loadInternal(disposeExistingLocals: boolean): Promise<PluginHostSnapshot> {
    if (!this.#builtinsLoaded) {
      this.#builtinsLoaded = true;
      for (const builtin of this.#builtins) {
        const before = this.registry.list().length;
        try {
          await this.registry.activate(builtin);
          this.#builtinStatuses.set(builtin.manifest.id, {
            id: builtin.manifest.id,
            version: builtin.manifest.version,
            path: "builtin",
            enabled: true,
            loaded: true,
            contributionCount: this.registry.list().length - before,
            error: null
          });
        } catch (error: unknown) {
          this.#builtinStatuses.set(builtin.manifest.id, {
            id: builtin.manifest.id,
            version: builtin.manifest.version,
            path: "builtin",
            enabled: true,
            loaded: false,
            contributionCount: this.registry.list().length - before,
            error: error instanceof Error ? error.message : String(error)
          });
        }
      }
    }

    if (disposeExistingLocals) {
      const handles = this.#localHandles.splice(0).reverse();
      for (const handle of handles) {
        try {
          await handle.dispose();
        } catch {
          // Keep reloading remaining plugins even if one teardown failed.
        }
      }
    }

    const discovery = await discoverPluginPackages(this.root);
    const state = await readPluginState(this.root);
    this.#autoUpdateConfig = state.autoUpdate ?? DEFAULT_PLUGIN_AUTO_UPDATE;
    const disabled = new Set(state.disabled);
    const statuses: PluginStatus[] = [...this.#builtinStatuses.values()];

    for (const plugin of discovery.plugins) {
      const meta = await this.#buildVersionMetadata(plugin.manifest.id, state);
      statuses.push({
        ...this.#placeholder(plugin, !disabled.has(plugin.manifest.id)),
        ...meta
      });
    }

    for (const error of discovery.errors) {
      statuses.push({
        id: error.directory.split(/[\\/]/).at(-1) ?? error.directory,
        version: null,
        path: error.directory,
        enabled: true,
        loaded: false,
        contributionCount: 0,
        error: error.error
      });
    }

    const enabledLocals = discovery.plugins.filter(
      (plugin) => !disabled.has(plugin.manifest.id)
    );
    const preflightErrors = new Map<string, string>();
    const compatibleLocals: PluginPackage[] = [];

    for (const plugin of enabledLocals) {
      const range = plugin.manifest.ateamVersion;
      if (range && !satisfiesRange(this.#hostVersion, range)) {
        preflightErrors.set(
          plugin.manifest.id,
          `Plugin "${plugin.manifest.id}@${plugin.manifest.version}" requires ATeam ${range} (current host: ${this.#hostVersion}).`
        );
        continue;
      }
      compatibleLocals.push(plugin);
    }

    const { ordered, errors: depErrors } = resolvePluginLoadOrder(
      compatibleLocals,
      this.#builtinStatuses
    );
    for (const [id, message] of depErrors) {
      preflightErrors.set(id, message);
    }

    for (const [id, message] of preflightErrors) {
      const statusIndex = statuses.findIndex(
        (status) => status.id === id && status.path !== "builtin"
      );
      if (statusIndex >= 0) {
        statuses[statusIndex] = {
          ...statuses[statusIndex]!,
          loaded: false,
          error: message
        };
      }
    }

    const activatedIds = new Set<string>(
      [...this.#builtinStatuses.values()]
        .filter((status) => status.loaded)
        .map((status) => status.id)
    );

    for (const plugin of ordered) {
      const statusIndex = statuses.findIndex(
        (status) => status.path === plugin.directory
      );
      const failedDep = Object.keys(plugin.manifest.dependencies ?? {}).find(
        (depId) => !activatedIds.has(depId)
      );
      if (failedDep) {
        statuses[statusIndex] = {
          ...statuses[statusIndex]!,
          loaded: false,
          error: `Dependency "${failedDep}" failed to activate.`
        };
        continue;
      }

      const before = this.registry.list().length;
      try {
        const loaded = await loadPluginPackage(plugin);
        const handle = await this.registry.activate(loaded);
        this.#localHandles.push(handle);
        activatedIds.add(plugin.manifest.id);
        const contributionCount = this.registry.list().length - before;
        statuses[statusIndex] = {
          ...statuses[statusIndex]!,
          loaded: true,
          contributionCount,
          error: null
        };
      } catch (error: unknown) {
        statuses[statusIndex] = {
          ...statuses[statusIndex]!,
          loaded: false,
          contributionCount: this.registry.list().length - before,
          error: error instanceof Error ? error.message : String(error)
        };
      }
    }

    statuses.sort((left, right) => left.id.localeCompare(right.id));
    this.#snapshot = {
      root: this.root,
      plugins: Object.freeze(statuses),
      autoUpdate: this.#autoUpdateConfig
    };
    return this.#snapshot;
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.stopAutoUpdater();
    this.#disposed = true;
    this.#localHandles.splice(0);
    await this.registry.dispose();
  }

  #placeholder(plugin: PluginPackage, enabled: boolean): PluginStatus {
    return {
      id: plugin.manifest.id,
      version: plugin.manifest.version,
      path: plugin.directory,
      enabled,
      loaded: false,
      contributionCount: 0,
      error: null,
      ateamVersion: plugin.manifest.ateamVersion ?? null,
      ...(plugin.manifest.dependencies
        ? { dependencies: plugin.manifest.dependencies }
        : {}),
      sourceType: plugin.manifest.source?.type ?? "none"
    };
  }

  async #buildVersionMetadata(
    id: string,
    state: PluginState
  ): Promise<
    Pick<
      PluginStatus,
      | "pinnedVersion"
      | "availableVersion"
      | "previousVersion"
      | "updatable"
      | "rollbackAvailable"
      | "integrity"
    >
  > {
    const record = state.records?.[id];
    const pinnedVersion = state.pinned?.[id] ?? record?.pinnedVersion ?? null;
    const availableVersion = record?.availableVersion ?? null;
    const previousVersion = record?.previousVersion ?? null;
    const integrity = record?.integrity ?? null;
    const rollbackAvailable = await this.#hasValidBackup(record?.backupPath);
    return {
      pinnedVersion,
      availableVersion,
      previousVersion,
      updatable: availableVersion !== null,
      rollbackAvailable,
      integrity
    };
  }

  async #hasValidBackup(backupPath: string | undefined): Promise<boolean> {
    if (!backupPath) return false;
    const backupRoot = resolve(this.root, PLUGIN_BACKUP_DIR);
    const candidate = resolve(backupPath);
    const rel = relative(backupRoot, candidate);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      return false;
    }
    try {
      await access(candidate, constants.R_OK);
      return true;
    } catch {
      return false;
    }
  }
}

function resolvePluginLoadOrder(
  plugins: readonly PluginPackage[],
  builtins: ReadonlyMap<string, PluginStatus>
): { ordered: PluginPackage[]; errors: Map<string, string> } {
  const byId = new Map<string, PluginPackage>();
  const errors = new Map<string, string>();
  const availableVersions = new Map<string, string>();

  for (const [id, status] of builtins) {
    if (status.loaded && status.version) {
      availableVersions.set(id, status.version);
    }
  }
  for (const pkg of plugins) {
    byId.set(pkg.manifest.id, pkg);
    availableVersions.set(pkg.manifest.id, pkg.manifest.version);
  }

  // First pass: validate direct dependency presence and SemVer ranges.
  for (const pkg of plugins) {
    const deps = pkg.manifest.dependencies;
    if (!deps) continue;
    for (const [depId, range] of Object.entries(deps)) {
      const depVersion = availableVersions.get(depId);
      if (!depVersion) {
        errors.set(
          pkg.manifest.id,
          `Missing required dependency "${depId}" (${range}).`
        );
        break;
      }
      if (!satisfiesRange(depVersion, range)) {
        errors.set(
          pkg.manifest.id,
          `Dependency "${depId}@${depVersion}" does not satisfy required range "${range}".`
        );
        break;
      }
    }
  }

  // Propagate dependency failures transitively.
  let changed = true;
  while (changed) {
    changed = false;
    for (const pkg of plugins) {
      if (errors.has(pkg.manifest.id)) continue;
      const deps = pkg.manifest.dependencies;
      if (!deps) continue;
      for (const depId of Object.keys(deps)) {
        if (errors.has(depId)) {
          errors.set(
            pkg.manifest.id,
            `Dependency "${depId}" cannot be loaded.`
          );
          changed = true;
          break;
        }
      }
    }
  }

  // Topological sort with cycle detection for remaining valid plugins.
  const ordered: PluginPackage[] = [];
  const state = new Map<string, "visiting" | "visited">();

  const visit = (pkg: PluginPackage): boolean => {
    const id = pkg.manifest.id;
    if (errors.has(id)) return false;
    const mark = state.get(id);
    if (mark === "visited") return true;
    if (mark === "visiting") {
      errors.set(id, `Circular plugin dependency detected involving "${id}".`);
      return false;
    }

    state.set(id, "visiting");
    const deps = pkg.manifest.dependencies ?? {};
    for (const depId of Object.keys(deps).sort()) {
      const depPkg = byId.get(depId);
      if (!depPkg) continue; // Built-in dependency already verified above.
      if (!visit(depPkg)) {
        if (!errors.has(id)) {
          errors.set(
            id,
            errors.get(depId)?.startsWith("Circular")
              ? `Circular plugin dependency detected involving "${id}".`
              : `Dependency "${depId}" cannot be loaded.`
          );
        }
        state.delete(id);
        return false;
      }
    }

    state.set(id, "visited");
    ordered.push(pkg);
    return true;
  };

  for (const pkg of [...plugins].sort((a, b) =>
    a.manifest.id.localeCompare(b.manifest.id)
  )) {
    visit(pkg);
  }

  return { ordered, errors };
}

export function pluginRoot(home: string): string {
  return join(home, "plugins");
}

export function pluginErrors(snapshot: PluginHostSnapshot): PluginDiscoveryError[] {
  return snapshot.plugins
    .filter((plugin) => plugin.error !== null)
    .map((plugin) => ({ directory: plugin.path, error: plugin.error! }));
}

export function contributionKinds(): readonly PluginContributionKind[] {
  return ["panel", "tool", "command", "hook", "harness"] as const;
}

export { PLUGIN_API_VERSION };
