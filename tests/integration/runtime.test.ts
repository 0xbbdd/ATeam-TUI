import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HarnessDescriptor } from "../../src/adapters/types.js";
import { parseConfig } from "../../src/config/loader.js";
import type { OrchestratorEvent } from "../../src/protocol/events.js";
import { createRuntime } from "../../src/runtime.js";
import { CallbackEventEmitter } from "../../src/runtime.js";
import {
  PLUGIN_API_VERSION,
  PluginRegistry,
  type Plugin
} from "../../src/plugins/index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  );
});

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ateam-runtime-"));
  tempDirs.push(dir);
  return dir;
}

describe("ATeam runtime", () => {
  it("consumes plugin harness and tool contributions", async () => {
    const cwd = await createTempDir();
    const registry = new PluginRegistry();
    const plugin: Plugin = {
      manifest: {
        id: "@local/runtime",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION
      },
      activate(ctx) {
        ctx.register({
          kind: "harness",
          id: "plugin-fake",
          descriptor: {
            id: "plugin-fake",
            name: "Plugin fake",
            command: process.execPath,
            args: [],
            roles: ["planner", "worker", "reviewer"],
            protocol: "acp-v1"
          }
        });
        ctx.register({
          kind: "tool",
          id: "echo",
          name: "echo",
          execute: (args) => ({ echoed: args })
        });
      }
    };
    await registry.activate(plugin);
    const config = parseConfig({
      planner: { harness: "plugin-fake" },
      defaultWorker: { harness: "plugin-fake" },
      reviewer: { harness: "plugin-fake" },
      workspace: { mode: "readonly" }
    });
    const runtime = createRuntime({
      cwd,
      config,
      pluginRegistry: registry,
      events: new CallbackEventEmitter(() => undefined)
    });

    try {
      expect(runtime.harnesses.some((item) => item.id === "plugin-fake")).toBe(true);
      expect(runtime.pluginTools).toHaveLength(1);
      await expect(runtime.executePluginTool("echo", { value: 7 })).resolves.toEqual({
        echoed: { value: 7 }
      });
      await expect(runtime.executePluginTool("missing", {})).rejects.toThrow(
        "Unknown plugin tool: missing"
      );
    } finally {
      await runtime.close();
      await registry.dispose();
    }
  });

  it("runs planner, worker and reviewer through ACP", async () => {
    const cwd = await createTempDir();
    const tsxCli = resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");
    const fakeAgent = resolve(process.cwd(), "src/testing/fake-acp-agent.ts");
    const fake: HarnessDescriptor = {
      id: "fake",
      name: "Fake team agent",
      command: process.execPath,
      args: [tsxCli, fakeAgent],
      env: { FAKE_ACP_TEAM_MODE: "1" },
      roles: ["planner", "worker", "researcher", "coder", "reviewer"],
      protocol: "acp-v1"
    };
    const config = parseConfig({
      planner: { harness: "fake" },
      workers: { researcher: { harness: "fake" } },
      reviewer: { harness: "fake" },
      defaultWorker: { harness: "fake" },
      orchestration: {
        maxConcurrency: 2,
        maxRetries: 0,
        maxNestedDepth: 1,
        taskTimeoutSeconds: 30
      },
      workspace: {
        mode: "readonly",
        autoMerge: false,
        cleanup: true
      }
    });

    const events: OrchestratorEvent[] = [];
    const runtime = createRuntime({
      cwd,
      config,
      customHarnesses: [fake],
      permissionHandler: () => "allow",
      events: new CallbackEventEmitter((event) => events.push(event))
    });

    try {
      const result = await runtime.orchestrator.run("finish the test task", cwd);
      expect(result.status).toBe("completed");
      expect(result.results).toHaveLength(1);
      expect(result.results[0]?.summary).toContain("Fake worker completed");
      expect(result.summary).toContain("Fake team completed");
      expect(events.some((event) => event.type === "plan.created")).toBe(true);
      expect(events.some((event) => event.type === "review.finished")).toBe(true);
      expect(runtime.store.listRuns()).toHaveLength(1);
    } finally {
      await runtime.close();
    }
  });
});
