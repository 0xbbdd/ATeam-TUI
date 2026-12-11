import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import { afterEach, describe, expect, it } from "vitest";
import type { HarnessDescriptor } from "../../src/adapters/types.js";
import { AcpV2Harness, AcpV2HarnessFactory } from "../../src/acp/v2-harness.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  );
});

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ateam-acp-v2-"));
  tempDirs.push(dir);
  return dir;
}

function createDescriptor(traceFile: string): HarnessDescriptor {
  const tsxCli = resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");
  const fakeAgent = resolve(process.cwd(), "src/testing/fake-acp-v2-agent.ts");
  return {
    id: "fake-v2",
    name: "Fake ACP v2 Agent",
    command: process.execPath,
    args: [tsxCli, fakeAgent],
    env: {
      FAKE_ACP_V2_AGENT_TRACE_FILE: traceFile
    },
    roles: ["worker"],
    protocol: "acp-v2"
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
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  return !isProcessAlive(pid);
}

async function waitForFileText(file: string, needle: string, timeoutMs = 2_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let text = "";
  while (Date.now() < deadline) {
    text = await readFile(file, "utf8").catch(() => "");
    if (text.includes(needle)) return text;
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 20));
  }
  return text;
}

describe("AcpV2Harness", () => {
  it("accepts a v2 prompt and waits for idle state", async () => {
    const dir = await createTempDir();
    const traceFile = join(dir, "trace.jsonl");
    const descriptor = createDescriptor(traceFile);
    const harness = new AcpV2HarnessFactory().create(descriptor, { cwd: dir, descriptor });

    await harness.initialize();
    const pid = harness.pid;
    expect(pid).toBeTypeOf("number");

    const textChunks: string[] = [];
    const updates: acp.SessionUpdate[] = [];
    const result = await harness.prompt({
      cwd: dir,
      prompt: "hello from the ACP v2 integration test",
      model: "test-model-v2",
      onText: (text) => textChunks.push(text),
      onUpdate: (update) => updates.push(update as acp.SessionUpdate)
    });

    expect(result.sessionId).toMatch(/^fake-v2-session-\d+$/);
    expect(result.stopReason).toBe("end_turn");
    expect(result.text).toContain("Received (");
    expect(textChunks.join("")).toBe(result.text);
    expect(
      updates.some(
        (update) => update.sessionUpdate === "state_update" && update.state === "idle"
      )
    ).toBe(true);

    const trace = await readFile(traceFile, "utf8");
    expect(trace).toContain('"event":"model"');
    expect(trace).toContain('"model":"test-model-v2"');
    expect(trace).toContain('"event":"prompt"');
    expect(trace).toContain('"idempotencyKey"');

    await harness.close();
    await harness.close();
    expect(await waitForProcessExit(pid as number)).toBe(true);
  });

  it("cancels a slow v2 prompt through session/cancel", async () => {
    const dir = await createTempDir();
    const traceFile = join(dir, "trace.jsonl");
    const descriptor = createDescriptor(traceFile);
    const harness = new AcpV2Harness(descriptor, {
      cwd: dir,
      descriptor,
      requestTimeoutMs: 5_000
    });

    await harness.initialize();
    const pid = harness.pid;
    const controller = new AbortController();
    const promptPromise = harness.prompt({
      cwd: dir,
      prompt: "__slow__ cancel this v2 turn",
      signal: controller.signal
    });

    setTimeout(() => controller.abort(new Error("test cancellation")), 60);
    const result = await promptPromise;
    expect(result.stopReason).toBe("cancelled");

    const trace = await waitForFileText(traceFile, '"event":"cancel"');
    expect(trace).toContain('"event":"cancel"');

    await harness.close();
    expect(await waitForProcessExit(pid as number)).toBe(true);
  });

  it("denies write permission by default and accepts an injected policy", async () => {
    const dir = await createTempDir();
    const descriptor = createDescriptor(join(dir, "trace.jsonl"));

    const deniedHarness = new AcpV2Harness(descriptor, { cwd: dir, descriptor });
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

    const allowedHarness = new AcpV2Harness(descriptor, {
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
});
