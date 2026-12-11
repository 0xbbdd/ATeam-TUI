import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HarnessDescriptor } from "../../src/adapters/types.js";
import {
  AcpHarness,
  AcpHarnessFactory
} from "../../src/acp/client-harness.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  );
});

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ateam-acp-"));
  tempDirs.push(dir);
  return dir;
}

function createDescriptor(traceFile: string): HarnessDescriptor {
  const tsxCli = resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");
  const fakeAgent = resolve(process.cwd(), "src/testing/fake-acp-agent.ts");
  return {
    id: "fake",
    name: "Fake ACP Agent",
    command: process.execPath,
    args: [tsxCli, fakeAgent],
    env: {
      FAKE_ACP_AGENT_TRACE_FILE: traceFile
    },
    roles: ["worker"],
    protocol: "acp-v1"
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForProcessExit(pid: number, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise<void>((resolvePromise) => {
      setTimeout(resolvePromise, 25);
    });
  }
  return !isProcessAlive(pid);
}


async function waitForFileText(file: string, needle: string, timeoutMs = 2_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let text = "";
  while (Date.now() < deadline) {
    text = await readFile(file, "utf8").catch(() => "");
    if (text.includes(needle)) return text;
    await new Promise<void>((resolvePromise) => {
      setTimeout(resolvePromise, 20);
    });
  }
  return text;
}

describe("AcpHarness", () => {
  it("streams prompt text and tool updates, then closes without a child process", async () => {
    const dir = await createTempDir();
    const traceFile = join(dir, "trace.jsonl");
    const descriptor = createDescriptor(traceFile);
    const harness = new AcpHarnessFactory().create(descriptor, {
      cwd: dir,
      descriptor
    });

    await harness.initialize();
    const pid = harness.pid;
    expect(pid).toBeTypeOf("number");

    const textChunks: string[] = [];
    const updates: unknown[] = [];
    const toolUpdates: unknown[] = [];
    const promptText = "hello from the ACP integration test";

    const result = await harness.prompt({
      cwd: dir,
      prompt: promptText,
      model: "test-model",
      onText: (text) => textChunks.push(text),
      onUpdate: (update) => updates.push(update),
      onToolUpdate: (update) => toolUpdates.push(update)
    });

    expect(result.sessionId).toMatch(/^fake-session-\d+$/);
    expect(result.stopReason).toBe("end_turn");
    expect(result.text).toBe(`Received (${result.sessionId}): ${promptText}`);
    expect(textChunks.join("")).toBe(result.text);
    expect(updates.length).toBeGreaterThanOrEqual(2);
    expect(toolUpdates).toHaveLength(2);

    const traceLines = (await readFile(traceFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as {
        event: string;
        prompt?: string;
        model?: string;
        sessionId?: string;
      });
    expect(traceLines).toContainEqual(
      expect.objectContaining({
        event: "prompt",
        prompt: promptText,
        model: "test-model",
        sessionId: result.sessionId
      })
    );

    await harness.close();
    await harness.close();
    expect(await waitForProcessExit(pid as number)).toBe(true);
  });

  it("supports session/cancel through the prompt abort signal", async () => {
    const dir = await createTempDir();
    const traceFile = join(dir, "trace.jsonl");
    const descriptor = createDescriptor(traceFile);
    const harness = new AcpHarness(descriptor, {
      cwd: dir,
      descriptor,
      requestTimeoutMs: 5_000
    });

    await harness.initialize();
    const pid = harness.pid;
    const controller = new AbortController();
    const promptPromise = harness.prompt({
      cwd: dir,
      prompt: "__slow__ cancel this turn",
      signal: controller.signal
    });

    setTimeout(() => {
      controller.abort(new Error("test cancellation"));
    }, 60);

    const result = await promptPromise;
    expect(result.stopReason).toBe("cancelled");
    expect(result.text.length).toBeGreaterThan(0);

    const trace = await waitForFileText(traceFile, '"event":"cancel"');
    expect(trace).toContain('"event":"cancel"');

    await harness.close();
    expect(await waitForProcessExit(pid as number)).toBe(true);
  });

  it("denies write permission by default and accepts an injected policy", async () => {
    const dir = await createTempDir();
    const traceFile = join(dir, "trace.jsonl");
    const descriptor = createDescriptor(traceFile);

    const deniedHarness = new AcpHarness(descriptor, {
      cwd: dir,
      descriptor
    });
    await deniedHarness.initialize();
    const deniedPid = deniedHarness.pid;
    const denied = await deniedHarness.prompt({
      cwd: dir,
      prompt: "__permission__ deny by default"
    });
    expect(denied.stopReason).toBe("refusal");
    expect(denied.text).toBe("permission denied");
    await deniedHarness.close();
    expect(await waitForProcessExit(deniedPid as number)).toBe(true);

    const allowedHarness = new AcpHarness(descriptor, {
      cwd: dir,
      descriptor,
      onPermission: async () => "allow"
    });
    await allowedHarness.initialize();
    const allowedPid = allowedHarness.pid;
    const allowed = await allowedHarness.prompt({
      cwd: dir,
      prompt: "__permission__ allow with injected policy"
    });
    expect(allowed.stopReason).toBe("end_turn");
    expect(allowed.text).toContain("Received (");
    await allowedHarness.close();
    expect(await waitForProcessExit(allowedPid as number)).toBe(true);
  });
  it("kills descendant processes when the harness closes", async () => {
    const dir = await createTempDir();
    const sleepPidFile = join(dir, "sleep.pid");
    const tsxCli = resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");
    const fakeAgent = resolve(process.cwd(), "src/testing/fake-acp-agent.ts");
    const wrapper = resolve(process.cwd(), "tests/fixtures/tree-wrapper.mjs");
    const descriptor: HarnessDescriptor = {
      id: "tree-fake",
      name: "Tree wrapper fake agent",
      command: process.execPath,
      args: [wrapper],
      env: {
        ACP_AGENT_COMMAND: process.execPath,
        ACP_AGENT_ARGS: JSON.stringify([tsxCli, fakeAgent]),
        TREE_SLEEP_PID_FILE: sleepPidFile
      },
      roles: ["worker"],
      protocol: "acp-v1"
    };
    const harness = new AcpHarness(descriptor, { cwd: dir, descriptor });
    await harness.initialize();
    await harness.prompt({ cwd: dir, prompt: "tree test" });
    const sleepPid = Number.parseInt(await readFile(sleepPidFile, "utf8"), 10);
    expect(Number.isInteger(sleepPid)).toBe(true);

    await harness.close();
    expect(await waitForProcessExit(sleepPid)).toBe(true);
  });

});
