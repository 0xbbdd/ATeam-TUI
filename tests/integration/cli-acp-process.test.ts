import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  );
});

describe("ateam acp", () => {
  it("keeps stdout protocol-clean and completes a planner turn", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ateam-cli-acp-"));
    tempDirs.push(cwd);
    const tsxCli = resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");
    const fakeAgent = resolve(process.cwd(), "src/testing/fake-acp-agent.ts");
    const cli = resolve(process.cwd(), "src/cli/index.ts");
    await mkdir(join(cwd, ".ateam"), { recursive: true });
    await writeFile(
      join(cwd, ".ateam", "team.yaml"),
      `version: 1
harnesses:
  - id: fake
    name: Fake Team Agent
    command: ${JSON.stringify(process.execPath)}
    args:
      - ${JSON.stringify(tsxCli)}
      - ${JSON.stringify(fakeAgent)}
    env:
      FAKE_ACP_TEAM_MODE: "1"
    roles: [planner, worker, researcher, coder, tester, writer, reviewer, integrator]
planner:
  harness: fake
workers:
  researcher:
    harness: fake
reviewer:
  harness: fake
defaultWorker:
  harness: fake
orchestration:
  maxConcurrency: 2
  maxRetries: 0
  maxNestedDepth: 1
  taskTimeoutSeconds: 30
workspace:
  mode: readonly
  autoMerge: false
  cleanup: true
`,
      "utf8"
    );

    const child = spawn(
      process.execPath,
      [tsxCli, cli, "--cwd", cwd, "acp"],
      { stdio: ["pipe", "pipe", "pipe"] }
    );
    const stderr: string[] = [];
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => stderr.push(chunk));

    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
    );
    const updates: acp.SessionNotification[] = [];

    try {
      const result = await acp
        .client({ name: "ateam-cli-process-test" })
        .onNotification(acp.methods.client.session.update, ({ params }) => {
          updates.push(params);
        })
        .connectWith(stream, async (ctx) => {
          await ctx.request(acp.methods.agent.initialize, {
            protocolVersion: acp.PROTOCOL_VERSION,
            clientCapabilities: { subagents: {}, plan: {} }
          });
          return ctx.buildSession(cwd).withSession(async (session) => {
            void session.prompt("finish through the real CLI");
            for (;;) {
              const message = await session.nextUpdate();
              if (message.kind === "stop") return message.response;
            }
          });
        });

      expect(result.stopReason).toBe("end_turn");
      expect(
        updates.some(
          (entry) =>
            entry.update.sessionUpdate === "agent_message_chunk" &&
            entry.update.content.type === "text" &&
            entry.update.content.text.includes("Fake team completed")
        )
      ).toBe(true);
      expect(
        updates.some((entry) => entry.update.sessionUpdate === "subagent_update")
      ).toBe(true);
      expect(stderr.join("")).not.toContain('"jsonrpc"');
    } finally {
      child.stdin.end();
      child.kill("SIGTERM");
      await new Promise<void>((resolvePromise) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolvePromise();
          return;
        }
        child.once("exit", () => resolvePromise());
      });
    }
  }, 20_000);
});
