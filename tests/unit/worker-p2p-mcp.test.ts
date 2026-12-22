import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  Harness,
  HarnessDescriptor,
  HarnessPromptOptions,
  HarnessPromptResult
} from "../../src/adapters/types.js";
import {
  HarnessTaskExecutor,
  buildTaskPrompt,
  type AgentRuntimeOptions
} from "../../src/orchestrator/agents.js";
import type {
  Planner,
  RunContext,
  TaskExecutor
} from "../../src/orchestrator/contracts.js";
import {
  WorkerMessageBus,
  type WorkerMessage
} from "../../src/orchestrator/message-bus.js";
import { Orchestrator } from "../../src/orchestrator/orchestrator.js";
import {
  TEAM_P2P_MCP_PROTOCOL_VERSION,
  TEAM_P2P_MCP_SERVER_NAME,
  TEAM_P2P_MCP_SERVER_VERSION,
  TeamP2pMcpServer,
  type McpToolCallResult
} from "../../src/orchestrator/p2p-mcp.js";
import type { OrchestratorEvent } from "../../src/protocol/events.js";
import type { TaskResult, TaskSpec, TeamPlan } from "../../src/protocol/team.js";
import { SqliteRunStore } from "../../src/storage/index.js";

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

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

async function mcpPost(
  url: string,
  token: string,
  body: Record<string, unknown>,
  taskId?: string
): Promise<{ status: number; json: JsonRpcResponse | null }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`
  };
  if (taskId) headers["X-ATeam-Task-Id"] = taskId;
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body)
  });
  const text = await response.text();
  return {
    status: response.status,
    json: text.length > 0 ? (JSON.parse(text) as JsonRpcResponse) : null
  };
}

function parseToolPayload<T>(response: JsonRpcResponse | null): {
  isError: boolean;
  payload: T;
} {
  expect(response).not.toBeNull();
  expect(response?.error).toBeUndefined();
  const result = response?.result as McpToolCallResult;
  expect(Array.isArray(result.content)).toBe(true);
  expect(result.content[0]?.type).toBe("text");
  return {
    isError: result.isError === true,
    payload: JSON.parse(result.content[0]!.text) as T
  };
}

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 2_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for P2P MCP condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const activeServers: TeamP2pMcpServer[] = [];
const tempDirectories: string[] = [];
const stores: SqliteRunStore[] = [];

afterEach(async () => {
  for (const server of activeServers.splice(0)) {
    await server.close();
  }
  for (const store of stores.splice(0)) {
    store.close();
  }
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("TeamP2pMcpServer", () => {
  it("binds on 127.0.0.1:0, enforces bearer auth, and handles MCP initialize, notifications, and tools/list", async () => {
    const bus = new WorkerMessageBus();
    const server = new TeamP2pMcpServer({ runId: "run-mcp-1", messageBus: bus });
    activeServers.push(server);

    expect(server.getEndpoint()).toBeNull();
    const started = await server.start();
    expect(started.port).toBeGreaterThan(0);
    expect(started.url).toBe(`http://127.0.0.1:${started.port}/mcp`);
    expect(started.token.length).toBeGreaterThanOrEqual(32);
    expect(server.getEndpoint()).toEqual({
      url: started.url,
      token: started.token
    });

    // Reject missing auth header
    const noAuth = await fetch(started.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })
    });
    expect(noAuth.status).toBe(401);

    // Reject wrong bearer token
    const badAuth = await mcpPost(started.url, "wrong-token", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize"
    });
    expect(badAuth.status).toBe(401);

    // Initialize handshake
    const init = await mcpPost(started.url, started.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {} }
    });
    expect(init.status).toBe(200);
    expect(init.json).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: TEAM_P2P_MCP_PROTOCOL_VERSION,
        serverInfo: {
          name: TEAM_P2P_MCP_SERVER_NAME,
          version: TEAM_P2P_MCP_SERVER_VERSION
        },
        capabilities: { tools: {} }
      }
    });

    // notifications/initialized returns 202 empty ok
    const initialized = await mcpPost(started.url, started.token, {
      jsonrpc: "2.0",
      method: "notifications/initialized"
    });
    expect(initialized.status).toBe(202);
    expect(initialized.json).toBeNull();

    // tools/list returns the 3 documented tools
    const list = await mcpPost(started.url, started.token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list"
    });
    expect(list.status).toBe(200);
    const tools = (list.json?.result as { tools: Array<{ name: string; inputSchema: { type: string } }> }).tools;
    expect(tools.map((tool) => tool.name)).toEqual([
      "team_list_peers",
      "team_send_message",
      "team_read_inbox"
    ]);
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe("object");
    }

    await server.close();
    expect(server.getEndpoint()).toBeNull();
  });

  it("handles HTTP and JSON-RPC error responses cleanly", async () => {
    const bus = new WorkerMessageBus();
    const server = new TeamP2pMcpServer({ runId: "run-err", messageBus: bus });
    activeServers.push(server);
    const { url, token, port } = await server.start();

    const wrongPath = await fetch(`http://127.0.0.1:${port}/other`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: "{}"
    });
    expect(wrongPath.status).toBe(404);

    const wrongMethod = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(wrongMethod.status).toBe(405);

    const badJson = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`
      },
      body: "{not-json"
    });
    expect(badJson.status).toBe(400);
    expect(((await badJson.json()) as JsonRpcResponse).error?.code).toBe(-32700);

    const unknownMethod = await mcpPost(url, token, {
      jsonrpc: "2.0",
      id: 7,
      method: "unknown/method"
    });
    expect(unknownMethod.status).toBe(200);
    expect(unknownMethod.json?.error?.code).toBe(-32601);

    const badToolParams = await mcpPost(url, token, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "" }
    });
    expect(badToolParams.status).toBe(200);
    expect(badToolParams.json?.error?.code).toBe(-32602);
  });

  it("supports HTTP tools/call for peer listing, direct & broadcast messaging, inbox read transitions, and direct handleToolCall", async () => {
    const delivered: WorkerMessage[] = [];
    const bus = new WorkerMessageBus({
      onMessage: (message) => delivered.push(message)
    });
    bus.registerPeer({ taskId: "t1", role: "coder", title: "API", status: "running" });
    bus.registerPeer({ taskId: "t2", role: "tester", title: "Tests", status: "running" });
    bus.registerPeer({ taskId: "t3", role: "reviewer", title: "Audit", status: "completed" });

    const server = new TeamP2pMcpServer({ runId: "run-mcp-2", messageBus: bus });
    activeServers.push(server);
    const { url, token } = await server.start();

    // team_list_peers excludes calling worker by default
    const peersResp = await mcpPost(
      url,
      token,
      {
        jsonrpc: "2.0",
        id: "p1",
        method: "tools/call",
        params: { name: "team_list_peers", arguments: {} }
      },
      "t1"
    );
    const peersData = parseToolPayload<{
      runId: string;
      peers: Array<{ taskId: string; status: string }>;
    }>(peersResp.json);
    expect(peersData.isError).toBe(false);
    expect(peersData.payload.runId).toBe("run-mcp-2");
    expect(peersData.payload.peers.map((peer) => peer.taskId)).toEqual(["t2", "t3"]);

    // team_send_message direct via X-ATeam-Task-Id header
    const directResp = await mcpPost(
      url,
      token,
      {
        jsonrpc: "2.0",
        id: "s1",
        method: "tools/call",
        params: {
          name: "team_send_message",
          arguments: {
            toTaskId: "t2",
            body: "Schema v2 is ready",
            kind: "handoff"
          }
        }
      },
      "t1"
    );
    const directData = parseToolPayload<{ ok: boolean; message: WorkerMessage }>(
      directResp.json
    );
    expect(directData.isError).toBe(false);
    expect(directData.payload.ok).toBe(true);
    expect(directData.payload.message).toMatchObject({
      runId: "run-mcp-2",
      fromTaskId: "t1",
      toTaskId: "t2",
      body: "Schema v2 is ready",
      kind: "handoff"
    });

    // team_send_message broadcast via explicit fromTaskId argument
    const broadcastResp = await mcpPost(
      url,
      token,
      {
        jsonrpc: "2.0",
        id: "s2",
        method: "tools/call",
        params: {
          name: "team_send_message",
          arguments: {
            fromTaskId: "t1",
            toTaskId: "*",
            body: "Contract frozen",
            kind: "info"
          }
        }
      }
    );
    expect(parseToolPayload<{ ok: boolean }>(broadcastResp.json).isError).toBe(false);
    expect(delivered).toHaveLength(2);

    // team_read_inbox defaults to unreadOnly: true and marks messages read
    const t2FirstRead = await mcpPost(
      url,
      token,
      {
        jsonrpc: "2.0",
        id: "r1",
        method: "tools/call",
        params: { name: "team_read_inbox", arguments: {} }
      },
      "t2"
    );
    const t2FirstData = parseToolPayload<{
      count: number;
      unreadOnly: boolean;
      messages: WorkerMessage[];
    }>(t2FirstRead.json);
    expect(t2FirstData.isError).toBe(false);
    expect(t2FirstData.payload.unreadOnly).toBe(true);
    expect(t2FirstData.payload.count).toBe(2);
    expect(t2FirstData.payload.messages.map((m) => m.body)).toEqual([
      "Schema v2 is ready",
      "Contract frozen"
    ]);

    // Second unread read returns empty
    const t2SecondRead = await mcpPost(
      url,
      token,
      {
        jsonrpc: "2.0",
        id: "r2",
        method: "tools/call",
        params: { name: "team_read_inbox", arguments: {} }
      },
      "t2"
    );
    const t2SecondData = parseToolPayload<{ count: number; messages: WorkerMessage[] }>(
      t2SecondRead.json
    );
    expect(t2SecondData.payload.count).toBe(0);

    // Reading with unreadOnly: false returns full history
    const t2AllRead = await mcpPost(
      url,
      token,
      {
        jsonrpc: "2.0",
        id: "r3",
        method: "tools/call",
        params: {
          name: "team_read_inbox",
          arguments: { unreadOnly: false }
        }
      },
      "t2"
    );
    const t2AllData = parseToolPayload<{ count: number; unreadOnly: boolean }>(
      t2AllRead.json
    );
    expect(t2AllData.payload.unreadOnly).toBe(false);
    expect(t2AllData.payload.count).toBe(2);

    // Direct handleToolCall without HTTP works identically
    const directBridge = server.handleToolCall(
      "team_read_inbox",
      { unreadOnly: true },
      "t3"
    );
    expect(directBridge.isError).toBeUndefined();
    const t3Inbox = JSON.parse(directBridge.content[0]!.text) as {
      messages: WorkerMessage[];
    };
    expect(t3Inbox.messages.map((m) => m.body)).toEqual(["Contract frozen"]);
  });

  it("propagates anti-loop caps and invalid arguments as MCP isError: true", async () => {
    const bus = new WorkerMessageBus({ maxMessagesPerTask: 1 });
    bus.registerPeer({ taskId: "t1", role: "coder", title: "One", status: "running" });
    bus.registerPeer({ taskId: "t2", role: "coder", title: "Two", status: "running" });

    const server = new TeamP2pMcpServer({ runId: "run-cap", messageBus: bus });
    activeServers.push(server);
    const { url, token } = await server.start();

    const first = await mcpPost(
      url,
      token,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "team_send_message",
          arguments: { toTaskId: "t2", body: "msg 1" }
        }
      },
      "t1"
    );
    expect(parseToolPayload<{ ok: boolean }>(first.json).isError).toBe(false);

    // Second message hits anti-loop cap
    const capped = await mcpPost(
      url,
      token,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "team_send_message",
          arguments: { toTaskId: "t2", body: "msg 2" }
        }
      },
      "t1"
    );
    const cappedData = parseToolPayload<{ error: string }>(capped.json);
    expect(cappedData.isError).toBe(true);
    expect(cappedData.payload.error).toContain("Anti-loop message limit reached");

    // Invalid kind returns isError: true
    const invalidKind = await mcpPost(
      url,
      token,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "team_send_message",
          arguments: { toTaskId: "t1", body: "hi", kind: "invalid" }
        }
      },
      "t2"
    );
    expect(parseToolPayload<{ error: string }>(invalidKind.json).isError).toBe(true);

    // Unknown peer returns isError: true
    const unknownPeer = await mcpPost(
      url,
      token,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "team_send_message",
          arguments: { toTaskId: "ghost", body: "hello?" }
        }
      },
      "t2"
    );
    const unknownData = parseToolPayload<{ error: string }>(unknownPeer.json);
    expect(unknownData.isError).toBe(true);
    expect(unknownData.payload.error).toContain("Unknown target peer");
  });

  it("delivers real-time mid-turn messages between two concurrent simulated workers", async () => {
    const bus = new WorkerMessageBus();
    bus.registerPeer({ taskId: "w1", role: "coder", title: "Backend", status: "running" });
    bus.registerPeer({ taskId: "w2", role: "coder", title: "Frontend", status: "running" });

    const server = new TeamP2pMcpServer({ runId: "run-live", messageBus: bus });
    activeServers.push(server);
    const { url, token } = await server.start();

    let w1ReceivedAnswer = "";
    let w2ReceivedQuestion = "";

    const worker1 = (async () => {
      await mcpPost(
        url,
        token,
        {
          jsonrpc: "2.0",
          id: "q1",
          method: "tools/call",
          params: {
            name: "team_send_message",
            arguments: {
              toTaskId: "w2",
              kind: "question",
              body: "Which route path should /health use?"
            }
          }
        },
        "w1"
      );

      await waitForCondition(async () => {
        const res = await mcpPost(
          url,
          token,
          {
            jsonrpc: "2.0",
            id: "a1",
            method: "tools/call",
            params: { name: "team_read_inbox", arguments: {} }
          },
          "w1"
        );
        const { payload } = parseToolPayload<{ messages: WorkerMessage[] }>(res.json);
        if (payload.messages.length > 0) {
          w1ReceivedAnswer = payload.messages[0]!.body;
          return true;
        }
        return false;
      });
    })();

    const worker2 = (async () => {
      await waitForCondition(async () => {
        const res = await mcpPost(
          url,
          token,
          {
            jsonrpc: "2.0",
            id: "q2",
            method: "tools/call",
            params: { name: "team_read_inbox", arguments: {} }
          },
          "w2"
        );
        const { payload } = parseToolPayload<{ messages: WorkerMessage[] }>(res.json);
        if (payload.messages.length > 0) {
          w2ReceivedQuestion = payload.messages[0]!.body;
          return true;
        }
        return false;
      });

      await mcpPost(
        url,
        token,
        {
          jsonrpc: "2.0",
          id: "a2",
          method: "tools/call",
          params: {
            name: "team_send_message",
            arguments: {
              toTaskId: "w1",
              kind: "answer",
              body: "Use GET /api/healthz"
            }
          }
        },
        "w2"
      );
    })();

    await Promise.all([worker1, worker2]);
    expect(w2ReceivedQuestion).toBe("Which route path should /health use?");
    expect(w1ReceivedAnswer).toBe("Use GET /api/healthz");
  });
});

describe("Orchestrator + Agents P2P MCP integration", () => {
  it("automatically starts TeamP2pMcpServer for a 2-task plan, delivers live mid-turn messages, emits/persists events, and closes cleanly in finally", async () => {
    const directory = mkdtempSync(join(tmpdir(), "ateam-p2p-mcp-"));
    tempDirectories.push(directory);
    const store = new SqliteRunStore(join(directory, "state.sqlite"));
    stores.push(store);

    const events: OrchestratorEvent[] = [];
    const plan: TeamPlan = {
      version: 1,
      intent: "parallel p2p mcp",
      tasks: [task("t1"), task("t2")],
      finalization: { instruction: "finish", reviewerRequired: false }
    };

    const capturedUrls = new Set<string>();
    let capturedToken = "";
    let t1Prompt = "";
    let t2Answer = "";
    let t1Followup = "";

    const executor: TaskExecutor = {
      executeTask: vi.fn(async (current, context) => {
        expect(context.p2pMcp).toBeDefined();
        const endpoint = context.p2pMcp!;
        capturedUrls.add(endpoint.url);
        capturedToken = endpoint.token;

        if (current.id === "t1") {
          t1Prompt = buildTaskPrompt(current, context);
          await mcpPost(
            endpoint.url,
            endpoint.token,
            {
              jsonrpc: "2.0",
              id: "m1",
              method: "tools/call",
              params: {
                name: "team_send_message",
                arguments: {
                  toTaskId: "t2",
                  kind: "question",
                  body: "What port does service B listen on?"
                }
              }
            },
            "t1"
          );

          await waitForCondition(async () => {
            const resp = await mcpPost(
              endpoint.url,
              endpoint.token,
              {
                jsonrpc: "2.0",
                id: "m2",
                method: "tools/call",
                params: { name: "team_read_inbox", arguments: {} }
              },
              "t1"
            );
            const { payload } = parseToolPayload<{ messages: WorkerMessage[] }>(resp.json);
            if (payload.messages.length > 0) {
              t1Followup = payload.messages[0]!.body;
              return true;
            }
            return false;
          });
          return done("t1", `Got answer: ${t1Followup}`);
        }

        // t2 reads question mid-turn and replies live
        await waitForCondition(async () => {
          const resp = await mcpPost(
            endpoint.url,
            endpoint.token,
            {
              jsonrpc: "2.0",
              id: "m3",
              method: "tools/call",
              params: { name: "team_read_inbox", arguments: {} }
            },
            "t2"
          );
          const { payload } = parseToolPayload<{ messages: WorkerMessage[] }>(resp.json);
          if (payload.messages.length > 0) {
            t2Answer = payload.messages[0]!.body;
            return true;
          }
          return false;
        });

        await mcpPost(
          endpoint.url,
          endpoint.token,
          {
            jsonrpc: "2.0",
            id: "m4",
            method: "tools/call",
            params: {
              name: "team_send_message",
              arguments: {
                toTaskId: "t1",
                kind: "answer",
                body: "Port 8081"
              }
            }
          },
          "t2"
        );
        return done("t2", `Answered: ${t2Answer}`);
      })
    };

    const planner: Planner = {
      createPlan: async () => plan,
      finalize: async () => "parallel done"
    };

    const orchestrator = new Orchestrator({
      planner,
      executor,
      store,
      maxConcurrency: 2,
      events: {
        emit: (event) => {
          events.push(event);
        }
      }
    });

    const result = await orchestrator.run("parallel p2p mcp", directory);

    expect(result.status).toBe("completed");
    expect(capturedUrls.size).toBe(1);
    const [mcpUrl] = [...capturedUrls];
    expect(mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(t2Answer).toBe("What port does service B listen on?");
    expect(t1Followup).toBe("Port 8081");

    // Prompt mentions real-time MCP tools and URL without leaking bearer token
    expect(t1Prompt).toContain("team_list_peers");
    expect(t1Prompt).toContain("team_send_message");
    expect(t1Prompt).toContain("team_read_inbox");
    expect(t1Prompt).toContain(mcpUrl!);
    expect(t1Prompt).not.toContain(capturedToken);

    // worker.message events were emitted and persisted to SQLite
    const messageEvents = events.filter(
      (event): event is Extract<OrchestratorEvent, { type: "worker.message" }> =>
        event.type === "worker.message"
    );
    expect(messageEvents).toHaveLength(2);
    expect(messageEvents.map((e) => `${e.fromTaskId}->${e.toTaskId}:${e.body}`)).toEqual([
      "t1->t2:What port does service B listen on?",
      "t2->t1:Port 8081"
    ]);
    expect(store.listWorkerMessages(result.runId)).toHaveLength(2);

    // Server MUST be closed after run finishes
    await expect(
      fetch(mcpUrl!, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${capturedToken}`
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list" })
      })
    ).rejects.toThrow();
  });

  it("skips TeamP2pMcpServer on single-task plans by default, and honors enableP2pMcp overrides", async () => {
    const singlePlan: TeamPlan = {
      version: 1,
      intent: "single",
      tasks: [task("t1")],
      finalization: { instruction: "finish", reviewerRequired: false }
    };

    const seenEndpoints: Array<RunContext["p2pMcp"]> = [];
    const executor: TaskExecutor = {
      executeTask: vi.fn(async (current, context) => {
        seenEndpoints.push(context.p2pMcp);
        return done(current.id);
      })
    };
    const planner: Planner = {
      createPlan: async () => singlePlan,
      finalize: async () => "ok"
    };

    const orchestrator = new Orchestrator({
      planner,
      executor,
      events: { emit: () => undefined }
    });

    await orchestrator.run("single default", "/tmp/project");
    expect(seenEndpoints[0]).toBeUndefined();

    await orchestrator.run("single enabled", "/tmp/project", {
      enableP2pMcp: true
    });
    expect(seenEndpoints[1]?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

    // Multi-task plan with enableP2pMcp: false skips starting the server
    const multiPlan: TeamPlan = {
      version: 1,
      intent: "multi disabled",
      tasks: [task("a"), task("b")],
      finalization: { instruction: "finish", reviewerRequired: false }
    };
    const disabledEndpoints: Array<RunContext["p2pMcp"]> = [];
    const disabledOrchestrator = new Orchestrator({
      planner: { createPlan: async () => multiPlan, finalize: async () => "ok" },
      executor: {
        executeTask: vi.fn(async (current, context) => {
          disabledEndpoints.push(context.p2pMcp);
          return done(current.id);
        })
      },
      enableP2pMcp: false,
      events: { emit: () => undefined }
    });
    await disabledOrchestrator.run("multi disabled", "/tmp/project");
    expect(disabledEndpoints).toEqual([undefined, undefined]);
  });

  it("closes TeamP2pMcpServer in finally even when orchestration fails", async () => {
    let capturedUrl: string | undefined;
    let capturedToken: string | undefined;
    const plan: TeamPlan = {
      version: 1,
      intent: "failing plan",
      tasks: [task("t1"), task("t2")],
      finalization: { instruction: "finish", reviewerRequired: false }
    };
    const orchestrator = new Orchestrator({
      planner: {
        createPlan: async () => plan,
        finalize: async () => {
          throw new Error("finalize boom");
        }
      },
      executor: {
        executeTask: async (current, context) => {
          capturedUrl = context.p2pMcp?.url;
          capturedToken = context.p2pMcp?.token;
          return done(current.id);
        }
      },
      maxRetries: 0,
      events: { emit: () => undefined }
    });

    const result = await orchestrator.run("failing plan", "/tmp/project");
    expect(result.status).toBe("failed");
    expect(capturedUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

    await expect(
      fetch(capturedUrl!, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${capturedToken!}`
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
      })
    ).rejects.toThrow();
  });

  it("passes mcpServers metadata to Harness.prompt when context.p2pMcp is present", async () => {
    let receivedOptions: HarnessPromptOptions | undefined;
    const descriptor: HarnessDescriptor = {
      id: "stub",
      name: "Stub",
      command: "stub",
      args: [],
      roles: ["coder", "planner", "reviewer", "worker"],
      protocol: "acp-v2"
    };
    const stubHarness: Harness = {
      descriptor,
      async initialize() {},
      async prompt(options: HarnessPromptOptions): Promise<HarnessPromptResult> {
        receivedOptions = options;
        return {
          text: "```json\n" + JSON.stringify(done("t1")) + "\n```",
          sessionId: "s1",
          stopReason: "end_turn"
        };
      },
      async cancel() {},
      async close() {}
    };

    const runtimeOptions: AgentRuntimeOptions = {
      provider: { create: () => stubHarness },
      bindings: {
        planner: { harness: "stub" },
        workers: { coder: { harness: "stub" } },
        defaultWorker: { harness: "stub" }
      },
      resolveHarness: () => descriptor
    };

    const context: RunContext = {
      runId: "run-h1",
      goal: "goal",
      cwd: "/tmp/workspace",
      signal: new AbortController().signal,
      emit: async () => undefined,
      now: () => new Date(),
      p2pMcp: {
        url: "http://127.0.0.1:45678/mcp",
        token: "secret-token"
      }
    };

    const result = await new HarnessTaskExecutor(runtimeOptions).executeTask(
      task("t1"),
      context
    );
    expect(result.status).toBe("done");
    expect(receivedOptions?.mcpServers).toEqual([
      {
        type: "http",
        name: "ateam-p2p",
        url: "http://127.0.0.1:45678/mcp",
        headers: [
          { name: "Authorization", value: "Bearer secret-token" },
          { name: "X-ATeam-Task-Id", value: "t1" }
        ]
      }
    ]);
  });
});
