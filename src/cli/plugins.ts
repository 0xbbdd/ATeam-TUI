import { join } from "node:path";
import { ateamHome } from "../config/home.js";
import {
  PluginHost,
  createBuiltinPlugins,
  setPluginEnabled,
  type PluginHostSnapshot
} from "../plugins/index.js";

export interface PluginCommandOptions {
  home?: string;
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
  const host = new PluginHost({
    root,
    builtins: createBuiltinPlugins()
  });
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

export function formatPluginSnapshot(snapshot: PluginHostSnapshot): string {
  const lines = [`Plugin root: ${snapshot.root}`];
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
    lines.push(`${icon} ${plugin.id}@${plugin.version ?? "?"} · ${state}`);
    lines.push(`  ${plugin.path}`);
  }
  return lines.join("\n");
}

async function loadPluginHost(
  options: PluginCommandOptions
): Promise<PluginHost> {
  return new PluginHost({
    root: pluginRoot(options),
    builtins: createBuiltinPlugins()
  });
}

function pluginRoot(options: PluginCommandOptions): string {
  return join(options.home ?? ateamHome(), "plugins");
}
