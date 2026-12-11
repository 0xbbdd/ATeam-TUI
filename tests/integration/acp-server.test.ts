import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAcpApp,
  type AcpRunService
} from "../../src/acp/server.js";
import type { OrchestratorEvent } from "../../src/protocol/events.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  );
});

describe("ATeam ACP server", () => {
  it("serves planner output and subagent progress over ACP v1", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ateam-acp-server-"));
    tempDirs.push(cwd);
    const service: AcpRunService = {
      async runGoal(input) {
        const task = {
          id: "t1",
          role: "coder" as const,
          title: "Implement",
          instruction: "Do the work",
          dependsOn: [],
          workspace: "readonly" as const,
          acceptance: ["done"],
          priority: "high" as const
        };
        const events: OrchestratorEvent[] = [
          { type: "plan.created", runId: input.runId, tasks: [task] },
          { type: "task.started", runId: input.runId, taskId: "t1", role: "coder" },
          { type: "task.output", runId: input.runId, taskId: "t1", text: "worker says hi" },
          {
            type: "task.finished",
            runId: input.runId,
            taskId: "t1",
            result: {
              taskId: "t1",
              status: "done",
              summary: "implemented",
              changedFiles: [],
              artifacts: [],
              tests: [],
              blockers: []
            }
          },
          { type: "run.finished", runId: input.runId, status: "completed", summary: "planner final" }
        ];
        for (const event of events) {
          await input.emit(event);
        }
        return { status: "completed", summary: "planner final" };
      }
    };

    const toAgent = new TransformStream<acp.AnyMessage, acp.AnyMessage>();
    const toClient = new TransformStream<acp.AnyMessage, acp.AnyMessage>();
    const agentConnection = createAcpApp(service).connect({
      writable: toAgent.writable,
      readable: toClient.readable
    });
    const updates: acp.SessionNotification[] = [];

    const result = await acp
      .client({ name: "acp-server-test" })
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        updates.push(params);
      })
      .connectWith(
        {
          writable: toClient.writable,
          readable: toAgent.readable
        },
        async (ctx) => {
          const initialized = await ctx.request(acp.methods.agent.initialize, {
            protocolVersion: acp.PROTOCOL_VERSION,
            clientCapabilities: {
              subagents: {},
              plan: {}
            }
          });
          expect(initialized.protocolVersion).toBe(acp.PROTOCOL_VERSION);

          return ctx.buildSession(cwd).withSession(async (session) => {
            void session.prompt("do the work");
            for (;;) {
              const message = await session.nextUpdate();
              if (message.kind === "stop") {
                return message.response;
              }
            }
          });
        }
      );

    expect(result.stopReason).toBe("end_turn");
    expect(
      updates.some(
        (entry) =>
          entry.update.sessionUpdate === "subagent_update" &&
          entry.update.title === "Worker t1"
      )
    ).toBe(true);
    expect(
      updates.some(
        (entry) =>
          entry.update.sessionUpdate === "agent_message_chunk" &&
          entry.update.content.type === "text" &&
          entry.update.content.text.includes("planner final")
      )
    ).toBe(true);

    await Promise.allSettled([
      toAgent.writable.close(),
      toClient.writable.close()
    ]);
    await Promise.race([
      agentConnection.closed.catch(() => undefined),
      new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 50))
    ]);
  });
});
