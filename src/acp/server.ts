import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import * as v2 from "@agentclientprotocol/sdk/experimental/v2";
import type { OrchestratorEvent, TaskStatus } from "../protocol/events.js";
import type { AcpPermissionBroker } from "./permission-broker.js";
import { createAcpV2App } from "./v2-server.js";

export interface AcpRunInput {
  runId: string;
  sessionId?: string;
  goal: string;
  cwd: string;
  signal: AbortSignal;
  emit(event: OrchestratorEvent): void | Promise<void>;
}

export interface AcpRunOutput {
  status: "completed" | "failed" | "cancelled";
  summary: string;
}

export interface AcpRunService {
  runGoal(input: AcpRunInput): Promise<AcpRunOutput>;
}

interface SessionState {
  sessionId: string;
  cwd: string;
  supportsSubagents: boolean;
  supportsPlanUpdates: boolean;
  abort: AbortController | null;
  runId: string | null;
  planEntries: Map<string, { status: acp.PlanEntryStatus; title: string; priority: acp.PlanEntryPriority }>;
  announcedChildren: Set<string>;
}

export class ATeamAcpAgent {
  readonly #service: AcpRunService;
  readonly #permissions: AcpPermissionBroker | undefined;
  readonly #allowedRoot: string | undefined;
  readonly #sessions = new Map<string, SessionState>();
  #activeRunSessionId: string | undefined;
  #supportsSubagents = false;
  #supportsPlanUpdates = false;

  constructor(
    service: AcpRunService,
    permissions?: AcpPermissionBroker,
    allowedRoot?: string
  ) {
    this.#service = service;
    this.#permissions = permissions;
    this.#allowedRoot = allowedRoot === undefined ? undefined : resolve(allowedRoot);
  }

  async initialize(params: acp.InitializeRequest): Promise<acp.InitializeResponse> {
    this.#supportsSubagents = params.clientCapabilities?.subagents != null;
    this.#supportsPlanUpdates = params.clientCapabilities?.plan != null;
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: false
      },
      agentInfo: {
        name: "ATeam CLI",
        version: "0.6.0"
      }
    };
  }

  async newSession(params: acp.NewSessionRequest): Promise<acp.NewSessionResponse> {
    if (!isAbsolute(params.cwd)) {
      throw acp.RequestError.invalidParams(
        { cwd: params.cwd },
        `cwd must be an absolute path: ${params.cwd}`
      );
    }
    const sessionCwd = canonicalizeExistingPath(params.cwd);
    if (
      this.#allowedRoot &&
      !isInside(canonicalizeExistingPath(this.#allowedRoot), sessionCwd)
    ) {
      throw acp.RequestError.invalidParams(
        { cwd: params.cwd },
        `cwd must be inside the configured ATeam root: ${this.#allowedRoot}`
      );
    }

    const sessionId = `ateam-${randomUUID()}`;
    this.#sessions.set(sessionId, {
      sessionId,
      cwd: sessionCwd,
      supportsSubagents: this.#supportsSubagents,
      supportsPlanUpdates: this.#supportsPlanUpdates,
      abort: null,
      runId: null,
      planEntries: new Map(),
      announcedChildren: new Set()
    });
    return { sessionId };
  }

  async prompt(
    params: acp.PromptRequest,
    client: acp.AgentContext,
    requestSignal?: AbortSignal
  ): Promise<acp.PromptResponse> {
    const session = this.#sessions.get(params.sessionId);
    if (!session) {
      throw acp.RequestError.sessionNotFound(params.sessionId);
    }
    if (this.#activeRunSessionId !== undefined) {
      throw acp.RequestError.invalidParams(
        { sessionId: params.sessionId },
        "ATeam currently supports one active prompt turn per connection"
      );
    }

    const abort = new AbortController();
    const runId = `run-${randomUUID()}`;
    const runSignal = requestSignal
      ? AbortSignal.any([abort.signal, requestSignal])
      : abort.signal;
    this.#activeRunSessionId = session.sessionId;
    session.abort = abort;
    session.runId = runId;
    session.announcedChildren.clear();
    let deactivatePermissions: (() => void) | undefined;

    try {
      deactivatePermissions = this.#permissions?.activate((request) => {
        const permSignal = request.signal
          ? AbortSignal.any([runSignal, request.signal])
          : runSignal;
        return client.request(
          acp.methods.client.session.requestPermission,
          {
            sessionId: session.sessionId,
            toolCall: request.toolCall,
            options: request.options
          },
          { cancellationSignal: permSignal, stopWaitingOnCancel: true }
        );
      });

      await client.notify(acp.methods.client.session.update, {
        sessionId: session.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "Planner is analyzing the goal and building a task graph...\n"
          }
        }
      });

      const result = await this.#service.runGoal({
        runId,
        sessionId: session.sessionId,
        goal: promptText(params.prompt),
        cwd: session.cwd,
        signal: runSignal,
        emit: (event) => this.#handleEvent(session, client, event)
      });

      if (runSignal.aborted || result.status === "cancelled") {
        await this.#safeAgentText(client, session.sessionId, "\nRun cancelled.\n");
        return { stopReason: "cancelled" };
      }

      const summary = result.summary.trim();
      if (summary.length > 0) {
        await this.#safeAgentText(client, session.sessionId, `\n${summary}\n`);
      }
      return { stopReason: result.status === "completed" ? "end_turn" : "refusal" };
    } catch (error) {
      if (runSignal.aborted) {
        await this.#safeAgentText(client, session.sessionId, "\nRun cancelled.\n");
        return { stopReason: "cancelled" };
      }
      const message = error instanceof Error ? error.message : String(error);
      await this.#safeAgentText(
        client,
        session.sessionId,
        `\nATeam run failed: ${message}\n`
      );
      return { stopReason: "refusal" };
    } finally {
      deactivatePermissions?.();
      if (session.runId === runId) {
        session.runId = null;
        session.abort = null;
      }
      if (this.#activeRunSessionId === session.sessionId) {
        this.#activeRunSessionId = undefined;
      }
    }
  }

  cancel(params: acp.CancelNotification): void {
    this.#sessions.get(params.sessionId)?.abort?.abort();
  }

  cancelAll(): void {
    for (const session of this.#sessions.values()) {
      session.abort?.abort(new Error("ACP connection closed"));
    }
  }

  async #handleEvent(
    session: SessionState,
    client: acp.AgentContext,
    event: OrchestratorEvent
  ): Promise<void> {
    switch (event.type) {
      case "run.status":
      case "run.started":
      case "planner.output":
        break;
      case "plan.created": {
        session.planEntries.clear();
        for (const task of event.tasks) {
          session.planEntries.set(task.id, {
            status: "pending",
            title: task.title,
            priority: task.priority
          });
        }
        await this.#sendPlan(client, session);
        break;
      }
      case "task.status": {
        const status = mapTaskStatus(event.status);
        if (status) {
          const current = session.planEntries.get(event.taskId);
          if (current) {
            current.status = status;
          }
          await this.#sendPlan(client, session);
        }
        break;
      }
      case "task.started": {
        const childId = childSessionId(event.taskId);
        if (session.supportsSubagents && !session.announcedChildren.has(childId)) {
          session.announcedChildren.add(childId);
          await client.notify(acp.methods.client.session.update, {
            sessionId: session.sessionId,
            update: {
              sessionUpdate: "subagent_update",
              sessionId: childId,
              title: `Worker ${event.taskId}`,
              description: `${event.role} executing ${event.taskId}`,
              state: { state: "running" }
            }
          });
        }
        break;
      }
      case "task.output": {
        if (session.supportsSubagents) {
          await client.notify(acp.methods.client.session.update, {
            sessionId: childSessionId(event.taskId),
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: event.text }
            }
          });
        } else if (event.text.trim().length > 0) {
          await this.#agentText(
            client,
            session.sessionId,
            `\n[worker ${event.taskId}] ${event.text}`
          );
        }
        break;
      }
      case "task.finished": {
        if (!session.supportsSubagents) {
          await this.#agentText(
            client,
            session.sessionId,
            `\n[worker ${event.taskId}] ${event.result.status}: ${event.result.summary}\n`
          );
          break;
        }
        const childId = childSessionId(event.taskId);
        if (session.announcedChildren.has(childId)) {
          await client.notify(acp.methods.client.session.update, {
            sessionId: childId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: `\n[${event.result.status}] ${event.result.summary}\n`
              }
            }
          });
          await client.notify(acp.methods.client.session.update, {
            sessionId: session.sessionId,
            update: {
              sessionUpdate: "subagent_update",
              sessionId: childId,
              state: {
                state: "idle",
                stopReason:
                  event.result.status === "done"
                    ? "end_turn"
                    : event.result.status === "cancelled"
                      ? "cancelled"
                      : "refusal"
              }
            }
          });
        }
        break;
      }
      case "review.finished":
        await this.#agentText(
          client,
          session.sessionId,
          `\nReview ${event.taskId}: ${event.approved ? "approved" : "changes requested"} — ${event.summary}\n`
        );
        break;
      case "run.finished":
        await this.#sendPlan(client, session);
        break;
      case "run.error":
        await this.#agentText(client, session.sessionId, `\nRun error: ${event.message}\n`);
        break;
    }
  }

  async #sendPlan(client: acp.AgentContext, session: SessionState): Promise<void> {
    if (session.planEntries.size === 0) return;
    const entries = [...session.planEntries.entries()].map(([taskId, entry]) => ({
      content: `${taskId}: ${entry.title}`,
      priority: entry.priority,
      status: entry.status
    }));
    if (session.supportsPlanUpdates) {
      await client.notify(acp.methods.client.session.update, {
        sessionId: session.sessionId,
        update: {
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId: "ateam-plan",
            entries
          }
        }
      });
      return;
    }
    await client.notify(acp.methods.client.session.update, {
      sessionId: session.sessionId,
      update: {
        sessionUpdate: "plan",
        entries
      }
    });
  }

  async #agentText(
    client: acp.AgentContext,
    sessionId: string,
    text: string
  ): Promise<void> {
    await client.notify(acp.methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text }
      }
    });
  }

  async #safeAgentText(
    client: acp.AgentContext,
    sessionId: string,
    text: string
  ): Promise<void> {
    await this.#agentText(client, sessionId, text).catch(() => undefined);
  }
}

export function createAcpApp(
  service: AcpRunService,
  permissions?: AcpPermissionBroker,
  allowedRoot?: string
): acp.AgentApp {
  return bindAcpAgent(new ATeamAcpAgent(service, permissions, allowedRoot));
}

function bindAcpAgent(app: ATeamAcpAgent): acp.AgentApp {
  return acp
    .agent({ name: "ateam-cli" })
    .onConnect((connection) => {
      connection.signal.addEventListener(
        "abort",
        () => {
          app.cancelAll();
        },
        { once: true }
      );
    })
    .onRequest(acp.methods.agent.initialize, (ctx) => app.initialize(ctx.params))
    .onRequest(acp.methods.agent.session.new, (ctx) => app.newSession(ctx.params))
    .onRequest(acp.methods.agent.session.prompt, (ctx) =>
      app.prompt(ctx.params, ctx.client, ctx.signal)
    )
    .onNotification(acp.methods.agent.session.cancel, (ctx) =>
      app.cancel(ctx.params)
    );
}

export async function serveAcp(
  service: AcpRunService,
  permissions?: AcpPermissionBroker,
  allowedRoot?: string
): Promise<void> {
  const input = Writable.toWeb(process.stdout);
  const output = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
  const stream = acp.ndJsonStream(input, output);
  const agent = new ATeamAcpAgent(service, permissions, allowedRoot);
  const connection = bindAcpAgent(agent).connect(stream);
  try {
    await connection.closed;
  } finally {
    agent.cancelAll();
  }
}

export async function serveAcpDual(
  service: AcpRunService,
  permissions?: AcpPermissionBroker,
  allowedRoot?: string
): Promise<void> {
  const input = Writable.toWeb(process.stdout);
  const output = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
  const stream = acp.ndJsonStream(input, output);
  const router = v2
    .agentProtocolRouter()
    .withV1(createAcpApp(service, permissions, allowedRoot))
    .withV2(createAcpV2App(service, allowedRoot, permissions));
  const connection = router.connect(stream);
  await connection.closed;
}

function promptText(blocks: acp.ContentBlock[]): string {
  return blocks
    .filter((block): block is acp.TextContent & { type: "text" } => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function mapTaskStatus(status: TaskStatus): acp.PlanEntryStatus | undefined {
  switch (status) {
    case "assigned":
    case "running":
    case "reviewing":
      return "in_progress";
    case "completed":
      return "completed";
    case "queued":
      return "pending";
    case "failed":
    case "blocked":
    case "cancelled":
      return undefined;
  }
}

function childSessionId(taskId: string): string {
  return `worker-${taskId}`;
}

function canonicalizeExistingPath(pathValue: string): string {
  const resolved = resolve(pathValue);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel.length === 0 ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}
