import { mkdtemp, readFile, rm } from "node:fs/promises";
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
      const poolStats = runtime.harnessPoolStats?.();
      expect(poolStats).toBeDefined();
      expect(poolStats?.misses).toBe(1);
      expect(poolStats?.hits).toBeGreaterThanOrEqual(2);
      expect(poolStats?.active).toBe(0);
      expect(poolStats?.idle).toBe(1);
    } finally {
      await runtime.close();
    }
    expect(runtime.harnessPoolStats?.().idle).toBe(0);
    expect(runtime.harnessPoolStats?.().active).toBe(0);
  });

  it("reuses one pooled ACP process across turns and terminates it cleanly on runtime.close()", async () => {
    const cwd = await createTempDir();
    const traceFile = join(cwd, "fake-agent-trace.jsonl");
    const tsxCli = resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");
    const fakeAgent = resolve(process.cwd(), "src/testing/fake-acp-agent.ts");
    const fake: HarnessDescriptor = {
      id: "fake-pooled",
      name: "Fake pooled team agent",
      command: process.execPath,
      args: [tsxCli, fakeAgent],
      env: {
        FAKE_ACP_TEAM_MODE: "1",
        FAKE_ACP_AGENT_TRACE_FILE: traceFile
      },
      roles: ["planner", "worker", "researcher", "coder", "reviewer"],
      protocol: "acp-v1"
    };
    const config = parseConfig({
      planner: { harness: "fake-pooled" },
      workers: { researcher: { harness: "fake-pooled" } },
      reviewer: { harness: "fake-pooled" },
      defaultWorker: { harness: "fake-pooled" },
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

    const runtime = createRuntime({
      cwd,
      config,
      customHarnesses: [fake],
      permissionHandler: () => "allow",
      events: new CallbackEventEmitter(() => undefined)
    });

    try {
      const result = await runtime.orchestrator.run("verify pooled child lifecycle", cwd);
      expect(result.status).toBe("completed");
      expect(runtime.harnessPoolStats?.()).toMatchObject({
        misses: 1,
        active: 0,
        idle: 1
      });
      expect(runtime.harnessPoolStats?.().hits).toBeGreaterThanOrEqual(2);
    } finally {
      await runtime.close();
    }

    const traceRecords = (await readFile(traceFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { event: string; pid?: number });
    const starts = traceRecords.filter((record) => record.event === "start");
    expect(starts).toHaveLength(1);
    const childPid = starts[0]?.pid;
    expect(typeof childPid).toBe("number");

    // Verify zero leaked child process after runtime.close()
    const isAlive = (): boolean => {
      try {
        process.kill(childPid as number, 0);
        return true;
      } catch {
        return false;
      }
    };
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && isAlive()) {
      await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 20));
    }
    expect(isAlive()).toBe(false);

    // Disabling harness pool via enableHarnessPool: false omits pool stats
    const unpooled = createRuntime({
      cwd,
      config,
      customHarnesses: [fake],
      enableHarnessPool: false,
      events: new CallbackEventEmitter(() => undefined)
    });
    try {
      expect(unpooled.harnessPoolStats).toBeUndefined();
    } finally {
      await unpooled.close();
    }
  });
});
