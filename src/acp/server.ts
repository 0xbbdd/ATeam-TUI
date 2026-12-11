import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import type { OrchestratorEvent, RunStatus, TaskStatus } from "../protocol/events.js";
import type { AcpPermissionBroker } from "./permission-broker.js";

export interface AcpRunInput {
  runId: string;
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
  readonly #sessions = new Map<string, SessionState>();
  #activeRunSessionId: string | undefined;
  #supportsSubagents = false;
  #supportsPlanUpdates = false;

  constructor(service: AcpRunService, permissions?: AcpPermissionBroker) {
    this.#service = service;
    this.#permissions = permissions;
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
        version: "0.1.0"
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

    const sessionId = `ateam-${randomUUID()}`;
    this.#sessions.set(sessionId, {
      sessionId,
      cwd: params.cwd,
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
    client: acp.AgentContext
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

    this.#activeRunSessionId = session.sessionId;
    const abort = new AbortController();
    session.abort = abort;
    const runId = `run-${randomUUID()}`;
    session.runId = runId;
    const goal = promptText(params.prompt);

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

    const deactivatePermissions = this.#permissions?.activate((request) =>
      client.request(acp.methods.client.session.requestPermission, {
        sessionId: session.sessionId,
        toolCall: request.toolCall,
        options: request.options
      })
    );

    try {
      const result = await this.#service.runGoal({
        runId,
        goal,
        cwd: session.cwd,
        signal: abort.signal,
        emit: (event) => this.#handleEvent(session, client, event)
      });

      if (abort.signal.aborted || result.status === "cancelled") {
        await this.#agentText(client, session.sessionId, "\nRun cancelled.\n");
        return { stopReason: "cancelled" };
      }

      const summary = result.summary.trim();
      if (summary.length > 0) {
        await this.#agentText(client, session.sessionId, `\n${summary}\n`);
      }
      return { stopReason: result.status === "completed" ? "end_turn" : "refusal" };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.#agentText(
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

  async #handleEvent(
    session: SessionState,
    client: acp.AgentContext,
    event: OrchestratorEvent
  ): Promise<void> {
    switch (event.type) {
      case "run.status":
      case "run.started":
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
        }
        break;
      }
      case "task.finished": {
        if (session.supportsSubagents) {
          const childId = childSessionId(event.taskId);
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
          if (session.announcedChildren.has(childId)) {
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
    await client.notify(acp.methods.client.session.update, {
      sessionId: session.sessionId,
      update: {
        sessionUpdate: "plan",
        entries: [...session.planEntries.entries()].map(([taskId, entry]) => ({
          content: `${taskId}: ${entry.title}`,
          priority: entry.priority,
          status: entry.status
        }))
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
}

export function createAcpApp(
  service: AcpRunService,
  permissions?: AcpPermissionBroker
): acp.AgentApp {
  const app = new ATeamAcpAgent(service, permissions);
  return acp
    .agent({ name: "ateam-cli" })
    .onRequest(acp.methods.agent.initialize, (ctx) => app.initialize(ctx.params))
    .onRequest(acp.methods.agent.session.new, (ctx) => app.newSession(ctx.params))
    .onRequest(acp.methods.agent.session.prompt, (ctx) =>
      app.prompt(ctx.params, ctx.client)
    )
    .onNotification(acp.methods.agent.session.cancel, (ctx) =>
      app.cancel(ctx.params)
    );
}

export async function serveAcp(
  service: AcpRunService,
  permissions?: AcpPermissionBroker
): Promise<void> {
  const input = Writable.toWeb(process.stdout);
  const output = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
  const stream = acp.ndJsonStream(input, output);
  const connection = createAcpApp(service, permissions).connect(stream);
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
    default:
      return "pending";
  }
}

function childSessionId(taskId: string): string {
  return `worker-${taskId}`;
}

export function statusLabel(status: RunStatus): string {
  return status.replaceAll("_", " ");
}
