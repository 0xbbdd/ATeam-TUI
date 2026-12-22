import { randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import type { OrchestratorEvent, TaskStatus } from "../protocol/events.js";
import type { TaskSpec } from "../protocol/team.js";
import type {
  AcpRunInput,
  AcpRunOutput,
  AcpRunService
} from "./server.js";
import type { AcpPermissionBroker } from "./permission-broker.js";
import type { SqliteRunStore } from "../storage/store.js";
import type {
  AcpPermissionRequest,
  PermissionDecision
} from "./permission.js";

export type { AcpRunInput, AcpRunOutput, AcpRunService } from "./server.js";

export const DEFAULT_MAX_PROMPT_QUEUE_SIZE = 8;

export interface AcpV2AgentOptions {
  /** Maximum number of follow-up prompts that may wait per session (default: 8). */
  maxQueueSize?: number;
  /** Clear remaining queued prompts when the active turn fails (default: true). */
  clearQueueOnFailure?: boolean;
}

interface PlanEntryState {
  status: acp.PlanEntryStatus;
  title: string;
  priority: acp.PlanEntryPriority;
}

interface PromptIdempotencyRecord {
  messageId: string;
  prompt: string;
}

interface QueuedPromptEntry {
  messageId: string;
  prompt: string;
  client: acp.AgentContext;
  userMessageEmitted: boolean;
}

interface SessionState {
  sessionId: string;
  cwd: string;
  title: string | undefined;
  open: boolean;
  state: "idle" | "running";
  lastStopReason: string | undefined;
  updatedAt: string;
  abort: AbortController | null;
  runPromise: Promise<void> | null;
  queuedPrompts: QueuedPromptEntry[];
  planEntries: Map<string, PlanEntryState>;
  announcedChildren: Set<string>;
  idempotency: Map<string, PromptIdempotencyRecord>;
}

/**
 * ACP v2 Agent that keeps the Planner as the user-facing session while
 * projecting worker activity through v2 child-session updates and buffering
 * follow-up prompts in a bounded per-session FIFO queue.
 */
export class ATeamAcpV2Agent {
  readonly #service: AcpRunService;
  readonly #allowedRoot: string | undefined;
  readonly #permissions: AcpPermissionBroker | undefined;
  readonly #store: SqliteRunStore | undefined;
  readonly #maxQueueSize: number;
  readonly #clearQueueOnFailure: boolean;
  readonly #sessions = new Map<string, SessionState>();
  #activeRunSessionId: string | undefined;

  constructor(
    service: AcpRunService,
    allowedRoot?: string,
    permissions?: AcpPermissionBroker,
    store?: SqliteRunStore,
    options: AcpV2AgentOptions = {}
  ) {
    const maxQueueSize = options.maxQueueSize ?? DEFAULT_MAX_PROMPT_QUEUE_SIZE;
    if (!Number.isInteger(maxQueueSize) || maxQueueSize < 0) {
      throw new RangeError("maxQueueSize must be a non-negative integer");
    }
    this.#service = service;
    this.#allowedRoot = allowedRoot === undefined ? undefined : resolve(allowedRoot);
    this.#permissions = permissions;
    this.#store = store;
    this.#maxQueueSize = maxQueueSize;
    this.#clearQueueOnFailure = options.clearQueueOnFailure ?? true;
  }

  initialize(_params: acp.InitializeRequest): acp.InitializeResponse {
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      info: {
        name: "ateam-cli",
        title: "ATeam CLI",
        version: "0.6.0"
      },
      capabilities: {
        session: {}
      }
    };
  }

  newSession(params: acp.NewSessionRequest): acp.NewSessionResponse {
    const cwd = this.#validateCwd(params.cwd);
    const sessionId = `ateam-v2-${randomUUID()}`;
    const updatedAt = new Date().toISOString();
    this.#store?.createSession({
      id: sessionId,
      title: "ACP session",
      cwd
    });
    this.#sessions.set(sessionId, {
      sessionId,
      cwd,
      title: undefined,
      open: true,
      state: "idle",
      lastStopReason: undefined,
      updatedAt,
      abort: null,
      runPromise: null,
      queuedPrompts: [],
      planEntries: new Map(),
      announcedChildren: new Set(),
      idempotency: new Map()
    });
    return { sessionId };
  }

  listSessions(params: acp.ListSessionsRequest): acp.ListSessionsResponse {
    let expectedCwd: string | undefined;
    if (params.cwd != null) expectedCwd = this.#validateCwd(params.cwd);

    const merged = new Map<
      string,
      { sessionId: string; cwd: string; title?: string; updatedAt: string }
    >();
    if (this.#store) {
      for (const persisted of this.#store.listSessions(
        expectedCwd === undefined ? {} : { cwd: expectedCwd }
      )) {
        merged.set(persisted.id, {
          sessionId: persisted.id,
          cwd: persisted.cwd,
          title: persisted.title,
          updatedAt: persisted.updatedAt
        });
      }
    }
    for (const session of this.#sessions.values()) {
      if (expectedCwd !== undefined && session.cwd !== expectedCwd) continue;
      merged.set(session.sessionId, {
        sessionId: session.sessionId,
        cwd: session.cwd,
        ...(session.title === undefined ? {} : { title: session.title }),
        updatedAt: session.updatedAt
      });
    }

    const sessions = [...merged.values()].sort((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt)
    );
    return { sessions };
  }

  async resumeSession(
    params: acp.ResumeSessionRequest,
    client?: acp.AgentContext
  ): Promise<acp.ResumeSessionResponse> {
    let session = this.#sessions.get(params.sessionId);
    if (!session && this.#store) {
      const persisted = this.#store.getSession(params.sessionId);
      if (persisted) {
        session = {
          sessionId: persisted.id,
          cwd: persisted.cwd,
          title: persisted.title,
          open: true,
          state: "idle",
          lastStopReason: undefined,
          updatedAt: persisted.updatedAt,
          abort: null,
          runPromise: null,
          queuedPrompts: [],
          planEntries: new Map(),
          announcedChildren: new Set(),
          idempotency: new Map()
        };
        this.#sessions.set(persisted.id, session);
      }
    }
    if (!session) throw acp.RequestError.sessionNotFound(params.sessionId);
    const cwd = this.#validateCwd(params.cwd);
    if (session.cwd !== cwd) {
      throw acp.RequestError.invalidParams(
        { cwd: params.cwd },
        `session cwd ${params.cwd} does not match ${session.cwd}`
      );
    }

    session.open = true;
    session.updatedAt = new Date().toISOString();
    if (client) await this.#sendState(session, client);
    return {};
  }

  async closeSession(
    params: acp.CloseSessionRequest,
    client?: acp.AgentContext
  ): Promise<acp.CloseSessionResponse> {
    const session = this.#sessions.get(params.sessionId);
    if (!session) return {};

    session.open = false;
    session.queuedPrompts.length = 0;
    session.abort?.abort(new Error("ACP session closed"));
    if (session.runPromise) {
      await settleWithin(session.runPromise, 2_000);
    }
    if (session.state === "running" && client) {
      session.state = "idle";
      session.lastStopReason = "cancelled";
      await this.#sendIdle(session, client, "cancelled").catch(() => undefined);
    }
    return {};
  }

  getQueuedPrompts(
    sessionId: string
  ): readonly { messageId: string; prompt: string }[] {
    const session = this.#sessions.get(sessionId);
    if (!session) return [];
    return session.queuedPrompts.map(({ messageId, prompt }) => ({
      messageId,
      prompt
    }));
  }

  prompt(params: acp.PromptRequest, client: acp.AgentContext): acp.PromptResponse {
    const session = this.#requireSession(params.sessionId);
    if (!session.open) {
      throw acp.RequestError.invalidParams(
        { sessionId: params.sessionId },
        "session is closed; call session/resume first"
      );
    }

    const prompt = promptText(params.prompt);
    const key = params.idempotencyKey;
    if (key) {
      const existing = session.idempotency.get(key);
      if (existing) {
        if (existing.prompt !== prompt) {
          throw acp.RequestError.invalidParams(
            { idempotencyKey: key },
            "idempotencyKey was already used for a different prompt"
          );
        }
        return { messageId: existing.messageId };
      }
    }

    if (
      this.#activeRunSessionId !== undefined &&
      this.#activeRunSessionId !== session.sessionId
    ) {
      throw acp.RequestError.invalidParams(
        { sessionId: params.sessionId },
        "ATeam currently supports one active prompt turn per connection"
      );
    }

    if (session.state === "running") {
      if (session.queuedPrompts.length >= this.#maxQueueSize) {
        throw acp.RequestError.invalidParams(
          {
            sessionId: params.sessionId,
            maxQueueSize: this.#maxQueueSize
          },
          `Prompt queue is full (max ${this.#maxQueueSize} queued prompts per session)`
        );
      }

      const messageId = `ateam-user-${randomUUID()}`;
      if (key) session.idempotency.set(key, { messageId, prompt });
      const position = session.queuedPrompts.length + 1;
      session.queuedPrompts.push({
        messageId,
        prompt,
        client,
        userMessageEmitted: true
      });
      session.updatedAt = new Date().toISOString();

      void (async () => {
        await client.notify(acp.methods.client.session.update, {
          sessionId: session.sessionId,
          update: {
            sessionUpdate: "user_message",
            messageId,
            content: [{ type: "text", text: prompt }]
          }
        });
        await this.#sendTextChunk(
          session,
          client,
          `${messageId}-queued`,
          `Queued (#${position}): will run after the active turn completes.\n`
        );
      })().catch(() => undefined);

      return { messageId };
    }

    const messageId = `ateam-user-${randomUUID()}`;
    if (key) session.idempotency.set(key, { messageId, prompt });
    session.updatedAt = new Date().toISOString();
    session.state = "running";
    session.announcedChildren.clear();
    this.#activeRunSessionId = session.sessionId;

    const initialEntry: QueuedPromptEntry = {
      messageId,
      prompt,
      client,
      userMessageEmitted: false
    };
    const run = this.#runSessionLoop(session, initialEntry);
    session.runPromise = run;
    void run.finally(() => {
      if (session.runPromise === run) session.runPromise = null;
    });

    return { messageId };
  }

  cancel(params: acp.CancelSessionNotification): void {
    const session = this.#sessions.get(params.sessionId);
    if (!session) return;
    session.queuedPrompts.length = 0;
    session.abort?.abort(new Error("ACP prompt cancelled"));
  }

  async cancelAll(): Promise<void> {
    const runs: Promise<void>[] = [];
    for (const session of this.#sessions.values()) {
      session.queuedPrompts.length = 0;
      session.abort?.abort(new Error("ACP connection closed"));
      if (session.runPromise) runs.push(session.runPromise);
    }
    await Promise.allSettled(runs);
  }

  async #runSessionLoop(
    session: SessionState,
    initialEntry: QueuedPromptEntry
  ): Promise<void> {
    let current: QueuedPromptEntry | undefined = initialEntry;
    let lastClient = initialEntry.client;
    let stopReason: string = "end_turn";

    try {
      while (current !== undefined) {
        lastClient = current.client;
        session.announcedChildren.clear();
        stopReason = await this.#executeSingleTurn(session, current);

        if (!session.open) {
          session.queuedPrompts.length = 0;
          break;
        }

        if (stopReason !== "end_turn") {
          const shouldClear =
            stopReason === "cancelled" || this.#clearQueueOnFailure;
          if (shouldClear && session.queuedPrompts.length > 0) {
            const dropped = session.queuedPrompts.splice(0).length;
            await this.#sendTextChunk(
              session,
              lastClient,
              `ateam-queue-cleared-${randomUUID()}`,
              `Cleared ${dropped} queued prompt${dropped === 1 ? "" : "s"} because the active turn ${
                stopReason === "cancelled" ? "was cancelled" : "failed"
              }.\n`
            ).catch(() => undefined);
            break;
          }
          if (session.queuedPrompts.length === 0) break;
        }

        current = session.queuedPrompts.shift();
      }
    } finally {
      session.abort = null;
      session.state = "idle";
      session.lastStopReason = stopReason;
      session.updatedAt = new Date().toISOString();
      if (this.#activeRunSessionId === session.sessionId) {
        this.#activeRunSessionId = undefined;
      }
      await this.#sendIdle(session, lastClient, stopReason).catch(() => undefined);
    }
  }

  async #executeSingleTurn(
    session: SessionState,
    entry: QueuedPromptEntry
  ): Promise<string> {
    const { prompt, messageId, client, userMessageEmitted } = entry;
    const abort = new AbortController();
    session.abort = abort;
    let stopReason: string = "error";
    let finalSummary = "";
    const deactivatePermissions = this.#permissions?.activate(async (request) => {
      const response = await client.request(
        acp.methods.client.session.requestPermission,
        permissionRequestToV2(session.sessionId, request)
      );
      return response as unknown as PermissionDecision;
    });

    try {
      if (!userMessageEmitted) {
        await client.notify(acp.methods.client.session.update, {
          sessionId: session.sessionId,
          update: {
            sessionUpdate: "user_message",
            messageId,
            content: [{ type: "text", text: prompt }]
          }
        });
      }
      await this.#sendRunning(session, client);
      await this.#sendTextChunk(
        session,
        client,
        `${messageId}-status`,
        "Planner is analyzing the goal and building a task graph...\n"
      );

      const result: AcpRunOutput = await this.#service.runGoal({
        runId: `run-${randomUUID()}`,
        sessionId: session.sessionId,
        goal: prompt,
        cwd: session.cwd,
        signal: abort.signal,
        emit: (event: OrchestratorEvent) =>
          this.#handleEvent(session, client, event).catch(() => undefined)
      } satisfies AcpRunInput);

      finalSummary = result.summary.trim();
      if (abort.signal.aborted || result.status === "cancelled") {
        stopReason = "cancelled";
      } else if (result.status === "failed") {
        stopReason = "error";
      } else {
        stopReason = "end_turn";
      }

      if (finalSummary.length > 0) {
        await client.notify(acp.methods.client.session.update, {
          sessionId: session.sessionId,
          update: {
            sessionUpdate: "agent_message",
            messageId: `ateam-final-${randomUUID()}`,
            content: [{ type: "text", text: finalSummary }]
          }
        });
      }
      await this.#sendPlan(session, client);
    } catch (error) {
      if (abort.signal.aborted) {
        stopReason = "cancelled";
      } else {
        stopReason = "error";
        finalSummary = error instanceof Error ? error.message : String(error);
        await this.#sendTextChunk(
          session,
          client,
          `ateam-error-${randomUUID()}`,
          `Run error: ${finalSummary}\n`
        ).catch(() => undefined);
      }
    } finally {
      deactivatePermissions?.();
      if (session.abort === abort) {
        session.abort = null;
      }
    }
    return stopReason;
  }

  async #handleEvent(
    session: SessionState,
    client: acp.AgentContext,
    event: OrchestratorEvent
  ): Promise<void> {
    switch (event.type) {
      case "run.status":
        if (event.status === "planning" || event.status === "executing" || event.status === "reviewing") {
          await this.#sendRunning(session, client);
        }
        break;
      case "planner.output":
        break;
      case "plan.created":
        session.planEntries.clear();
        for (const task of event.tasks) {
          session.planEntries.set(task.id, {
            title: task.title,
            priority: task.priority ?? "medium",
            status: "pending"
          });
        }
        await this.#sendPlan(session, client);
        break;
      case "task.status": {
        const entry = session.planEntries.get(event.taskId);
        if (entry) entry.status = mapTaskStatus(event.status);
        await this.#sendPlan(session, client);
        break;
      }
      case "task.started":
        await this.#announceWorker(session, client, event.taskId, event.role, "running");
        break;
      case "task.output":
        await this.#ensureWorker(session, client, event.taskId);
        await this.#sendChildText(session, client, event.taskId, event.text);
        break;
      case "task.finished":
        await this.#ensureWorker(session, client, event.taskId);
        await this.#sendChildText(
          session,
          client,
          event.taskId,
          `\n[${event.result.status}] ${event.result.summary}\n`
        );
        await this.#finishWorker(session, client, event.taskId, event.result.status);
        break;
      case "review.finished":
        await this.#sendTextChunk(
          session,
          client,
          `review-${event.taskId}-${randomUUID()}`,
          `\nReview ${event.taskId}: ${event.approved ? "approved" : "changes requested"} — ${event.summary}\n`
        );
        break;
      case "run.finished":
        await this.#sendPlan(session, client);
        break;
      case "run.error":
        await this.#sendTextChunk(
          session,
          client,
          `run-error-${randomUUID()}`,
          `\nRun error: ${event.message}\n`
        );
        break;
      case "run.started":
        break;
    }
  }

  async #sendPlan(session: SessionState, client: acp.AgentContext): Promise<void> {
    if (session.planEntries.size === 0) return;
    const entries: acp.PlanEntry[] = [...session.planEntries.entries()].map(
      ([taskId, entry]) => ({
        content: `${taskId}: ${entry.title}`,
        priority: entry.priority,
        status: entry.status
      })
    );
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
  }

  async #sendRunning(session: SessionState, client: acp.AgentContext): Promise<void> {
    await client.notify(acp.methods.client.session.update, {
      sessionId: session.sessionId,
      update: { sessionUpdate: "state_update", state: "running" }
    });
  }

  async #sendState(session: SessionState, client: acp.AgentContext): Promise<void> {
    if (session.state === "running") {
      await this.#sendRunning(session, client);
      return;
    }
    await client.notify(acp.methods.client.session.update, {
      sessionId: session.sessionId,
      update: { sessionUpdate: "state_update", state: "idle" }
    });
  }

  async #sendIdle(
    session: SessionState,
    client: acp.AgentContext,
    stopReason: string
  ): Promise<void> {
    await client.notify(acp.methods.client.session.update, {
      sessionId: session.sessionId,
      update: idleSessionUpdate(stopReason)
    });
  }

  async #sendTextChunk(
    session: SessionState,
    client: acp.AgentContext,
    messageId: string,
    text: string
  ): Promise<void> {
    await client.notify(acp.methods.client.session.update, {
      sessionId: session.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId,
        content: { type: "text", text }
      }
    });
  }

  async #sendChildText(
    session: SessionState,
    client: acp.AgentContext,
    taskId: string,
    text: string
  ): Promise<void> {
    await client.notify(acp.methods.client.session.update, {
      sessionId: childSessionId(taskId),
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: `worker-message-${taskId}`,
        content: { type: "text", text }
      }
    });
  }

  async #ensureWorker(
    session: SessionState,
    client: acp.AgentContext,
    taskId: string
  ): Promise<void> {
    if (session.announcedChildren.has(taskId)) return;
    await this.#announceWorker(session, client, taskId, "worker", "running");
  }

  async #announceWorker(
    session: SessionState,
    client: acp.AgentContext,
    taskId: string,
    role: string,
    state: "running" | "idle"
  ): Promise<void> {
    session.announcedChildren.add(taskId);
    await client.notify(acp.methods.client.session.update, {
      sessionId: session.sessionId,
      update: {
        sessionUpdate: "subagent_update",
        sessionId: childSessionId(taskId),
        title: `Worker ${taskId}`,
        description: `${role} executing ${taskId}`,
        capabilities: {},
        state: state === "running" ? runningState() : idleState("end_turn"),
        cwd: session.cwd
      }
    });
  }

  async #finishWorker(
    session: SessionState,
    client: acp.AgentContext,
    taskId: string,
    status: string
  ): Promise<void> {
    const stopReason =
      status === "done" ? "end_turn" : status === "cancelled" ? "cancelled" : "refusal";
    await client.notify(acp.methods.client.session.update, {
      sessionId: childSessionId(taskId),
      update: idleSessionUpdate(stopReason)
    });
    await client.notify(acp.methods.client.session.update, {
      sessionId: session.sessionId,
      update: {
        sessionUpdate: "subagent_update",
        sessionId: childSessionId(taskId),
        state: idleState(stopReason)
      }
    });
  }

  #requireSession(sessionId: string): SessionState {
    const session = this.#sessions.get(sessionId);
    if (!session) throw acp.RequestError.sessionNotFound(sessionId);
    return session;
  }

  #validateCwd(cwd: string): string {
    if (!isAbsolute(cwd)) {
      throw acp.RequestError.invalidParams(
        { cwd },
        `cwd must be an absolute path: ${cwd}`
      );
    }
    const resolved = resolve(cwd);
    if (this.#allowedRoot && !isInside(this.#allowedRoot, resolved)) {
      throw acp.RequestError.invalidParams(
        { cwd },
        `cwd must be inside the configured ATeam root: ${this.#allowedRoot}`
      );
    }
    return resolved;
  }
}

export function createAcpV2App(
  service: AcpRunService,
  allowedRoot?: string,
  permissions?: AcpPermissionBroker,
  store?: SqliteRunStore,
  options?: AcpV2AgentOptions
): acp.AgentApp {
  const agent = new ATeamAcpV2Agent(service, allowedRoot, permissions, store, options);
  return acp
    .agent({ name: "ateam-cli-v2" })
    .onConnect((connection) => {
      connection.signal.addEventListener(
        "abort",
        () => {
          void agent.cancelAll();
        },
        { once: true }
      );
    })
    .onRequest(acp.methods.agent.initialize, ({ params }) => agent.initialize(params))
    .onRequest(acp.methods.agent.session.new, ({ params }) => agent.newSession(params))
    .onRequest(acp.methods.agent.session.list, ({ params }) => agent.listSessions(params))
    .onRequest(acp.methods.agent.session.resume, ({ params, client }) =>
      agent.resumeSession(params, client)
    )
    .onRequest(acp.methods.agent.session.close, ({ params, client }) =>
      agent.closeSession(params, client)
    )
    .onRequest(acp.methods.agent.session.prompt, ({ params, client }) =>
      agent.prompt(params, client)
    )
    .onNotification(acp.methods.agent.session.cancel, ({ params }) => {
      agent.cancel(params);
    });
}

export async function serveAcpV2(
  service: AcpRunService,
  allowedRoot?: string,
  permissions?: AcpPermissionBroker,
  store?: SqliteRunStore,
  options?: AcpV2AgentOptions
): Promise<void> {
  const input = Writable.toWeb(process.stdout);
  const output = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
  const agent = new ATeamAcpV2Agent(service, allowedRoot, permissions, store, options);
  const app = acp
    .agent({ name: "ateam-cli-v2" })
    .onConnect((connection) => {
      connection.signal.addEventListener(
        "abort",
        () => {
          void agent.cancelAll();
        },
        { once: true }
      );
    })
    .onRequest(acp.methods.agent.initialize, ({ params }) => agent.initialize(params))
    .onRequest(acp.methods.agent.session.new, ({ params }) => agent.newSession(params))
    .onRequest(acp.methods.agent.session.list, ({ params }) => agent.listSessions(params))
    .onRequest(acp.methods.agent.session.resume, ({ params, client }) =>
      agent.resumeSession(params, client)
    )
    .onRequest(acp.methods.agent.session.close, ({ params, client }) =>
      agent.closeSession(params, client)
    )
    .onRequest(acp.methods.agent.session.prompt, ({ params, client }) =>
      agent.prompt(params, client)
    )
    .onNotification(acp.methods.agent.session.cancel, ({ params }) => {
      agent.cancel(params);
    });

  const connection = app.connect(acp.ndJsonStream(input, output));
  try {
    await connection.closed;
  } finally {
    await agent.cancelAll();
  }
}

function promptText(blocks: acp.ContentBlock[]): string {
  return blocks
    .filter((block): block is acp.TextContent & { type: "text" } => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function mapTaskStatus(status: TaskStatus): acp.PlanEntryStatus {
  switch (status) {
    case "assigned":
    case "running":
    case "reviewing":
      return "in_progress";
    case "completed":
      return "completed";
    case "cancelled":
    case "failed":
    case "blocked":
      return "cancelled";
    default:
      return "pending";
  }
}

function childSessionId(taskId: string): string {
  return `worker-${taskId}`;
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel.length === 0 ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

function runningState(): acp.StateUpdate {
  return { state: "running" };
}

function idleState(stopReason: string): acp.StateUpdate {
  return {
    state: "idle",
    stopReason
  } as acp.StateUpdate;
}

function idleSessionUpdate(stopReason: string): acp.SessionUpdate {
  return {
    sessionUpdate: "state_update",
    ...idleState(stopReason)
  } as acp.SessionUpdate;
}

async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    promise.catch(() => undefined),
    new Promise<void>((resolvePromise) => {
      timer = setTimeout(resolvePromise, timeoutMs);
      timer.unref?.();
    })
  ]);
  if (timer) clearTimeout(timer);
}

function permissionRequestToV2(
  sessionId: string,
  request: AcpPermissionRequest
): acp.RequestPermissionRequest {
  const toolCall: acp.ToolCallUpdate = {
    toolCallId: request.toolCall.toolCallId
  };
  if (request.toolCall.title !== undefined) toolCall.title = request.toolCall.title;
  if (request.toolCall.kind !== undefined) {
    toolCall.kind = request.toolCall.kind as acp.ToolKind;
  }
  if (request.toolCall.status !== undefined) {
    toolCall.status = request.toolCall.status as acp.ToolCallStatus;
  }
  if (request.toolCall.locations !== undefined) {
    toolCall.locations = request.toolCall.locations as NonNullable<acp.ToolCallUpdate["locations"]>;
  }
  if (request.toolCall.rawInput !== undefined) toolCall.rawInput = request.toolCall.rawInput;
  if (request.toolCall.rawOutput !== undefined) toolCall.rawOutput = request.toolCall.rawOutput;
  return {
    sessionId,
    title: request.toolCall.title ?? "Tool call requires permission",
    subject: {
      type: "tool_call",
      toolCall
    },
    options: request.options as acp.PermissionOption[]
  };
}
