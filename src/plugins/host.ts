import { join } from "node:path";
import {
  discoverPluginPackages,
  loadPluginPackage,
  readPluginState,
  type PluginDiscoveryError,
  type PluginPackage
} from "./loader.js";
import { PluginRegistry } from "./registry.js";
import {
  PLUGIN_API_VERSION,
  type Plugin,
  type PluginContributionKind
} from "./types.js";

export interface PluginHostOptions {
  root: string;
  builtins?: readonly Plugin[];
}

export interface PluginStatus {
  readonly id: string;
  readonly version: string | null;
  readonly path: string;
  readonly enabled: boolean;
  readonly loaded: boolean;
  readonly contributionCount: number;
  readonly error: string | null;
}

export interface PluginHostSnapshot {
  readonly root: string;
  readonly plugins: readonly PluginStatus[];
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
  #snapshot: PluginHostSnapshot | null = null;
  #disposed = false;

  constructor(options: PluginHostOptions) {
    this.root = options.root;
    this.#builtins = options.builtins ?? [];
  }

  async load(): Promise<PluginHostSnapshot> {
    if (this.#snapshot) return this.#snapshot;
    if (this.#disposed) throw new Error("Plugin host is disposed.");
    const discovery = await discoverPluginPackages(this.root);
    const state = await readPluginState(this.root);
    const disabled = new Set(state.disabled);
    const statuses: PluginStatus[] = [];

    for (const builtin of this.#builtins) {
      const before = this.registry.list().length;
      try {
        await this.registry.activate(builtin);
        statuses.push({
          id: builtin.manifest.id,
          version: builtin.manifest.version,
          path: "builtin",
          enabled: true,
          loaded: true,
          contributionCount: this.registry.list().length - before,
          error: null
        });
      } catch (error: unknown) {
        statuses.push({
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

    for (const plugin of discovery.plugins) {
      statuses.push(this.#placeholder(plugin, !disabled.has(plugin.manifest.id)));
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

    for (const plugin of discovery.plugins) {
      if (disabled.has(plugin.manifest.id)) continue;
      const statusIndex = statuses.findIndex(
        (status) => status.path === plugin.directory
      );
      const before = this.registry.list().length;
      try {
        const loaded = await loadPluginPackage(plugin);
        await this.registry.activate(loaded);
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
    this.#snapshot = { root: this.root, plugins: Object.freeze(statuses) };
    return this.#snapshot;
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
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
      error: null
    };
  }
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
