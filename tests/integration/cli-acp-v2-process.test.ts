import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  );
});

describe("ateam acp with ACP v2", () => {
  it("negotiates v2 and completes a planner turn with v2 harnesses", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ateam-cli-acp-v2-"));
    tempDirs.push(cwd);
    const tsxCli = resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");
    const fakeAgent = resolve(process.cwd(), "src/testing/fake-acp-v2-agent.ts");
    const cli = resolve(process.cwd(), "src/cli/index.ts");
    await mkdir(join(cwd, ".ateam"), { recursive: true });
    await writeFile(
      join(cwd, ".ateam", "team.yaml"),
      `version: 1
harnesses:
  - id: fake-v2
    name: Fake ACP v2 Team Agent
    command: ${JSON.stringify(process.execPath)}
    args:
      - ${JSON.stringify(tsxCli)}
      - ${JSON.stringify(fakeAgent)}
    env:
      FAKE_ACP_TEAM_MODE: "1"
    roles: [planner, worker, researcher, coder, tester, writer, reviewer, integrator]
    protocol: acp-v2
planner:
  harness: fake-v2
workers:
  researcher:
    harness: fake-v2
reviewer:
  harness: fake-v2
defaultWorker:
  harness: fake-v2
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

    const updates: acp.SessionUpdate[] = [];
    let rootSessionId: string | undefined;
    let resolveIdle!: (reason: string | null | undefined) => void;
    const idle = new Promise<string | null | undefined>((resolvePromise) => {
      resolveIdle = resolvePromise;
    });

    try {
      const result = await acp
        .client({ name: "ateam-v2-process-test" })
        .onNotification(acp.methods.client.session.update, ({ params }) => {
          updates.push(params.update);
          if (
            params.sessionId === rootSessionId &&
            params.update.sessionUpdate === "state_update" &&
            params.update.state === "idle"
          ) {
            resolveIdle(params.update.stopReason);
          }
        })
        .connectWith(
          acp.ndJsonStream(
            Writable.toWeb(child.stdin),
            Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
          ),
          async (client) => {
            const initialized = await client.request(acp.methods.agent.initialize, {
              protocolVersion: acp.PROTOCOL_VERSION,
              info: { name: "ateam-v2-process-test", version: "1.0.0" }
            });
            expect(initialized.protocolVersion).toBe(2);

            const session = await client.request(acp.methods.agent.session.new, {
              cwd
            });
            rootSessionId = session.sessionId;
            const promptResponse = await client.request(
              acp.methods.agent.session.prompt,
              {
                sessionId: session.sessionId,
                idempotencyKey: randomUUID(),
                prompt: [{ type: "text", text: "finish the v2 CLI test" }]
              }
            );
            expect(promptResponse.messageId).toContain("ateam-user-");
            return idle;
          }
        );

      expect(result).toBe("end_turn");
      expect(
        updates.some(
          (update) =>
            update.sessionUpdate === "agent_message" &&
            update.content.some(
              (block) => block.type === "text" && block.text.includes("Fake team completed")
            )
        )
      ).toBe(true);
      expect(
        updates.some((update) => update.sessionUpdate === "plan_update")
      ).toBe(true);
      expect(
        updates.some((update) => update.sessionUpdate === "subagent_update")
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
  }, 25_000);
});
