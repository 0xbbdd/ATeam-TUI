import { describe, expect, it } from "vitest";
import {
  DuplicateContributionError,
  DuplicatePluginError,
  PLUGIN_API_VERSION,
  PluginRegistry,
  UnsupportedPluginApiVersionError,
  type PluginManifest
} from "../../src/plugins/index.js";

const manifest = (id: string): PluginManifest => ({
  id,
  version: "1.0.0",
  apiVersion: PLUGIN_API_VERSION
});

describe("PluginRegistry", () => {
  it("registers and queries contributions by kind and registration order", async () => {
    const registry = new PluginRegistry();
    const activated = await registry.activate({
      manifest: manifest("@ateam/demo"),
      activate(ctx) {
        ctx.register({
          kind: "panel",
          id: "sessions",
          title: "Sessions",
          location: "left",
          render: () => "sessions"
        });
        ctx.register({
          kind: "tool",
          id: "echo",
          name: "echo",
          description: "Echo input",
          execute: (input) => input
        });
        ctx.register({
          kind: "command",
          id: "open-files",
          name: "files",
          description: "Open the files panel",
          execute: () => "opened"
        });
        ctx.register({
          kind: "hook",
          id: "run-started",
          event: "run.started",
          handler: () => undefined
        });
        ctx.register({
          kind: "harness",
          id: "custom-acp",
          descriptor: {
            id: "custom-acp",
            name: "Custom ACP",
            command: "custom-acp",
            args: [],
            roles: ["worker"],
            protocol: "acp-v1"
          }
        });
      }
    });

    expect(activated.manifest.id).toBe("@ateam/demo");
    expect(registry.list()).toHaveLength(5);
    expect(registry.list("panel")).toHaveLength(1);
    expect(registry.get("panel", "sessions")?.location).toBe("left");
    expect(registry.get("tool", "echo")?.name).toBe("echo");
    expect(registry.get("command", "open-files")?.name).toBe("files");
    expect(registry.get("hook", "run-started")?.event).toBe("run.started");
    expect(registry.get("harness", "custom-acp")?.descriptor.protocol).toBe(
      "acp-v1"
    );
    expect(registry.listPlugins()).toEqual([activated.manifest]);

    await activated.dispose();
  });

  it("disposes effects in reverse order exactly once", async () => {
    const registry = new PluginRegistry();
    const disposed: string[] = [];
    const activated = await registry.activate({
      manifest: manifest("@ateam/ordered"),
      activate(ctx) {
        ctx.onDispose(() => {
          disposed.push("first");
        });
        ctx.onDispose(async () => {
          disposed.push("second");
        });
        ctx.onDispose(() => {
          disposed.push("third");
        });
        return {
          dispose: () => {
            disposed.push("returned");
          }
        };
      }
    });

    await Promise.all([activated.dispose(), activated.dispose()]);
    await activated.dispose();

    expect(disposed).toEqual(["returned", "third", "second", "first"]);
    expect(activated.disposed).toBe(true);
    expect(registry.list()).toEqual([]);
    expect(registry.listPlugins()).toEqual([]);
  });

  it("rolls back partial activation when activate throws", async () => {
    const registry = new PluginRegistry();
    const disposed: string[] = [];

    await expect(
      registry.activate({
        manifest: manifest("@ateam/failing"),
        activate(ctx) {
          ctx.onDispose(() => {
            disposed.push("first");
          });
          ctx.register({
            kind: "panel",
            id: "partial",
            title: "Partial",
            location: "right",
            render: () => "partial"
          });
          ctx.onDispose(() => {
            disposed.push("second");
          });
          throw new Error("activation boom");
        }
      })
    ).rejects.toThrow("activation boom");

    expect(disposed).toEqual(["second", "first"]);
    expect(registry.list()).toEqual([]);
    expect(registry.listPlugins()).toEqual([]);
  });

  it("rejects duplicate plugin ids and duplicate contribution ids", async () => {
    const registry = new PluginRegistry();
    await registry.activate({
      manifest: manifest("@ateam/duplicate-plugin"),
      activate() {}
    });

    let duplicateActivated = false;
    await expect(
      registry.activate({
        manifest: manifest("@ateam/duplicate-plugin"),
        activate() {
          duplicateActivated = true;
        }
      })
    ).rejects.toBeInstanceOf(DuplicatePluginError);
    expect(duplicateActivated).toBe(false);

    await expect(
      registry.activate({
        manifest: manifest("@ateam/duplicate-contribution"),
        activate(ctx) {
          ctx.register({
            kind: "panel",
            id: "files",
            title: "Files",
            location: "right",
            render: () => "files"
          });
          ctx.register({
            kind: "panel",
            id: "files",
            title: "Files again",
            location: "right",
            render: () => "files again"
          });
        }
      })
    ).rejects.toBeInstanceOf(DuplicateContributionError);

    expect(registry.list("panel")).toEqual([]);
  });

  it("runs hooks in order and supports waterfall short-circuiting", async () => {
    const registry = new PluginRegistry();
    const calls: string[] = [];

    await registry.activate({
      manifest: manifest("@ateam/hooks"),
      activate(ctx) {
        ctx.register({
          kind: "hook",
          id: "late",
          event: "prompt",
          order: 10,
          handler: (value: unknown) => {
            calls.push("late");
            return `${String(value)}:late`;
          }
        });
        ctx.register({
          kind: "hook",
          id: "early",
          event: "prompt",
          order: -10,
          handler: (value: unknown) => {
            calls.push("early");
            return `${String(value)}:early`;
          }
        });
        ctx.register({
          kind: "hook",
          id: "middle",
          event: "prompt",
          order: 0,
          handler: (value: unknown) => {
            calls.push("middle");
            return `${String(value)}:middle`;
          }
        });

        ctx.register({
          kind: "hook",
          id: "outer",
          event: "tool",
          order: -1,
          mode: "waterfall",
          handler: async (value: unknown, next) => {
            calls.push("outer-before");
            const result = await next(`${String(value)}:outer`);
            calls.push("outer-after");
            return `${result}:after`;
          }
        });
        ctx.register({
          kind: "hook",
          id: "inner",
          event: "tool",
          order: 0,
          mode: "waterfall",
          handler: (value: unknown) => {
            calls.push(`inner:${String(value)}`);
            return `${String(value)}:inner`;
          }
        });
        ctx.register({
          kind: "hook",
          id: "never",
          event: "tool",
          order: 1,
          mode: "waterfall",
          handler: () => {
            calls.push("never");
            return "never";
          }
        });
      }
    });

    await expect(registry.runHooks("prompt", "start")).resolves.toBe(
      "start:early:middle:late"
    );
    expect(calls).toEqual(["early", "middle", "late"]);

    calls.length = 0;
    await expect(registry.runWaterfall("tool", "start")).resolves.toBe(
      "start:outer:inner:after"
    );
    expect(calls).toEqual([
      "outer-before",
      "inner:start:outer",
      "outer-after"
    ]);
  });

  it("rejects an unsupported API version before activation", async () => {
    const registry = new PluginRegistry();
    let activated = false;

    await expect(
      registry.activate({
        manifest: {
          id: "@ateam/future",
          version: "2.0.0",
          apiVersion: 2 as never
        },
        activate() {
          activated = true;
        }
      })
    ).rejects.toBeInstanceOf(UnsupportedPluginApiVersionError);
    expect(activated).toBe(false);
  });
});
