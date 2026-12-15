import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkPluginUpdatesText,
  pinLocalPluginText,
  pluginListText,
  rollbackLocalPluginText,
  setLocalPluginEnabled,
  setPluginAutoUpdateText,
  unpinLocalPluginText,
  updateLocalPluginsText
} from "../../src/cli/plugins.js";
import { PLUGIN_API_VERSION } from "../../src/plugins/index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  );
});

async function homeWithPlugin(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "ateam-cli-plugins-"));
  tempDirs.push(home);
  const directory = join(home, "plugins", "hello");
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "plugin.json"),
    JSON.stringify({
      id: "@local/hello",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      main: "./index.mjs"
    }),
    "utf8"
  );
  await writeFile(
    join(directory, "index.mjs"),
    `export function activate(ctx) {
      ctx.register({
        kind: "command",
        id: "hello",
        name: "hello",
        description: "hello",
        execute: () => "hello"
      });
    }`,
    "utf8"
  );
  return home;
}

describe("CLI plugin management", () => {
  it("lists, disables and re-enables local plugins", async () => {
    const home = await homeWithPlugin();

    const listed = await pluginListText({ home });
    expect(listed).toContain("@local/hello@1.0.0");
    expect(listed).toContain("loaded (1 contribution)");

    const disabled = await setLocalPluginEnabled("@local/hello", false, { home });
    expect(disabled).toContain("Disabled @local/hello.");
    expect(disabled).toContain("@local/hello@1.0.0 · disabled");

    const enabled = await setLocalPluginEnabled("@local/hello", true, { home });
    expect(enabled).toContain("Enabled @local/hello.");
    expect(enabled).toContain("loaded (1 contribution)");
  });

  it("reports unknown plugin ids", async () => {
    const home = await homeWithPlugin();
    await expect(
      setLocalPluginEnabled("@local/missing", false, { home })
    ).rejects.toThrow("Unknown plugin: @local/missing");
  });

  it("checks, pins, updates, rolls back, and configures auto-update", async () => {
    const home = await mkdtemp(join(tmpdir(), "ateam-cli-plugins-upd-"));
    const upstream = await mkdtemp(join(tmpdir(), "ateam-cli-plugins-src-"));
    tempDirs.push(home, upstream);

    const directory = join(home, "plugins", "hello");
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "plugin.json"),
      JSON.stringify({
        id: "@local/hello",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        main: "./index.mjs",
        source: { type: "local", path: upstream }
      }),
      "utf8"
    );
    await writeFile(
      join(directory, "index.mjs"),
      `export function activate() {}`,
      "utf8"
    );
    await writeFile(
      join(upstream, "plugin.json"),
      JSON.stringify({
        id: "@local/hello",
        version: "1.3.0",
        apiVersion: PLUGIN_API_VERSION,
        main: "./index.mjs",
        source: { type: "local", path: upstream }
      }),
      "utf8"
    );
    await writeFile(
      join(upstream, "index.mjs"),
      `export function activate() {}`,
      "utf8"
    );

    const checked = await checkPluginUpdatesText({ home });
    expect(checked).toContain("@local/hello@1.0.0 -> 1.3.0");

    const pinned = await pinLocalPluginText("@local/hello", undefined, { home });
    expect(pinned).toContain("Pinned @local/hello at 1.0.0.");
    expect(pinned).toContain("pinned: 1.0.0");

    const skippedAll = await updateLocalPluginsText(undefined, { home });
    expect(skippedAll).toContain("Skipped @local/hello: Pinned at 1.0.0.");

    const unpinned = await unpinLocalPluginText("@local/hello", { home });
    expect(unpinned).toContain("Unpinned @local/hello.");

    const updated = await updateLocalPluginsText("@local/hello", { home });
    expect(updated).toContain("Updated @local/hello: 1.0.0 -> 1.3.0.");
    expect(updated).toContain("@local/hello@1.3.0");

    const rolled = await rollbackLocalPluginText("@local/hello", { home });
    expect(rolled).toContain("Rolled back @local/hello: 1.3.0 -> 1.0.0.");
    expect(rolled).toContain("@local/hello@1.0.0");

    const autoOn = await setPluginAutoUpdateText(
      { enabled: true, intervalMinutes: 30, autoApply: true },
      { home }
    );
    expect(autoOn).toContain("Auto-update: on (auto-apply, every 30m");

    const autoOff = await setPluginAutoUpdateText({ enabled: false }, { home });
    expect(autoOff).toContain("Auto-update: off (interval: 30m)");
  });
});
