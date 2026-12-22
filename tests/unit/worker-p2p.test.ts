import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WorkerMessageBus,
  parseWorkerPeerDirectives
} from "../../src/orchestrator/message-bus.js";
import { buildTaskPrompt } from "../../src/orchestrator/agents.js";
import { Orchestrator } from "../../src/orchestrator/orchestrator.js";
import type { Planner, TaskExecutor } from "../../src/orchestrator/contracts.js";
import type { OrchestratorEvent } from "../../src/protocol/events.js";
import type { TaskResult, TaskSpec, TeamPlan } from "../../src/protocol/team.js";
import { SqliteRunStore } from "../../src/storage/index.js";
import { InkTuiStore } from "../../src/tui/store.js";

function task(id: string, dependsOn: string[] = []): TaskSpec {
  return {
    id,
    role: "coder",
    title: `Task ${id}`,
    instruction: `Execute ${id}`,
    dependsOn,
    workspace: "shared",
    acceptance: [`${id} completes`],
    priority: "medium"
  };
}

function done(taskId: string, summary = `${taskId} done`): TaskResult {
  return {
    taskId,
    status: "done",
    summary,
    changedFiles: [],
    artifacts: [],
    tests: [],
    blockers: []
  };
}

const tempDirectories: string[] = [];
const stores: SqliteRunStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("WorkerMessageBus", () => {
  it("supports direct messages, broadcasts, unread inboxes, and caps", () => {
    const delivered: string[] = [];
    const bus = new WorkerMessageBus({
      maxMessagesPerTask: 2,
      onMessage: (message) => delivered.push(message.body)
    });
    for (const id of ["t1", "t2", "t3"]) {
      bus.registerPeer({ taskId: id, role: "coder", title: id, status: "running" });
    }

    expect(bus.send({ runId: "r", fromTaskId: "t1", toTaskId: "t2", body: "direct" })).not.toBeNull();
    expect(bus.send({ runId: "r", fromTaskId: "t1", toTaskId: "t3", body: "second" })).not.toBeNull();
    expect(bus.send({ runId: "r", fromTaskId: "t1", toTaskId: "t2", body: "capped" })).toBeNull();
    expect(bus.send({ runId: "r", fromTaskId: "t2", toTaskId: "missing", body: "nope" })).toBeNull();
    expect(bus.send({ runId: "r", fromTaskId: "t2", toTaskId: "t2", body: "self" })).toBeNull();

    expect(bus.readInbox("t2").map((message) => message.body)).toEqual(["direct"]);
    expect(bus.readInbox("t2", { unreadOnly: true })).toEqual([]);

    expect(bus.send({ runId: "r", fromTaskId: "t2", toTaskId: "*", body: "broadcast" })).not.toBeNull();
    expect(bus.readInbox("t1", { unreadOnly: true }).map((message) => message.body)).toEqual(["broadcast"]);
    expect(bus.readInbox("t3", { unreadOnly: true }).map((message) => message.body)).toEqual(["second", "broadcast"]);
    expect(bus.readInbox("t2", { unreadOnly: true })).toEqual([]);
    expect(delivered).toHaveLength(3);
  });

  it("parses direct and broadcast directives", () => {
    expect(
      parseWorkerPeerDirectives(
        [
          "PEER_MESSAGE[to=t2]: schema ready",
          "noise",
          "PEER_BROADCAST: all green",
          "PEER_MESSAGE[to=t3]: check tests"
        ].join("\n")
      )
    ).toEqual([
      { toTaskId: "t2", body: "schema ready" },
      { toTaskId: "*", body: "all green" },
      { toTaskId: "t3", body: "check tests" }
    ]);
  });
});

describe("SqliteRunStore worker messages", () => {
  it("persists and lists worker messages", () => {
    const directory = mkdtempSync(join(tmpdir(), "ateam-worker-p2p-"));
    tempDirectories.push(directory);
    const store = new SqliteRunStore(join(directory, "state.sqlite"));
    stores.push(store);
    store.createRun("run-1", "goal", directory);

    store.saveWorkerMessage({
      id: "msg-1",
      runId: "run-1",
      fromTaskId: "t1",
      toTaskId: "t2",
      kind: "info",
      body: "schema ready",
      createdAt: "2026-01-01T00:00:00.000Z"
    });
    store.saveWorkerMessage({
      id: "msg-1",
      runId: "run-1",
      fromTaskId: "t1",
      toTaskId: "t2",
      kind: "info",
      body: "duplicate ignored",
      createdAt: "2026-01-01T00:00:01.000Z"
    });

    expect(store.listWorkerMessages("run-1")).toEqual([
      {
        id: "msg-1",
        runId: "run-1",
        fromTaskId: "t1",
        toTaskId: "t2",
        kind: "info",
        body: "schema ready",
        createdAt: "2026-01-01T00:00:00.000Z"
      }
    ]);
  });
});

describe("Orchestrator worker-to-worker flow", () => {
  it("delivers peer directives, exposes them in prompts, emits events, and records them in the TUI", async () => {
    const events: OrchestratorEvent[] = [];
    const plan: TeamPlan = {
      version: 1,
      intent: "peer messaging",
      tasks: [task("t1"), task("t2", ["t1"])],
      finalization: { instruction: "finish", reviewerRequired: false }
    };
    let t2Prompt = "";
    const executor: TaskExecutor = {
      executeTask: vi.fn(async (current, context, onProgress) => {
        if (current.id === "t1") {
          onProgress?.("working\nPEER_MESSAGE[to=t2]: schema ready");
          return done("t1", "PEER_MESSAGE[to=t2]: schema ready");
        }
        t2Prompt = buildTaskPrompt(current, context);
        return done("t2");
      })
    };
    const planner: Planner = {
      createPlan: async () => plan,
      finalize: async () => "finished"
    };
    const orchestrator = new Orchestrator({
      planner,
      executor,
      events: { emit: (event) => { events.push(event); } }
    });

    const result = await orchestrator.run("peer messaging", "/tmp/project");

    expect(result.status).toBe("completed");
    expect(t2Prompt).toContain("[Peer messages]");
    expect(t2Prompt).toContain("from t1 (info, direct): schema ready");
    expect(t2Prompt).toContain("PEER_MESSAGE[to=<taskId>]");

    const peerEvents = events.filter(
      (event): event is Extract<OrchestratorEvent, { type: "worker.message" }> =>
        event.type === "worker.message"
    );
    expect(peerEvents).toHaveLength(1);
    expect(peerEvents[0]).toMatchObject({
      fromTaskId: "t1",
      toTaskId: "t2",
      body: "schema ready"
    });

    const tui = new InkTuiStore();
    for (const event of events) {
      await tui.events.emit(event);
    }
    const t2Session = tui
      .getSnapshot()
      .workerSessions.find((session) => session.taskId === "t2");
    expect(t2Session?.messages.map((message) => message.text)).toContain(
      "[peer t1 → t2] schema ready"
    );
  });
});
