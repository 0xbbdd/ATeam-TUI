import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PLUGIN_API_VERSION,
  PluginHost,
  discoverPluginPackages,
  setPluginEnabled
} from "../../src/plugins/index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  );
});

async function pluginRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ateam-plugins-"));
  tempDirs.push(root);
  return root;
}

async function writePlugin(
  root: string,
  id = "@local/example"
): Promise<string> {
  const directory = join(root, "example");
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "plugin.json"),
    JSON.stringify(
      {
        id,
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        main: "./index.mjs"
      },
      null,
      2
    ),
    "utf8"
  );
  await writeFile(
    join(directory, "index.mjs"),
    `export function activate(ctx) {
      ctx.register({
        kind: "command",
        id: "hello",
        name: "hello",
        description: "Say hello",
        execute: () => "hello"
      });
      ctx.register({
        kind: "panel",
        id: "hello-panel",
        title: "Hello",
        location: "right",
        render: () => "Hello panel"
      });
      return () => globalThis.__ateamHelloDisposed = true;
    }`,
    "utf8"
  );
  return directory;
}

describe("plugin host", () => {
  it("discovers and activates trusted local plugins", async () => {
    const root = await pluginRoot();
    await writePlugin(root);
    const discovery = await discoverPluginPackages(root);
    expect(discovery.errors).toEqual([]);
    expect(discovery.plugins).toHaveLength(1);
    expect(discovery.plugins[0]?.manifest.id).toBe("@local/example");

    const host = new PluginHost({ root });
    const snapshot = await host.load();
    expect(snapshot.plugins).toEqual([
      expect.objectContaining({
        id: "@local/example",
        version: "1.0.0",
        enabled: true,
        loaded: true,
        contributionCount: 2,
        error: null
      })
    ]);
    expect(host.registry.list("command")).toEqual([
      expect.objectContaining({ id: "hello", name: "hello" })
    ]);
    expect(host.registry.list("panel")).toEqual([
      expect.objectContaining({ id: "hello-panel", title: "Hello" })
    ]);
    await host.dispose();
  });

  it("persists disabled plugins and skips their activation", async () => {
    const root = await pluginRoot();
    await writePlugin(root);

    await setPluginEnabled(root, "@local/example", false);
    const host = new PluginHost({ root });
    const snapshot = await host.load();

    expect(snapshot.plugins[0]).toEqual(
      expect.objectContaining({
        id: "@local/example",
        enabled: false,
        loaded: false,
        contributionCount: 0
      })
    );
    expect(host.registry.list()).toEqual([]);
    await host.dispose();
  });

  it("reports invalid manifests without aborting other plugins", async () => {
    const root = await pluginRoot();
    await writePlugin(root);
    const broken = join(root, "broken");
    await mkdir(broken);
    await writeFile(
      join(broken, "plugin.json"),
      JSON.stringify({ id: "broken", version: "1.0.0" }),
      "utf8"
    );

    const host = new PluginHost({ root });
    const snapshot = await host.load();
    expect(snapshot.plugins).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "@local/example", loaded: true }),
        expect.objectContaining({
          id: "broken",
          loaded: false,
          error: expect.stringContaining("plugin.json")
        })
      ])
    );
    await host.dispose();
  });

  it("rejects plugin entrypoints outside the package", async () => {
    const root = await pluginRoot();
    const directory = await writePlugin(root);
    await writeFile(
      join(directory, "plugin.json"),
      JSON.stringify({
        id: "@local/example",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        main: "../outside.mjs"
      }),
      "utf8"
    );
    const discovery = await discoverPluginPackages(root);
    expect(discovery.errors[0]?.error).toContain("escapes the plugin directory");
  });

  it("hot-reloads local plugins without disrupting running built-ins", async () => {
    const root = await pluginRoot();
    await writePlugin(root);

    let builtinDisposed = false;
    const host = new PluginHost({
      root,
      builtins: [
        {
          manifest: {
            id: "@ateam/builtin-demo",
            version: "1.0.0",
            apiVersion: PLUGIN_API_VERSION
          },
          activate(ctx) {
            ctx.register({
              kind: "command",
              id: "builtin-cmd",
              name: "builtin",
              description: "Built-in command",
              execute: () => "ok"
            });
            return () => {
              builtinDisposed = true;
            };
          }
        }
      ]
    });

    await host.load();
    expect(host.registry.list("command").map((c) => c.name)).toEqual([
      "builtin",
      "hello"
    ]);

    await setPluginEnabled(root, "@local/example", false);
    const disabledSnap = await host.reload();
    expect(builtinDisposed).toBe(false);
    expect(host.registry.list("command").map((c) => c.name)).toEqual(["builtin"]);
    expect(
      disabledSnap.plugins.find((p) => p.id === "@local/example")
    ).toMatchObject({ enabled: false, loaded: false });

    await setPluginEnabled(root, "@local/example", true);
    const reenabledSnap = await host.reload();
    expect(host.registry.list("command").map((c) => c.name)).toEqual([
      "builtin",
      "hello"
    ]);
    expect(
      reenabledSnap.plugins.find((p) => p.id === "@local/example")
    ).toMatchObject({ enabled: true, loaded: true, contributionCount: 2 });

    await host.dispose();
    expect(builtinDisposed).toBe(true);
  });
});
