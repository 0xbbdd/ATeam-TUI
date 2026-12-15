import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import { afterEach, describe, expect, it } from "vitest";
import {
  ATeamAcpV2Agent,
  createAcpV2App,
  type AcpRunService
} from "../../src/acp/v2-server.js";
import type { OrchestratorEvent } from "../../src/protocol/events.js";
import { AcpPermissionBroker } from "../../src/acp/permission-broker.js";
import { SqliteRunStore } from "../../src/storage/store.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  );
});

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("ATeam ACP v2 server", () => {
  it("returns a message id immediately and streams plan, worker and idle updates", async () => {
    const cwd = await createTempDir("ateam-acp-v2-server-");
    let runCalls = 0;
    const service: AcpRunService = {
      async runGoal(input) {
        runCalls += 1;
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
          { type: "task.status", runId: input.runId, taskId: "t1", status: "running" },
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
          { type: "task.status", runId: input.runId, taskId: "t1", status: "completed" },
          { type: "run.finished", runId: input.runId, status: "completed", summary: "planner final" }
        ];
        for (const event of events) await input.emit(event);
        return { status: "completed", summary: "planner final" };
      }
    };

    const updates: acp.UpdateSessionNotification[] = [];
    const app = acp
      .client({ name: "acp-v2-server-test" })
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        updates.push(params);
      });

    const result = await app.connectWith(createAcpV2App(service), async (ctx) => {
      const initialized = await ctx.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        info: { name: "test-client", version: "1.0.0" },
        capabilities: {}
      });
      expect(initialized.protocolVersion).toBe(acp.PROTOCOL_VERSION);
      expect(initialized.capabilities?.session).toEqual({});

      return ctx.buildSession(cwd).withSession(async (session) => {
        const first = await session.prompt("do the work", {
          idempotencyKey: "submission-1"
        });
        const retried = await session.prompt("do the work", {
          idempotencyKey: "submission-1"
        });
        expect(retried.messageId).toBe(first.messageId);

        for (;;) {
          const message = await session.nextUpdate();
          if (message.kind === "stop") return { first, stop: message };
        }
      });
    });

    expect(result.first.messageId).toMatch(/^ateam-user-/);
    expect(result.stop.stopReason).toBe("end_turn");
    expect(runCalls).toBe(1);

    expect(
      updates.some(
        (entry) =>
          entry.update.sessionUpdate === "user_message" &&
          entry.update.messageId === result.first.messageId
      )
    ).toBe(true);
    expect(
      updates.some(
        (entry) =>
          entry.update.sessionUpdate === "state_update" && entry.update.state === "running"
      )
    ).toBe(true);
    expect(
      updates.some((entry) => entry.update.sessionUpdate === "plan_update")
    ).toBe(true);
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
          entry.sessionId === "worker-t1" &&
          entry.update.sessionUpdate === "agent_message_chunk" &&
          entry.update.content.type === "text" &&
          entry.update.content.text.includes("worker says hi")
      )
    ).toBe(true);
    expect(
      updates.some(
        (entry) =>
          entry.update.sessionUpdate === "agent_message" &&
          entry.update.content?.[0]?.type === "text" &&
          entry.update.content[0].text.includes("planner final")
      )
    ).toBe(true);
  });

  it("supports new/list/resume/close and enforces allowedRoot", async () => {
    const root = await createTempDir("ateam-acp-v2-root-");
    const outside = await createTempDir("ateam-acp-v2-outside-");
    const agent = new ATeamAcpV2Agent(
      { runGoal: async () => ({ status: "completed", summary: "" }) },
      root
    );

    const initialized = agent.initialize({
      protocolVersion: acp.PROTOCOL_VERSION,
      info: { name: "test-client", version: "1.0.0" },
      capabilities: {}
    });
    expect(initialized.capabilities?.session).toEqual({});

    expect(() => agent.newSession({ cwd: outside })).toThrow(
      /inside the configured ATeam root/
    );
    const session = agent.newSession({ cwd: root });
    expect(agent.listSessions({ cwd: root }).sessions).toContainEqual(
      expect.objectContaining({ sessionId: session.sessionId, cwd: root })
    );

    const client = {
      notify: async () => undefined,
      request: async () => ({})
    } as unknown as acp.AgentContext;
    await expect(
      agent.resumeSession({ sessionId: session.sessionId, cwd: root }, client)
    ).resolves.toEqual({});
    await expect(
      agent.closeSession({ sessionId: session.sessionId }, client)
    ).resolves.toEqual({});
  });
  it("bridges downstream permission requests to the v2 client", async () => {
    const cwd = await createTempDir("ateam-acp-v2-permission-");
    const broker = new AcpPermissionBroker();
    let received: acp.RequestPermissionRequest | undefined;
    const service: AcpRunService = {
      async runGoal() {
        const decision = await broker.handler({
          sessionId: "downstream-session",
          toolCall: {
            toolCallId: "tool-1",
            title: "Write file",
            kind: "edit",
            status: "pending",
            locations: [{ path: join(cwd, "file.ts") }]
          },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" }
          ]
        });
        expect(decision).toEqual({
          outcome: { outcome: "selected", optionId: "allow" }
        });
        return { status: "completed", summary: "permission bridged" };
      }
    };

    const result = await acp
      .client({ name: "acp-v2-permission-test" })
      .onRequest(acp.methods.client.session.requestPermission, ({ params }) => {
        received = params;
        return {
          outcome: { outcome: "selected", optionId: "allow" }
        };
      })
      .connectWith(createAcpV2App(service, undefined, broker), async (ctx) => {
        await ctx.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          info: { name: "test-client", version: "1.0.0" },
          capabilities: {}
        });
        return ctx.buildSession(cwd).withSession(async (session) => {
          await session.prompt("request permission");
          for (;;) {
            const message = await session.nextUpdate();
            if (message.kind === "stop") return message.stopReason;
          }
        });
      });

    expect(result).toBe("end_turn");
    expect(received?.title).toBe("Write file");
    expect(received?.subject?.type).toBe("tool_call");
  });

  it("serializes active prompt turns across sessions on one connection", async () => {
    const cwd = await createTempDir("ateam-acp-v2-serial-");
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const agent = new ATeamAcpV2Agent({
      async runGoal() {
        await firstBlocked;
        return { status: "completed", summary: "done" };
      }
    });
    const first = agent.newSession({ cwd });
    const second = agent.newSession({ cwd });
    const client = {
      notify: async () => undefined,
      request: async () => ({})
    } as unknown as acp.AgentContext;

    agent.prompt(
      { sessionId: first.sessionId, prompt: [{ type: "text", text: "one" }] },
      client
    );
    expect(() =>
      agent.prompt(
        { sessionId: second.sessionId, prompt: [{ type: "text", text: "two" }] },
        client
      )
    ).toThrow(/one active prompt turn per connection/);

    releaseFirst();
    await agent.cancelAll();
  });

  it("persists and resumes ACP v2 sessions across agent restarts when backed by SqliteRunStore", async () => {
    const cwd = await createTempDir("ateam-acp-v2-persist-");
    const dbPath = join(cwd, "state.sqlite");
    const store1 = new SqliteRunStore(dbPath);
    const agent1 = new ATeamAcpV2Agent(
      { runGoal: async () => ({ status: "completed", summary: "ok" }) },
      cwd,
      undefined,
      store1
    );
    const created = agent1.newSession({ cwd });
    store1.close();

    // Simulate process restart with a fresh agent + reopened store.
    const store2 = new SqliteRunStore(dbPath);
    try {
      let capturedSessionId: string | undefined;
      const agent2 = new ATeamAcpV2Agent(
        {
          async runGoal(input) {
            capturedSessionId = input.sessionId;
            return { status: "completed", summary: "resumed ok" };
          }
        },
        cwd,
        undefined,
        store2
      );
      const listed = agent2.listSessions({ cwd });
      expect(listed.sessions).toContainEqual(
        expect.objectContaining({ sessionId: created.sessionId, cwd })
      );
      await expect(
        agent2.resumeSession({ sessionId: created.sessionId, cwd })
      ).resolves.toEqual({});

      const client = {
        notify: async () => undefined,
        request: async () => ({})
      } as unknown as acp.AgentContext;
      agent2.prompt(
        {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "continue work" }]
        },
        client
      );
      await agent2.cancelAll();
      expect(capturedSessionId).toBe(created.sessionId);
    } finally {
      store2.close();
    }
  });

});
