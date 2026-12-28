import { join } from "node:path";
import { ateamHome } from "../config/home.js";
import {
  DEFAULT_PLUGIN_AUTO_UPDATE,
  PluginHost,
  checkAllPluginUpdates,
  createBuiltinPlugins,
  pinPluginVersion,
  readPluginState,
  rollbackPlugin,
  setPluginAutoUpdate,
  setPluginEnabled,
  unpinPluginVersion,
  updateAllPlugins,
  updatePlugin,
  type PluginAutoUpdateConfig,
  type PluginFetchLike,
  type PluginHostSnapshot,
  type PluginUpdateOptions
} from "../plugins/index.js";

export interface PluginCommandOptions {
  home?: string;
  hostVersion?: string;
  fetch?: PluginFetchLike;
  now?: () => Date;
}

export async function pluginListText(
  options: PluginCommandOptions = {}
): Promise<string> {
  const host = await loadPluginHost(options);
  try {
    const snapshot = await host.load();
    return formatPluginSnapshot(snapshot);
  } finally {
    await host.dispose();
  }
}

export async function setLocalPluginEnabled(
  id: string,
  enabled: boolean,
  options: PluginCommandOptions = {}
): Promise<string> {
  const root = pluginRoot(options);
  await setPluginEnabled(root, id, enabled);
  const host = await loadPluginHost(options);
  try {
    const snapshot = await host.load();
    return [
      `${enabled ? "Enabled" : "Disabled"} ${id}.`,
      formatPluginSnapshot(snapshot)
    ].join("\n");
  } finally {
    await host.dispose();
  }
}

export async function reloadPluginsText(
  options: PluginCommandOptions = {}
): Promise<string> {
  return pluginListText(options);
}

export async function checkPluginUpdatesText(
  options: PluginCommandOptions = {}
): Promise<string> {
  const root = pluginRoot(options);
  const results = await checkAllPluginUpdates(root, updateOptionsFrom(options));
  const lines = [`Plugin root: ${root}`];
  if (results.length === 0) {
    lines.push("No local plugins found.");
    return lines.join("\n");
  }
  for (const item of results) {
    if (item.sourceType === "none") {
      lines.push(`· ${item.id}@${item.currentVersion} · no update source`);
      continue;
    }
    if (item.error) {
      lines.push(`✗ ${item.id}@${item.currentVersion} · check failed: ${item.error}`);
      continue;
    }
    if (item.updateAvailable && item.availableVersion) {
      const pinNote = item.blockedByPin
        ? ` (pinned at ${item.pinnedVersion})`
        : "";
      lines.push(
        `↑ ${item.id}@${item.currentVersion} -> ${item.availableVersion}${pinNote}`
      );
      continue;
    }
    const pinNote = item.pinnedVersion ? ` [pinned: ${item.pinnedVersion}]` : "";
    lines.push(`● ${item.id}@${item.currentVersion} · up to date${pinNote}`);
  }
  return lines.join("\n");
}

export async function updateLocalPluginsText(
  id?: string,
  options: PluginCommandOptions & { force?: boolean } = {}
): Promise<string> {
  const root = pluginRoot(options);
  const updateOpts: PluginUpdateOptions = {
    ...updateOptionsFrom(options),
    ...(options.force ? { force: true } : {})
  };
  const summaryLines: string[] = [];

  if (id) {
    const result = await updatePlugin(root, id, updateOpts);
    if (result.updated) {
      summaryLines.push(
        `Updated ${result.id}: ${result.previousVersion} -> ${result.version}.`
      );
    } else {
      summaryLines.push(
        `${result.id}@${result.version}: ${result.reason ?? "already up to date."}`
      );
    }
  } else {
    const batch = await updateAllPlugins(root, updateOpts);
    if (
      batch.updated.length === 0 &&
      batch.failed.length === 0 &&
      batch.skipped.length === 0
    ) {
      summaryLines.push("All plugins are up to date.");
    } else if (batch.updated.length === 0 && batch.failed.length === 0) {
      summaryLines.push("No plugins updated.");
    }
    for (const item of batch.updated) {
      summaryLines.push(
        `Updated ${item.id}: ${item.previousVersion} -> ${item.version}.`
      );
    }
    for (const item of batch.skipped) {
      summaryLines.push(`Skipped ${item.id}: ${item.reason}`);
    }
    for (const item of batch.failed) {
      summaryLines.push(`Failed ${item.id}: ${item.error}`);
    }
    if (batch.failed.length > 0) {
      process.exitCode = 1;
    }
  }

  const host = await loadPluginHost(options);
  try {
    const snapshot = await host.load();
    return [...summaryLines, formatPluginSnapshot(snapshot)].join("\n");
  } finally {
    await host.dispose();
  }
}

export async function rollbackLocalPluginText(
  id: string,
  options: PluginCommandOptions = {}
): Promise<string> {
  const root = pluginRoot(options);
  const result = await rollbackPlugin(root, id, {
    ...(options.now ? { now: options.now } : {})
  });
  const host = await loadPluginHost(options);
  try {
    const snapshot = await host.load();
    return [
      `Rolled back ${result.id}: ${result.fromVersion} -> ${result.toVersion}.`,
      formatPluginSnapshot(snapshot)
    ].join("\n");
  } finally {
    await host.dispose();
  }
}

export async function pinLocalPluginText(
  id: string,
  version?: string,
  options: PluginCommandOptions = {}
): Promise<string> {
  const root = pluginRoot(options);
  const next = await pinPluginVersion(root, id, version);
  const pinned = next.pinned?.[id] ?? version ?? "";
  const host = await loadPluginHost(options);
  try {
    const snapshot = await host.load();
    return [
      `Pinned ${id} at ${pinned}.`,
      formatPluginSnapshot(snapshot)
    ].join("\n");
  } finally {
    await host.dispose();
  }
}

export async function unpinLocalPluginText(
  id: string,
  options: PluginCommandOptions = {}
): Promise<string> {
  const root = pluginRoot(options);
  await unpinPluginVersion(root, id);
  const host = await loadPluginHost(options);
  try {
    const snapshot = await host.load();
    return [
      `Unpinned ${id}.`,
      formatPluginSnapshot(snapshot)
    ].join("\n");
  } finally {
    await host.dispose();
  }
}

export async function setPluginAutoUpdateText(
  patch: Partial<
    Pick<PluginAutoUpdateConfig, "enabled" | "intervalMinutes" | "autoApply">
  > = {},
  options: PluginCommandOptions = {}
): Promise<string> {
  const root = pluginRoot(options);
  const hasPatch =
    patch.enabled !== undefined ||
    patch.intervalMinutes !== undefined ||
    patch.autoApply !== undefined;
  const config = hasPatch
    ? await setPluginAutoUpdate(root, patch)
    : ((await readPluginState(root)).autoUpdate ?? DEFAULT_PLUGIN_AUTO_UPDATE);
  return formatAutoUpdateLine(config);
}

export function formatPluginSnapshot(snapshot: PluginHostSnapshot): string {
  const lines = [`Plugin root: ${snapshot.root}`];
  if (snapshot.autoUpdate) {
    lines.push(formatAutoUpdateLine(snapshot.autoUpdate));
  }
  if (snapshot.plugins.length === 0) {
    lines.push("No local plugins found.");
    return lines.join("\n");
  }
  for (const plugin of snapshot.plugins) {
    const icon = plugin.error
      ? "✗"
      : !plugin.enabled
        ? "○"
        : plugin.loaded
          ? "●"
          : "!";
    const state = plugin.error
      ? `error: ${plugin.error}`
      : !plugin.enabled
        ? "disabled"
        : plugin.loaded
          ? `loaded (${plugin.contributionCount} contribution${plugin.contributionCount === 1 ? "" : "s"})`
          : "not loaded";
    const badges: string[] = [];
    if (plugin.pinnedVersion) badges.push(`pinned: ${plugin.pinnedVersion}`);
    if (plugin.availableVersion) badges.push(`update: ${plugin.availableVersion}`);
    if (plugin.rollbackAvailable && plugin.previousVersion) {
      badges.push(`rollback: ${plugin.previousVersion}`);
    }
    const badgeSuffix = badges.length > 0 ? ` [${badges.join(" · ")}]` : "";
    lines.push(`${icon} ${plugin.id}@${plugin.version ?? "?"} · ${state}${badgeSuffix}`);
    lines.push(`  ${plugin.path}`);
  }
  return lines.join("\n");
}

function formatAutoUpdateLine(config: PluginAutoUpdateConfig): string {
  if (!config.enabled) {
    return `Auto-update: off (interval: ${config.intervalMinutes}m)`;
  }
  const mode = config.autoApply ? "auto-apply" : "notify-only";
  const last = config.lastCheckedAt ? `, last checked: ${config.lastCheckedAt}` : "";
  return `Auto-update: on (${mode}, every ${config.intervalMinutes}m${last})`;
}

async function loadPluginHost(
  options: PluginCommandOptions
): Promise<PluginHost> {
  return new PluginHost({
    root: pluginRoot(options),
    builtins: createBuiltinPlugins(),
    ...(options.hostVersion ? { hostVersion: options.hostVersion } : {}),
    updateOptions: updateOptionsFrom(options)
  });
}

function updateOptionsFrom(options: PluginCommandOptions): PluginUpdateOptions {
  return {
    ...(options.hostVersion ? { hostVersion: options.hostVersion } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.now ? { now: options.now } : {})
  };
}

function pluginRoot(options: PluginCommandOptions): string {
  return join(options.home ?? ateamHome(), "plugins");
}
