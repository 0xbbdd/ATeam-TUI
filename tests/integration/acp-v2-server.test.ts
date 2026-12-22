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

  it("executes prompt turns concurrently across distinct sessions on one connection and routes permissions per session", async () => {
    const cwd = await createTempDir("ateam-acp-v2-concurrent-");
    const broker = new AcpPermissionBroker();

    let markS1Entered!: () => void;
    const s1Entered = new Promise<void>((resolve) => {
      markS1Entered = resolve;
    });
    let markS2Entered!: () => void;
    const s2Entered = new Promise<void>((resolve) => {
      markS2Entered = resolve;
    });
    let releaseS1!: () => void;
    const s1Gate = new Promise<void>((resolve) => {
      releaseS1 = resolve;
    });

    const completionOrder: string[] = [];
    const decisions = new Map<string, unknown>();
    const permissionRequests: acp.RequestPermissionRequest[] = [];
    const updates: acp.UpdateSessionNotification[] = [];

    const agent = new ATeamAcpV2Agent(
      {
        async runGoal(input) {
          if (input.goal === "goal-1") {
            markS1Entered();
            await s2Entered;
            const decision = await broker.handler({
              sessionId: "downstream-1",
              toolCall: {
                toolCallId: "tool-s1",
                title: "Edit file for s1",
                kind: "edit",
                status: "pending",
                locations: [{ path: join(cwd, "s1.ts") }]
              },
              options: [
                { optionId: "allow", name: "Allow", kind: "allow_once" },
                { optionId: "deny", name: "Deny", kind: "reject_once" }
              ]
            });
            decisions.set(input.sessionId, decision);
            await s1Gate;
            completionOrder.push("s1");
            return { status: "completed", summary: "done-s1" };
          }

          await s1Entered;
          markS2Entered();
          const decision = await broker.handler({
            sessionId: "downstream-2",
            toolCall: {
              toolCallId: "tool-s2",
              title: "Edit file for s2",
              kind: "edit",
              status: "pending",
              locations: [{ path: join(cwd, "s2.ts") }]
            },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" }
            ]
          });
          decisions.set(input.sessionId, decision);
          completionOrder.push("s2");
          return { status: "completed", summary: "done-s2" };
        }
      },
      cwd,
      broker
    );

    const s1 = agent.newSession({ cwd });
    const s2 = agent.newSession({ cwd });
    const client = {
      notify: async (_method: string, params: acp.UpdateSessionNotification) => {
        updates.push(params);
      },
      request: async (_method: string, params: acp.RequestPermissionRequest) => {
        permissionRequests.push(params);
        if (params.sessionId === s1.sessionId) {
          return { outcome: { outcome: "selected", optionId: "allow" } };
        }
        if (params.sessionId === s2.sessionId) {
          return { outcome: { outcome: "selected", optionId: "deny" } };
        }
        throw new Error(`Unexpected permission sessionId: ${params.sessionId}`);
      }
    } as unknown as acp.AgentContext;

    const r1 = agent.prompt(
      { sessionId: s1.sessionId, prompt: [{ type: "text", text: "goal-1" }] },
      client
    );
    const r2 = agent.prompt(
      { sessionId: s2.sessionId, prompt: [{ type: "text", text: "goal-2" }] },
      client
    );
    expect(r1.messageId).toMatch(/^ateam-user-/);
    expect(r2.messageId).toMatch(/^ateam-user-/);

    const waitForIdle = async (sessionId: string): Promise<void> => {
      const deadline = Date.now() + 2_000;
      while (
        Date.now() < deadline &&
        !updates.some(
          (n) =>
            n.sessionId === sessionId &&
            n.update.sessionUpdate === "state_update" &&
            n.update.state === "idle"
        )
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };

    // s2 must be able to finish completely before s1 is unblocked.
    await waitForIdle(s2.sessionId);
    expect(completionOrder).toEqual(["s2"]);
    expect(
      updates.some(
        (n) =>
          n.sessionId === s1.sessionId &&
          n.update.sessionUpdate === "state_update" &&
          n.update.state === "idle"
      )
    ).toBe(false);

    releaseS1();
    await waitForIdle(s1.sessionId);

    expect(completionOrder).toEqual(["s2", "s1"]);
    expect(decisions.get(s1.sessionId)).toEqual({
      outcome: { outcome: "selected", optionId: "allow" }
    });
    expect(decisions.get(s2.sessionId)).toEqual({
      outcome: { outcome: "selected", optionId: "deny" }
    });
    expect(permissionRequests).toHaveLength(2);
    expect(permissionRequests).toContainEqual(
      expect.objectContaining({
        sessionId: s1.sessionId,
        title: "Edit file for s1"
      })
    );
    expect(permissionRequests).toContainEqual(
      expect.objectContaining({
        sessionId: s2.sessionId,
        title: "Edit file for s2"
      })
    );
    expect(
      updates.some(
        (n) =>
          n.sessionId === s1.sessionId &&
          n.update.sessionUpdate === "agent_message" &&
          n.update.content?.[0]?.type === "text" &&
          n.update.content[0].text === "done-s1"
      )
    ).toBe(true);
    expect(
      updates.some(
        (n) =>
          n.sessionId === s2.sessionId &&
          n.update.sessionUpdate === "agent_message" &&
          n.update.content?.[0]?.type === "text" &&
          n.update.content[0].text === "done-s2"
      )
    ).toBe(true);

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

  it("queues concurrent prompts per session in FIFO order with idempotency dedup and backpressure", async () => {
    const cwd = await createTempDir("ateam-acp-v2-queue-");
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const executedGoals: string[] = [];
    const notifications: acp.UpdateSessionNotification[] = [];

    const service: AcpRunService = {
      async runGoal(input) {
        executedGoals.push(input.goal);
        if (input.goal === "first") {
          await firstGate;
        }
        return { status: "completed", summary: `done:${input.goal}` };
      }
    };

    const agent = new ATeamAcpV2Agent(service, cwd, undefined, undefined, {
      maxQueueSize: 2
    });
    const session = agent.newSession({ cwd });
    const client = {
      notify: async (_method: string, params: acp.UpdateSessionNotification) => {
        notifications.push(params);
      },
      request: async () => ({})
    } as unknown as acp.AgentContext;

    const r1 = agent.prompt(
      { sessionId: session.sessionId, prompt: [{ type: "text", text: "first" }] },
      client
    );
    const r2 = agent.prompt(
      {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "second" }],
        idempotencyKey: "k-2"
      },
      client
    );
    // Duplicate idempotencyKey while queued returns same messageId without consuming another slot.
    const r2Dup = agent.prompt(
      {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "second" }],
        idempotencyKey: "k-2"
      },
      client
    );
    expect(r2Dup.messageId).toBe(r2.messageId);

    const r3 = agent.prompt(
      { sessionId: session.sessionId, prompt: [{ type: "text", text: "third" }] },
      client
    );
    expect(r1.messageId).not.toBe(r2.messageId);
    expect(r2.messageId).not.toBe(r3.messageId);
    expect(agent.getQueuedPrompts(session.sessionId).map((q) => q.prompt)).toEqual([
      "second",
      "third"
    ]);

    // Queue is now at maxQueueSize=2 -> 4th prompt fails with backpressure error.
    expect(() =>
      agent.prompt(
        { sessionId: session.sessionId, prompt: [{ type: "text", text: "fourth" }] },
        client
      )
    ).toThrow(/Prompt queue is full \(max 2/);

    releaseFirst();

    // Wait for all three turns to drain and transition to idle.
    const deadline = Date.now() + 2_000;
    while (
      Date.now() < deadline &&
      !notifications.some(
        (n) =>
          n.update.sessionUpdate === "state_update" && n.update.state === "idle"
      )
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(executedGoals).toEqual(["first", "second", "third"]);
    expect(agent.getQueuedPrompts(session.sessionId)).toEqual([]);
    expect(
      notifications.some(
        (n) =>
          n.update.sessionUpdate === "agent_message_chunk" &&
          n.update.content.type === "text" &&
          n.update.content.text.includes("Queued (#1)")
      )
    ).toBe(true);
    const agentMessages = notifications
      .filter((n) => n.update.sessionUpdate === "agent_message")
      .map((n) =>
        n.update.sessionUpdate === "agent_message" &&
        n.update.content?.[0]?.type === "text"
          ? n.update.content[0].text
          : ""
      );
    expect(agentMessages).toEqual(["done:first", "done:second", "done:third"]);
  });

  it("clears queued prompts on session/cancel and on failed active turns", async () => {
    const cwd = await createTempDir("ateam-acp-v2-queue-clear-");

    // 1. Cancel clears queued prompts.
    let markCancelTurnStarted!: () => void;
    const cancelTurnStarted = new Promise<void>((resolve) => {
      markCancelTurnStarted = resolve;
    });
    const executedOnCancel: string[] = [];
    const cancelAgent = new ATeamAcpV2Agent({
      async runGoal(input) {
        executedOnCancel.push(input.goal);
        markCancelTurnStarted();
        await new Promise<void>((resolve) => {
          if (input.signal.aborted) {
            resolve();
            return;
          }
          input.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { status: "cancelled", summary: "cancelled" };
      }
    });
    const s1 = cancelAgent.newSession({ cwd });
    const noopClient = {
      notify: async () => undefined,
      request: async () => ({})
    } as unknown as acp.AgentContext;
    cancelAgent.prompt(
      { sessionId: s1.sessionId, prompt: [{ type: "text", text: "turn-1" }] },
      noopClient
    );
    await cancelTurnStarted;
    cancelAgent.prompt(
      { sessionId: s1.sessionId, prompt: [{ type: "text", text: "turn-2" }] },
      noopClient
    );
    expect(cancelAgent.getQueuedPrompts(s1.sessionId)).toHaveLength(1);
    cancelAgent.cancel({ sessionId: s1.sessionId });
    expect(cancelAgent.getQueuedPrompts(s1.sessionId)).toHaveLength(0);
    await cancelAgent.cancelAll();
    expect(executedOnCancel).toEqual(["turn-1"]);

    // 2. Failure clears queued prompts by default (clearQueueOnFailure: true).
    let releaseFailTurn!: () => void;
    const failGate = new Promise<void>((resolve) => {
      releaseFailTurn = resolve;
    });
    const executedOnFail: string[] = [];
    const failUpdates: acp.UpdateSessionNotification[] = [];
    const failAgent = new ATeamAcpV2Agent({
      async runGoal(input) {
        executedOnFail.push(input.goal);
        await failGate;
        return { status: "failed", summary: "boom" };
      }
    });
    const s2 = failAgent.newSession({ cwd });
    const failClient = {
      notify: async (_method: string, params: acp.UpdateSessionNotification) => {
        failUpdates.push(params);
      },
      request: async () => ({})
    } as unknown as acp.AgentContext;
    failAgent.prompt(
      { sessionId: s2.sessionId, prompt: [{ type: "text", text: "fail-1" }] },
      failClient
    );
    failAgent.prompt(
      { sessionId: s2.sessionId, prompt: [{ type: "text", text: "stale-2" }] },
      failClient
    );
    releaseFailTurn();
    const deadline = Date.now() + 2_000;
    while (
      Date.now() < deadline &&
      !failUpdates.some(
        (n) =>
          n.update.sessionUpdate === "state_update" && n.update.state === "idle"
      )
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(executedOnFail).toEqual(["fail-1"]);
    expect(failAgent.getQueuedPrompts(s2.sessionId)).toEqual([]);
    expect(
      failUpdates.some(
        (n) =>
          n.update.sessionUpdate === "agent_message_chunk" &&
          n.update.content.type === "text" &&
          n.update.content.text.includes("Cleared 1 queued prompt")
      )
    ).toBe(true);
  });

});
