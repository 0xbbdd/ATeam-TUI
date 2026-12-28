import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";

interface FakeSession {
  model?: string;
  id: string;
  cwd: string;
  cancelled: boolean;
  idleSent: boolean;
  idempotency: Map<string, string>;
}

interface FakeTrace {
  event: "start" | "prompt" | "cancel" | "model";
  pid?: number;
  sessionId?: string;
  prompt?: string;
  idempotencyKey?: string;
  model?: string;
}

function trace(record: FakeTrace): void {
  const target =
    process.env.FAKE_ACP_V2_AGENT_TRACE_FILE ??
    process.env.FAKE_ACP_AGENT_TRACE_FILE;
  if (!target) return;
  appendFileSync(target, `${JSON.stringify(record)}\n`, "utf8");
}

function extractPromptText(blocks: acp.ContentBlock[]): string {
  return blocks
    .filter((block): block is acp.TextContent & { type: "text" } => block.type === "text")
    .map((block) => block.text)
    .join("");
}

function fakeTeamResponse(prompt: string): string | undefined {
  if (prompt.includes("You are the ATeam planner") && prompt.includes("Required JSON shape")) {
    const isolated = prompt.includes("__isolated__");
    return "```json\n" + JSON.stringify({
      version: 1,
      intent: "complete the requested task",
      tasks: [
        {
          id: "t1",
          role: isolated ? "coder" : "researcher",
          title: "Inspect and complete task",
          instruction: "Produce a bounded result for the goal",
          dependsOn: [],
          workspace: isolated ? "isolated" : "readonly",
          acceptance: ["Return a concrete result"],
          priority: "high"
        }
      ],
      finalization: { instruction: "Summarize the result", reviewerRequired: false }
    }) + "\n```";
  }
  if (prompt.includes("You are the ATeam reviewer")) {
    return "```json\n" + JSON.stringify({
      taskId: "t1",
      approved: true,
      summary: "Fake review approved",
      issues: []
    }) + "\n```";
  }
  if (prompt.includes("You are an ATeam")) {
    return "```json\n" + JSON.stringify({
      taskId: "t1",
      status: "done",
      summary: "Fake worker completed the task",
      changedFiles: [],
      artifacts: [],
      tests: [{ command: "fake-check", status: "passed" }],
      blockers: []
    }) + "\n```";
  }
  if (prompt.includes("Produce a concise final answer")) {
    return "Fake team completed the goal.";
  }
  return undefined;
}

function makeSessionId(index: number): string {
  return `fake-v2-session-${index}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

async function writeStdout(chunk: Uint8Array): Promise<void> {
  if (!process.stdout.write(chunk)) {
    await once(process.stdout, "drain");
  }
}

async function finish(
  session: FakeSession,
  client: acp.AgentContext,
  stopReason: string
): Promise<void> {
  if (session.idleSent) return;
  session.idleSent = true;
  await client.notify(acp.methods.client.session.update, {
    sessionId: session.id,
    update: {
      sessionUpdate: "state_update",
      state: "idle",
      stopReason
    } as acp.SessionUpdate
  });
}

/**
 * Fake ACP v2 agent used by integration tests. It supports team JSON output,
 * prompt idempotency, cancellation and permission requests.
 */
export function createFakeAcpV2Agent(): acp.AgentApp {
  const sessions = new Map<string, FakeSession>();
  let nextSessionIndex = 1;
  const app = acp.agent({ name: "fake-acp-v2-agent" });

  app.onRequest(acp.methods.agent.initialize, ({ params }) => ({
    protocolVersion: Math.min(params.protocolVersion, acp.PROTOCOL_VERSION),
    info: {
      name: "fake-acp-v2-agent",
      title: "Fake ACP v2 Agent",
      version: "0.6.0"
    },
    capabilities: {
      session: {}
    }
  }));

  app.onRequest(acp.methods.agent.session.new, ({ params }) => {
    const sessionId = makeSessionId(nextSessionIndex++);
    sessions.set(sessionId, {
      id: sessionId,
      cwd: params.cwd,
      cancelled: false,
      idleSent: true,
      idempotency: new Map()
    });
    return { sessionId };
  });

  app.onRequest(acp.methods.agent.session.list, () => ({
    sessions: [...sessions.values()].map((session) => ({
      sessionId: session.id,
      cwd: session.cwd,
      updatedAt: new Date().toISOString()
    }))
  }));

  app.onRequest(acp.methods.agent.session.resume, ({ params, client }) => {
    const session = sessions.get(params.sessionId);
    if (!session || session.cwd !== params.cwd) {
      throw acp.RequestError.sessionNotFound(params.sessionId);
    }
    session.idleSent = true;
    void client.notify(acp.methods.client.session.update, {
      sessionId: session.id,
      update: { sessionUpdate: "state_update", state: "idle" }
    });
    return {};
  });

  app.onRequest(acp.methods.agent.session.close, ({ params }) => {
    const session = sessions.get(params.sessionId);
    if (session) session.cancelled = true;
    return {};
  });

  app.onRequest(acp.methods.agent.session.setConfigOption, ({ params }) => {
    const session = sessions.get(params.sessionId);
    if (!session) throw acp.RequestError.sessionNotFound(params.sessionId);
    if (params.configId === "model" && typeof params.value === "string") {
      session.model = params.value;
      trace({ event: "model", sessionId: session.id, model: params.value });
    }
    return { configOptions: [] };
  });

  app.onRequest(acp.methods.agent.session.prompt, ({ params, client }) => {
    const session = sessions.get(params.sessionId);
    if (!session) throw acp.RequestError.sessionNotFound(params.sessionId);

    const key = params.idempotencyKey;
    if (key) {
      const existing = session.idempotency.get(key);
      if (existing) return { messageId: existing };
    }

    const prompt = extractPromptText(params.prompt);
    const messageId = `fake-v2-message-${crypto.randomUUID()}`;
    if (key) session.idempotency.set(key, messageId);
    session.cancelled = false;
    session.idleSent = false;
    trace({
      event: "prompt",
      sessionId: session.id,
      prompt,
      ...(key ? { idempotencyKey: key } : {}),
      ...(session.model === undefined ? {} : { model: session.model })
    });
    void processPrompt(session, prompt, messageId, client);
    return { messageId };
  });

  app.onNotification(acp.methods.agent.session.cancel, ({ params, client }) => {
    const session = sessions.get(params.sessionId);
    if (!session) return;
    session.cancelled = true;
    trace({ event: "cancel", sessionId: session.id });
    void finish(session, client, "cancelled").catch(() => undefined);
  });

  return app;
}

async function processPrompt(
  session: FakeSession,
  prompt: string,
  messageId: string,
  client: acp.AgentContext
): Promise<void> {
  try {
    await client.notify(acp.methods.client.session.update, {
      sessionId: session.id,
      update: {
        sessionUpdate: "user_message",
        messageId,
        content: [{ type: "text", text: prompt }]
      }
    });
    if (session.cancelled || session.idleSent) return;
    await client.notify(acp.methods.client.session.update, {
      sessionId: session.id,
      update: {
        sessionUpdate: "state_update",
        state: "running"
      }
    });
    if (session.cancelled || session.idleSent) return;

    await client.notify(acp.methods.client.session.update, {
      sessionId: session.id,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "echo-tool",
        title: "Echo prompt",
        kind: "read",
        status: "pending"
      }
    });
    await client.notify(acp.methods.client.session.update, {
      sessionId: session.id,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "echo-tool",
        status: "completed"
      }
    });

    if (prompt.includes("__permission__")) {
      const permission = await client.request(
        acp.methods.client.session.requestPermission,
        {
          sessionId: session.id,
          title: "Write a file",
          subject: {
            type: "tool_call",
            toolCall: {
              toolCallId: "write-tool",
              title: "Write a file",
              kind: "edit",
              status: "pending"
            }
          },
          options: [
            {
              optionId: "allow-write",
              name: "Allow write",
              kind: "allow_once"
            },
            {
              optionId: "deny-write",
              name: "Deny write",
              kind: "reject_once"
            }
          ]
        }
      );

      const allowed =
        permission.outcome.outcome === "selected" &&
        permission.outcome.optionId === "allow-write";
      if (!allowed) {
        await client.notify(acp.methods.client.session.update, {
          sessionId: session.id,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: `permission-${messageId}`,
            content: { type: "text", text: "permission denied" }
          }
        });
        await finish(session, client, "refusal");
        return;
      }
    }

    const slow = prompt.includes("__slow__");
    const teamResponse = process.env.FAKE_ACP_TEAM_MODE === "1"
      ? fakeTeamResponse(prompt)
      : undefined;
    const response = teamResponse ?? `Received (${session.id}): ${prompt}`;
    const chunkSize = slow ? 2 : 8;
    const delayMs = slow ? 20 : 2;

    for (let offset = 0; offset < response.length; offset += chunkSize) {
      if (session.cancelled || session.idleSent) return;
      const text = response.slice(offset, offset + chunkSize);
      await client.notify(acp.methods.client.session.update, {
        sessionId: session.id,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId,
          content: { type: "text", text }
        }
      });
      await sleep(delayMs);
    }

    if (session.cancelled || session.idleSent) return;
    await finish(session, client, "end_turn");
  } catch (error) {
    if (!session.cancelled && !session.idleSent) {
      await finish(session, client, "error").catch(() => undefined);
    }
    process.stderr.write(
      `fake ACP v2 prompt failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`
    );
  }
}

export async function runFakeAcpV2Agent(): Promise<void> {
  trace({ event: "start", pid: process.pid });

  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      process.stdin.on("data", (chunk: Buffer) => {
        controller.enqueue(new Uint8Array(chunk));
      });
      process.stdin.once("end", () => controller.close());
      process.stdin.once("error", (error) => controller.error(error));
    },
    cancel() {
      process.stdin.destroy();
    }
  });
  const output = new WritableStream<Uint8Array>({
    write(chunk) {
      return writeStdout(chunk);
    }
  });
  const connection = createFakeAcpV2Agent().connect(acp.ndJsonStream(output, input));
  await connection.closed;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && pathToFileURL(resolve(entry)).href === import.meta.url;
}

if (isMainModule()) {
  runFakeAcpV2Agent().catch((error: unknown) => {
    process.stderr.write(
      `fake ACP v2 agent failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`
    );
    process.exitCode = 1;
  });
}
