import { randomUUID } from "node:crypto";
import type {
  PermissionOption,
  RequestPermissionResponse
} from "@agentclientprotocol/sdk";
import type {
  AcpPermissionHandler,
  AcpPermissionRequest,
  PermissionDecision
} from "../acp/permission.js";
import { unwrapFinalAnswerText } from "../orchestrator/agents.js";
import type {
  SharedBoard,
  SharedBoardSnapshot
} from "../orchestrator/shared-board.js";
import type {
  EventSink,
  OrchestratorEvent,
  RunStatus,
  TaskStatus
} from "../protocol/events.js";
import type {
  AgentRole,
  TaskResult,
  TaskSpec,
  WorkspaceMode
} from "../protocol/team.js";

export type TranscriptKind = "user" | "planner" | "worker" | "system" | "error";

export interface TranscriptEntry {
  id: string;
  kind: TranscriptKind;
  text: string;
  createdAt: string;
  taskId?: string;
  streaming?: boolean;
  durationMs?: number;
}

export interface TuiTask {
  id: string;
  title: string;
  role: AgentRole;
  workspace: WorkspaceMode;
  status: TaskStatus;
  dependsOn: string[];
}

export interface TuiWorker {
  taskId: string;
  title: string;
  role: AgentRole;
  status: TaskStatus;
  recentOutput: string;
  stalled?: boolean;
  stallReason?: string;
  updatedAt: string;
}

export interface PermissionModalState {
  id: string;
  request: AcpPermissionRequest;
  options: PermissionOption[];
  selectedIndex: number;
}

export interface QueuedPrompt {
  readonly id: string;
  readonly text: string;
  readonly mode: "queue" | "steer";
  readonly createdAt: string;
}

export interface ActiveToolCall {
  readonly id: string;
  readonly title?: string;
  readonly taskId?: string;
}

export interface WorkerSession {
  readonly taskId: string;
  readonly title: string;
  readonly role: AgentRole;
  readonly status: TaskStatus;
  readonly kind: "worker" | "observer" | "reviewer";
  readonly messages: TranscriptEntry[];
  readonly busy: boolean;
  readonly stalled?: boolean;
  readonly stallReason?: string;
  readonly startedAt: number | null;
  readonly lastDurationMs: number | null;
  readonly updatedAt: string;
}

export type ActiveChatTarget =
  | { readonly kind: "planner" }
  | { readonly kind: "worker"; readonly taskId: string };

export interface BtwObserverState {
  readonly id: string;
  readonly question: string;
  readonly status: "running" | "completed" | "failed";
  readonly answer: string;
  readonly startedAt: number;
}

export interface TuiBudget {
  spentUSD: number;
  limitUSD?: number;
  inputTokens: number;
  outputTokens: number;
  warning: boolean;
  exceeded: boolean;
}

export interface RecruitmentEdge {
  readonly parentTaskId: string;
  readonly taskId: string;
  readonly role: AgentRole;
  readonly title: string;
  readonly depth: number;
  readonly createdAt: string;
}

export interface TuiState {
  transcript: TranscriptEntry[];
  runStatus: RunStatus;
  runId: string | null;
  sessionId: string | null;
  sessionTitle: string | null;
  contextSummary: string | null;
  compactedMessages: number;
  tasks: TuiTask[];
  workers: TuiWorker[];
  workerSessions: WorkerSession[];
  activeTarget: ActiveChatTarget;
  queuedPrompts: QueuedPrompt[];
  activeToolCalls: ActiveToolCall[];
  pendingSteer: QueuedPrompt | null;
  btwObserver: BtwObserverState | null;
  sharedBoard: SharedBoardSnapshot | null;
  recruitmentTree: RecruitmentEdge[];
  retiredTasks: string[];
  busy: boolean;
  runStartedAt: number | null;
  activeAbortController: AbortController | null;
  permissionModal: PermissionModalState | null;
  budget: TuiBudget | null;
  cwd: string;
  plannerHarness: string;
  protocolVersion: string;
}

export interface CreateTuiStoreOptions {
  cwd?: string;
  plannerHarness?: string;
  protocolVersion?: string;
  maxTranscriptEntries?: number;
  maxOutputChars?: number;
  now?: () => Date;
}

export interface LoadTuiSessionInput {
  id: string;
  title: string;
  cwd?: string;
  summary?: string | null;
  compactedUpToSeq?: number;
  messages: ReadonlyArray<{
    id: string;
    kind: TranscriptKind;
    content: string;
    createdAt: string;
    taskId?: string | null;
  }>;
  latestRun?: {
    id: string;
    status: RunStatus;
  } | null;
}

export interface TuiStore {
  readonly events: EventSink;
  readonly permissionHandler: AcpPermissionHandler;
  subscribe(listener: () => void): () => void;
  getSnapshot(): TuiState;
  beginUserTurn(goal: string): AbortController;
  completeRun(
    summary: string,
    status?: "completed" | "failed" | "cancelled"
  ): void;
  failRun(error: unknown): void;
  cancelActiveRun(reason?: string): void;
  resetConversation(): void;
  setSession(sessionId: string | null, title?: string | null): void;
  setContextCompaction(summary: string | null, compactedMessages: number): void;
  loadSession(session: LoadTuiSessionInput): void;
  addSystemMessage(text: string): void;
  enqueuePrompt(text: string, mode?: "queue" | "steer"): QueuedPrompt;
  requestSteer(text: string): {
    mode: "immediate" | "after_tool_call";
    item: QueuedPrompt;
  };
  dequeueNextPrompt(): QueuedPrompt | null;
  clearQueuedPrompts(): number;
  setActiveTarget(target: ActiveChatTarget): void;
  beginWorkerMessage(taskId: string, text: string): AbortController;
  appendWorkerStreamChunk(taskId: string, chunk: string): void;
  completeWorkerMessage(
    taskId: string,
    reply: string,
    status?: "completed" | "failed",
    controller?: AbortController
  ): void;
  startBtwObserver(question: string): { id: string; controller: AbortController };
  appendBtwOutput(id: string, chunk: string): void;
  finishBtwObserver(
    id: string,
    answer: string,
    status?: "completed" | "failed"
  ): void;
  dismissBtwObserver(): void;
  attachSharedBoard(board: SharedBoard | null): void;
  withdrawBoardClaim(claimId: string, reason?: string): boolean;
  requestPermission(
    request: AcpPermissionRequest
  ): Promise<PermissionDecision>;
  movePermissionSelection(delta: number): void;
  selectPermissionOption(index?: number): void;
  cancelPermission(): void;
}

interface PendingPermission {
  resolve: (decision: PermissionDecision) => void;
  request: AcpPermissionRequest;
  onAbort?: () => void;
}

const MAX_TRANSCRIPT_ENTRIES = 500;
const MAX_OUTPUT_CHARS = 8_000;

export class InkTuiStore implements TuiStore {
  readonly #listeners = new Set<() => void>();
  readonly #now: () => Date;
  readonly #maxTranscriptEntries: number;
  readonly #maxOutputChars: number;
  readonly #finalizedRuns = new Set<string>();
  #state: TuiState;
  #pendingPermission: PendingPermission | undefined;
  readonly #permissionQueue: PendingPermission[] = [];
  #entrySequence = 0;
  #permissionSequence = 0;
  #queueSequence = 0;
  #btwSequence = 0;
  #streamingEntryId: string | null = null;
  #streamingRunId: string | null = null;
  readonly #workerStreamingEntryIds = new Map<string, string>();
  readonly #workerAbortControllers = new Map<string, AbortController>();
  #btwAbortController: AbortController | null = null;
  #activeSharedBoard: SharedBoard | null = null;

  readonly events: EventSink = {
    emit: (event) => {
      this.#applyOrchestratorEvent(event);
    }
  };

  readonly permissionHandler: AcpPermissionHandler = (request) =>
    this.requestPermission(request);

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): TuiState => this.#state;

  constructor(options: CreateTuiStoreOptions = {}) {
    this.#now = options.now ?? (() => new Date());
    this.#maxTranscriptEntries =
      options.maxTranscriptEntries ?? MAX_TRANSCRIPT_ENTRIES;
    this.#maxOutputChars = options.maxOutputChars ?? MAX_OUTPUT_CHARS;
    this.#state = {
      transcript: [],
      runStatus: "idle",
      runId: null,
      sessionId: null,
      sessionTitle: null,
      contextSummary: null,
      compactedMessages: 0,
      tasks: [],
      workers: [],
      workerSessions: [],
      activeTarget: { kind: "planner" },
      queuedPrompts: [],
      activeToolCalls: [],
      pendingSteer: null,
      btwObserver: null,
      sharedBoard: null,
      recruitmentTree: [],
      retiredTasks: [],
      busy: false,
      runStartedAt: null,
      activeAbortController: null,
      permissionModal: null,
      budget: null,
      cwd: options.cwd ?? process.cwd(),
      plannerHarness: options.plannerHarness ?? "claude",
      protocolVersion: formatProtocolVersion(options.protocolVersion ?? "ACP v2")
    };
  }

  beginUserTurn(goal: string): AbortController {
    const previous = this.#state.activeAbortController;
    if (previous && !previous.signal.aborted) {
      previous.abort(new Error("Superseded by a new planner turn"));
    }
    this.#cancelAllPermissions();

    const controller = new AbortController();
    const runId = `run-ui-${randomUUID()}`;
    const entry = this.#makeEntry("user", goal);
    this.#streamingEntryId = null;
    this.#streamingRunId = null;
    this.#state = {
      ...this.#state,
      transcript: this.#limitTranscript([...this.#state.transcript, entry]),
      runStatus: "planning",
      runId,
      tasks: [],
      workers: [],
      activeToolCalls: [],
      pendingSteer: null,
      sharedBoard: null,
      recruitmentTree: [],
      retiredTasks: [],
      busy: true,
      runStartedAt: this.#now().getTime(),
      activeAbortController: controller,
      permissionModal: null,
      budget: null
    };
    this.#finalizedRuns.delete(runId);
    this.#notify();
    return controller;
  }

  completeRun(
    summary: string,
    status: "completed" | "failed" | "cancelled" = "completed"
  ): void {
    this.#finishRun(summary, status);
  }

  failRun(error: unknown): void {
    const message = errorMessage(error);
    this.#finishRun(message, "failed", "error");
  }

  cancelActiveRun(reason = "Cancelled by user"): void {
    const controller = this.#state.activeAbortController;
    if (!controller || controller.signal.aborted) return;

    controller.abort(new Error(reason));
    this.#cancelAllPermissions();
    const entry = this.#makeEntry("system", "Cancellation requested. Waiting for workers to stop...");
    this.#state = {
      ...this.#state,
      runStatus: "cancelled",
      transcript: this.#limitTranscript([...this.#state.transcript, entry]),
      permissionModal: null
    };
    this.#notify();
  }

  resetConversation(): void {
    const controller = this.#state.activeAbortController;
    if (controller && !controller.signal.aborted) {
      controller.abort(new Error("Conversation reset"));
    }
    this.#cancelAllPermissions();
    this.#finalizedRuns.clear();
    this.#streamingEntryId = null;
    this.#streamingRunId = null;
    this.#abortAllAuxiliaries("Conversation reset");
    this.#state = {
      ...this.#state,
      transcript: [],
      runStatus: "idle",
      runId: null,
      sessionId: null,
      sessionTitle: null,
      contextSummary: null,
      compactedMessages: 0,
      tasks: [],
      workers: [],
      workerSessions: [],
      activeTarget: { kind: "planner" },
      queuedPrompts: [],
      activeToolCalls: [],
      pendingSteer: null,
      btwObserver: null,
      sharedBoard: null,
      recruitmentTree: [],
      retiredTasks: [],
      busy: false,
      runStartedAt: null,
      activeAbortController: null,
      permissionModal: null,
      budget: null
    };
    this.#notify();
  }

  setSession(sessionId: string | null, title?: string | null): void {
    this.#state = {
      ...this.#state,
      sessionId,
      sessionTitle:
        title !== undefined ? title : sessionId === null ? null : this.#state.sessionTitle
    };
    this.#notify();
  }

  setContextCompaction(
    summary: string | null,
    compactedMessages: number
  ): void {
    this.#state = {
      ...this.#state,
      contextSummary: summary,
      compactedMessages: Math.max(0, Math.floor(compactedMessages))
    };
    this.#notify();
  }

  loadSession(session: LoadTuiSessionInput): void {
    const controller = this.#state.activeAbortController;
    if (controller && !controller.signal.aborted) {
      controller.abort(new Error("Switched session"));
    }
    this.#cancelAllPermissions();
    this.#finalizedRuns.clear();
    this.#streamingEntryId = null;
    this.#streamingRunId = null;
    this.#abortAllAuxiliaries("Switched session");
    const transcript: TranscriptEntry[] = this.#limitTranscript(
      session.messages.map((message) => ({
        id: message.id,
        kind: message.kind,
        text: message.content,
        createdAt: message.createdAt,
        ...(message.taskId ? { taskId: message.taskId } : {})
      }))
    );
    this.#state = {
      ...this.#state,
      transcript,
      runStatus: session.latestRun?.status ?? "idle",
      runId: session.latestRun?.id ?? null,
      sessionId: session.id,
      sessionTitle: session.title,
      contextSummary: session.summary ?? null,
      compactedMessages: session.compactedUpToSeq ?? 0,
      tasks: [],
      workers: [],
      workerSessions: [],
      activeTarget: { kind: "planner" },
      queuedPrompts: [],
      activeToolCalls: [],
      pendingSteer: null,
      btwObserver: null,
      sharedBoard: null,
      recruitmentTree: [],
      retiredTasks: [],
      busy: false,
      runStartedAt: null,
      activeAbortController: null,
      permissionModal: null,
      budget: null,
      ...(session.cwd ? { cwd: session.cwd } : {})
    };
    this.#notify();
  }

  addSystemMessage(text: string): void {
    if (text.length === 0) return;
    const entry = this.#makeEntry("system", text);
    this.#state = {
      ...this.#state,
      transcript: this.#limitTranscript([...this.#state.transcript, entry])
    };
    this.#notify();
  }

  enqueuePrompt(
    text: string,
    mode: "queue" | "steer" = "queue"
  ): QueuedPrompt {
    const item: QueuedPrompt = {
      id: `queue-${++this.#queueSequence}`,
      text: text.trim(),
      mode,
      createdAt: this.#timestamp()
    };
    const nextQueue =
      mode === "steer"
        ? [item, ...this.#state.queuedPrompts]
        : [...this.#state.queuedPrompts, item];
    this.#state = {
      ...this.#state,
      queuedPrompts: nextQueue
    };
    this.#notify();
    return item;
  }

  requestSteer(text: string): {
    mode: "immediate" | "after_tool_call";
    item: QueuedPrompt;
  } {
    const item = this.enqueuePrompt(text, "steer");
    const hasActiveTool =
      this.#state.activeToolCalls.length > 0 ||
      this.#state.permissionModal !== null;
    if (this.#state.busy && hasActiveTool) {
      const toolLabel = this.#state.activeToolCalls[0]?.title
        ? ` (${this.#state.activeToolCalls[0].title})`
        : "";
      const entry = this.#makeEntry(
        "system",
        `⚡ Steer armed — will interrupt after active tool call${toolLabel} finishes: ${item.text}`
      );
      this.#state = {
        ...this.#state,
        pendingSteer: item,
        transcript: this.#limitTranscript([...this.#state.transcript, entry])
      };
      this.#notify();
      return { mode: "after_tool_call", item };
    }

    const entry = this.#makeEntry(
      "system",
      `⚡ Steering active turn — interrupting for: ${item.text}`
    );
    this.#state = {
      ...this.#state,
      pendingSteer: null,
      transcript: this.#limitTranscript([...this.#state.transcript, entry])
    };
    this.#notify();
    if (this.#state.busy) {
      this.cancelActiveRun("Steered by user");
    }
    return { mode: "immediate", item };
  }

  dequeueNextPrompt(): QueuedPrompt | null {
    if (this.#state.queuedPrompts.length === 0) return null;
    const [next, ...rest] = this.#state.queuedPrompts;
    this.#state = {
      ...this.#state,
      queuedPrompts: rest
    };
    this.#notify();
    return next ?? null;
  }

  clearQueuedPrompts(): number {
    const count = this.#state.queuedPrompts.length;
    if (count === 0 && this.#state.pendingSteer === null) return 0;
    this.#state = {
      ...this.#state,
      queuedPrompts: [],
      pendingSteer: null
    };
    this.#notify();
    return count;
  }

  setActiveTarget(target: ActiveChatTarget): void {
    if (
      target.kind === "worker" &&
      !this.#state.workerSessions.some((w) => w.taskId === target.taskId)
    ) {
      return;
    }
    this.#state = {
      ...this.#state,
      activeTarget: target
    };
    this.#notify();
  }

  beginWorkerMessage(taskId: string, text: string): AbortController {
    const previous = this.#workerAbortControllers.get(taskId);
    if (previous && !previous.signal.aborted) {
      previous.abort(new Error("Superseded by a newer worker message"));
    }
    const controller = new AbortController();
    this.#workerAbortControllers.set(taskId, controller);
    this.#workerStreamingEntryIds.delete(taskId);
    const entry = this.#makeEntry("user", text);
    const now = this.#now();
    const updatedAt = now.toISOString();
    const startedAt = now.getTime();
    this.#state = {
      ...this.#state,
      workerSessions: this.#state.workerSessions.map((session) =>
        session.taskId === taskId
          ? {
              ...session,
              busy: true,
              startedAt,
              updatedAt,
              messages: this.#limitTranscript([...session.messages, entry])
            }
          : session
      )
    };
    this.#notify();
    return controller;
  }

  appendWorkerStreamChunk(taskId: string, chunk: string): void {
    if (chunk.length === 0) return;
    const existingStreamId = this.#workerStreamingEntryIds.get(taskId);
    const updatedAt = this.#timestamp();
    this.#state = {
      ...this.#state,
      workerSessions: this.#state.workerSessions.map((session) => {
        if (session.taskId !== taskId) return session;
        if (
          existingStreamId &&
          session.messages.some((m) => m.id === existingStreamId)
        ) {
          return {
            ...session,
            updatedAt,
            messages: session.messages.map((m) =>
              m.id === existingStreamId
                ? { ...m, text: `${m.text}${chunk}`, streaming: true }
                : m
            )
          };
        }
        const created: TranscriptEntry = {
          ...this.#makeEntry("worker", chunk),
          taskId,
          streaming: true
        };
        this.#workerStreamingEntryIds.set(taskId, created.id);
        return {
          ...session,
          updatedAt,
          messages: this.#limitTranscript([...session.messages, created])
        };
      })
    };
    this.#notify();
  }

  completeWorkerMessage(
    taskId: string,
    reply: string,
    status: "completed" | "failed" = "completed",
    controller?: AbortController
  ): void {
    const activeController = this.#workerAbortControllers.get(taskId);
    if (controller && activeController && activeController !== controller) {
      return;
    }
    const streamId = this.#workerStreamingEntryIds.get(taskId);
    this.#workerStreamingEntryIds.delete(taskId);
    this.#workerAbortControllers.delete(taskId);
    const cleaned = reply.trim();
    const now = this.#now();
    const updatedAt = now.toISOString();
    const nowMs = now.getTime();
    this.#state = {
      ...this.#state,
      workerSessions: this.#state.workerSessions.map((session) => {
        if (session.taskId !== taskId) return session;
        const durationMs =
          session.startedAt !== null
            ? Math.max(0, nowMs - session.startedAt)
            : session.lastDurationMs;
        let messages = session.messages;
        if (streamId && messages.some((m) => m.id === streamId)) {
          messages = messages.map((m) => {
            if (m.id !== streamId) return m;
            const { streaming: _s, ...rest } = m;
            return {
              ...rest,
              text: cleaned || m.text,
              ...(durationMs !== null ? { durationMs } : {})
            };
          });
        } else if (cleaned.length > 0) {
          messages = this.#limitTranscript([
            ...messages,
            {
              ...this.#makeEntry(status === "failed" ? "error" : "worker", cleaned),
              taskId,
              ...(durationMs !== null ? { durationMs } : {})
            }
          ]);
        }
        return {
          ...session,
          busy: false,
          startedAt: null,
          lastDurationMs: durationMs,
          updatedAt,
          messages
        };
      })
    };
    this.#notify();
  }

  startBtwObserver(question: string): { id: string; controller: AbortController } {
    if (this.#btwAbortController && !this.#btwAbortController.signal.aborted) {
      this.#btwAbortController.abort(new Error("Superseded by newer /btw observer"));
    }
    const controller = new AbortController();
    this.#btwAbortController = controller;
    const id = `btw-${++this.#btwSequence}`;
    const now = this.#now();
    const title =
      question.trim().length > 0
        ? `BTW: ${question.trim().slice(0, 48)}`
        : "BTW: Session status";
    const observerSession: WorkerSession = {
      taskId: id,
      title,
      role: "researcher",
      status: "running",
      kind: "observer",
      busy: true,
      startedAt: now.getTime(),
      lastDurationMs: null,
      updatedAt: now.toISOString(),
      messages: [
        this.#makeEntry("user", question.trim() || "Observe current session status")
      ]
    };
    this.#state = {
      ...this.#state,
      btwObserver: {
        id,
        question: question.trim() || "Observe current session status",
        status: "running",
        answer: "",
        startedAt: now.getTime()
      },
      workerSessions: [...this.#state.workerSessions, observerSession]
    };
    this.#notify();
    return { id, controller };
  }

  appendBtwOutput(id: string, chunk: string): void {
    if (chunk.length === 0) return;
    const current = this.#state.btwObserver;
    if (!current || current.id !== id) return;
    this.#state = {
      ...this.#state,
      btwObserver: {
        ...current,
        answer: `${current.answer}${chunk}`
      }
    };
    this.#notify();
  }

  finishBtwObserver(
    id: string,
    answer: string,
    status: "completed" | "failed" = "completed"
  ): void {
    const cleaned = answer.trim();
    const now = this.#now();
    const updatedAt = now.toISOString();
    const nowMs = now.getTime();
    const current = this.#state.btwObserver;
    const nextObserver =
      current && current.id === id
        ? {
            ...current,
            status,
            answer: cleaned || current.answer
          }
        : current;
    const nextSessions = this.#state.workerSessions.map((session) => {
      if (session.taskId !== id) return session;
      const finalText = cleaned || current?.answer || "No observation available.";
      const durationMs =
        session.startedAt !== null
          ? Math.max(0, nowMs - session.startedAt)
          : session.lastDurationMs;
      return {
        ...session,
        status: status === "failed" ? ("failed" as const) : ("completed" as const),
        busy: false,
        startedAt: null,
        lastDurationMs: durationMs,
        updatedAt,
        messages: this.#limitTranscript([
          ...session.messages,
          {
            ...this.#makeEntry(status === "failed" ? "error" : "worker", finalText),
            taskId: id,
            ...(durationMs !== null ? { durationMs } : {})
          }
        ])
      };
    });
    this.#state = {
      ...this.#state,
      btwObserver: nextObserver,
      workerSessions: nextSessions
    };
    this.#notify();
  }

  dismissBtwObserver(): void {
    if (this.#state.btwObserver === null) return;
    this.#state = {
      ...this.#state,
      btwObserver: null
    };
    this.#notify();
  }

  attachSharedBoard(board: SharedBoard | null): void {
    this.#activeSharedBoard = board;
    if (board) {
      this.#state = {
        ...this.#state,
        sharedBoard: board.getSnapshot()
      };
      this.#notify();
    }
  }

  withdrawBoardClaim(claimId: string, reason = "Withdrawn by user"): boolean {
    const cleanedId = claimId.trim();
    if (!cleanedId) return false;
    if (this.#activeSharedBoard) {
      try {
        this.#activeSharedBoard.withdrawClaim({
          id: cleanedId,
          callerTaskId: "user",
          reason
        });
        this.#state = {
          ...this.#state,
          sharedBoard: this.#activeSharedBoard.getSnapshot()
        };
        this.#notify();
        return true;
      } catch {
        return false;
      }
    }
    const snap = this.#state.sharedBoard;
    if (!snap || !snap.activeClaims.some((c) => c.id === cleanedId)) {
      return false;
    }
    this.#state = {
      ...this.#state,
      sharedBoard: {
        ...snap,
        activeClaims: snap.activeClaims.filter((c) => c.id !== cleanedId),
        withdrawnClaimCount: snap.withdrawnClaimCount + 1
      }
    };
    this.#notify();
    return true;
  }

  requestPermission(
    request: AcpPermissionRequest
  ): Promise<PermissionDecision> {
    if (request.signal?.aborted) {
      return Promise.resolve("cancelled");
    }

    return new Promise<PermissionDecision>((resolve) => {
      const pending: PendingPermission = { request, resolve };
      if (request.signal) {
        pending.onAbort = () => {
          if (this.#pendingPermission === pending) {
            this.#finishPermission("cancelled");
            return;
          }
          const index = this.#permissionQueue.indexOf(pending);
          if (index >= 0) {
            this.#permissionQueue.splice(index, 1);
            this.#detachPermissionAbort(pending);
            pending.resolve("cancelled");
          }
        };
        request.signal.addEventListener("abort", pending.onAbort, {
          once: true
        });
      }

      if (this.#pendingPermission !== undefined) {
        this.#permissionQueue.push(pending);
        return;
      }

      this.#activatePermission(pending);
    });
  }

  movePermissionSelection(delta: number): void {
    const modal = this.#state.permissionModal;
    if (!modal || modal.options.length === 0) return;
    const next =
      (modal.selectedIndex + delta + modal.options.length) %
      modal.options.length;
    this.#state = {
      ...this.#state,
      permissionModal: { ...modal, selectedIndex: next }
    };
    this.#notify();
  }

  selectPermissionOption(index = this.#state.permissionModal?.selectedIndex ?? 0): void {
    const modal = this.#state.permissionModal;
    const option = modal?.options[index];
    if (!option) {
      this.#finishPermission("cancelled");
      return;
    }
    const response: RequestPermissionResponse = {
      outcome: {
        outcome: "selected",
        optionId: option.optionId
      }
    };
    this.#finishPermission(response);
  }

  cancelPermission(): void {
    this.#finishPermission("cancelled");
  }

  #applyOrchestratorEvent(event: OrchestratorEvent): void {
    switch (event.type) {
      case "run.started": {
        this.#streamingEntryId = null;
        this.#streamingRunId = event.runId;
        this.#state = {
          ...this.#state,
          runId: event.runId,
          runStatus: "planning",
          busy: true,
          runStartedAt: this.#state.runStartedAt ?? this.#now().getTime(),
          budget: null
        };
        this.#notify();
        return;
      }
      case "run.status": {
        this.#state = { ...this.#state, runStatus: event.status };
        this.#notify();
        return;
      }
      case "planner.output": {
        if (event.text.length === 0) return;
        const activeId =
          this.#streamingRunId === event.runId ? this.#streamingEntryId : null;
        let transcript: TranscriptEntry[];
        if (
          activeId !== null &&
          this.#state.transcript.some((entry) => entry.id === activeId)
        ) {
          transcript = this.#state.transcript.map((entry) =>
            entry.id === activeId
              ? { ...entry, text: `${entry.text}${event.text}`, streaming: true }
              : entry
          );
        } else {
          const created: TranscriptEntry = {
            ...this.#makeEntry("planner", event.text),
            streaming: true
          };
          this.#streamingEntryId = created.id;
          this.#streamingRunId = event.runId;
          transcript = this.#limitTranscript([...this.#state.transcript, created]);
        }
        this.#state = { ...this.#state, transcript };
        this.#notify();
        return;
      }
      case "plan.created": {
        const tasks = event.tasks.map(taskFromSpec);
        const now = this.#now().toISOString();
        const workers = event.tasks.map((task) => workerFromTask(task, now));
        const workerSessions = mergeTaskGroupWorkerSessions(
          this.#state.workerSessions,
          event.tasks,
          now,
          (text) => this.#makeEntry("system", text)
        );
        this.#state = {
          ...this.#state,
          tasks,
          workers,
          workerSessions,
          runStatus: "executing"
        };
        this.#notify();
        return;
      }
      case "task.status": {
        const updatedAt = this.#now();
        this.#state = {
          ...this.#state,
          tasks: updateTaskStatus(this.#state.tasks, event.taskId, event.status),
          workers: updateWorkerStatus(
            this.#state.workers,
            event.taskId,
            event.status,
            updatedAt
          ),
          workerSessions: updateWorkerSessionStatus(
            this.#state.workerSessions,
            event.taskId,
            event.status,
            updatedAt.toISOString()
          )
        };
        this.#notify();
        return;
      }
      case "task.started": {
        const exists = this.#state.tasks.some(
          (task) => task.id === event.taskId
        );
        const tasks = exists
          ? updateTaskStatus(this.#state.tasks, event.taskId, "running")
          : [
              ...this.#state.tasks,
              {
                id: event.taskId,
                title: event.taskId,
                role: event.role,
                workspace: "shared" as const,
                status: "running" as const,
                dependsOn: []
              }
            ];
        const updatedAt = this.#now();
        const workers = updateWorkerStatus(
          ensureWorker(
            this.#state.workers,
            event.taskId,
            event.role,
            "running",
            updatedAt
          ),
          event.taskId,
          "running",
          updatedAt
        );
        const workerSessions = updateWorkerSessionStatus(
          ensureWorkerSession(
            this.#state.workerSessions,
            event.taskId,
            event.role,
            "running",
            updatedAt.toISOString()
          ),
          event.taskId,
          "running",
          updatedAt.toISOString()
        ).map((session) =>
          session.taskId === event.taskId
            ? { ...session, startedAt: updatedAt.getTime() }
            : session
        );
        this.#state = { ...this.#state, tasks, workers, workerSessions };
        this.#notify();
        return;
      }
      case "task.output": {
        const updatedAt = this.#now();
        const cleaned = sanitizeWorkerProgress(event.text);
        const withWorker = ensureWorker(
          this.#state.workers,
          event.taskId,
          "worker",
          "running",
          updatedAt
        );
        const workers = withWorker.map((worker) =>
          worker.taskId === event.taskId
            ? {
                ...worker,
                status: worker.status === "queued" ? "running" : worker.status,
                stalled: false,
                recentOutput: cleaned
                  ? appendOutput(
                      worker.recentOutput,
                      cleaned,
                      this.#maxOutputChars
                    )
                  : worker.recentOutput,
                updatedAt: updatedAt.toISOString()
              }
            : worker
        );
        const ensuredSessions = ensureWorkerSession(
          this.#state.workerSessions,
          event.taskId,
          "worker",
          "running",
          updatedAt.toISOString()
        );
        const workerSessions = ensuredSessions.map((session) => {
          if (session.taskId !== event.taskId) return session;
          if (!cleaned) {
            return {
              ...session,
              status: session.status === "queued" ? ("running" as const) : session.status,
              updatedAt: updatedAt.toISOString()
            };
          }
          const last = session.messages.at(-1);
          const nextMessages =
            last && last.kind === "worker" && last.taskId === event.taskId
              ? [
                  ...session.messages.slice(0, -1),
                  {
                    ...last,
                    text: appendOutput(last.text, cleaned, this.#maxOutputChars)
                  }
                ]
              : this.#limitTranscript([
                  ...session.messages,
                  { ...this.#makeEntry("worker", cleaned), taskId: event.taskId }
                ]);
          return {
            ...session,
            status: session.status === "queued" ? ("running" as const) : session.status,
            stalled: false,
            updatedAt: updatedAt.toISOString(),
            messages: nextMessages
          };
        });
        this.#state = { ...this.#state, workers, workerSessions };
        this.#notify();
        return;
      }
      case "worker.message": {
        const updatedAt = this.#now().toISOString();
        const recipientIds =
          event.toTaskId === "*"
            ? this.#state.workerSessions
                .map((session) => session.taskId)
                .filter((taskId) => taskId !== event.fromTaskId)
            : [event.toTaskId];
        const affected = new Set([event.fromTaskId, ...recipientIds]);
        let sessions = ensureWorkerSession(
          this.#state.workerSessions,
          event.fromTaskId,
          "worker",
          "running",
          updatedAt
        );
        for (const taskId of recipientIds) {
          sessions = ensureWorkerSession(
            sessions,
            taskId,
            "worker",
            "running",
            updatedAt
          );
        }
        const workerSessions = sessions.map((session) => {
          if (!affected.has(session.taskId)) return session;
          const entry = this.#makeEntry(
            "system",
            `[peer ${event.fromTaskId} → ${event.toTaskId}] ${event.body}`
          );
          return {
            ...session,
            updatedAt,
            messages: this.#limitTranscript([
              ...session.messages,
              { ...entry, taskId: session.taskId }
            ])
          };
        });
        this.#state = { ...this.#state, workerSessions };
        this.#notify();
        return;
      }
      case "task.stalled": {
        const updatedAt = this.#now().toISOString();
        const workers = this.#state.workers.map((worker) =>
          worker.taskId === event.taskId
            ? {
                ...worker,
                stalled: true,
                stallReason: event.reason,
                updatedAt
              }
            : worker
        );
        const workerSessions = this.#state.workerSessions.map((session) =>
          session.taskId === event.taskId
            ? {
                ...session,
                stalled: true,
                stallReason: event.reason,
                updatedAt,
                messages: this.#limitTranscript([
                  ...session.messages,
                  {
                    ...this.#makeEntry(
                      "system",
                      `⚠ Stalled: ${event.reason}`
                    ),
                    taskId: event.taskId
                  }
                ])
              }
            : session
        );
        this.#state = { ...this.#state, workers, workerSessions };
        this.#notify();
        return;
      }
      case "task.finished": {
        const status = taskStatusFromResult(event.result);
        const updatedAt = this.#now();
        const tasks = updateTaskStatus(
          this.#state.tasks,
          event.taskId,
          status
        );
        const workers = ensureWorker(
          updateWorkerStatus(
            this.#state.workers,
            event.taskId,
            status,
            updatedAt
          ),
          event.taskId,
          "worker",
          status,
          updatedAt
        ).map((worker) =>
          worker.taskId === event.taskId
            ? {
                ...worker,
                recentOutput: event.result.summary
                  ? appendOutput(
                      worker.recentOutput,
                      event.result.summary,
                      this.#maxOutputChars
                    )
                  : worker.recentOutput,
                updatedAt: updatedAt.toISOString()
              }
            : worker
        );
        const workerSessions = updateWorkerSessionStatus(
          ensureWorkerSession(
            this.#state.workerSessions,
            event.taskId,
            "worker",
            status,
            updatedAt.toISOString()
          ),
          event.taskId,
          status,
          updatedAt.toISOString()
        ).map((session) => {
          if (session.taskId !== event.taskId) {
            return session;
          }
          const durationMs =
            session.startedAt !== null
              ? Math.max(0, updatedAt.getTime() - session.startedAt)
              : session.lastDurationMs;
          const summaryText = event.result.summary.trim();
          return {
            ...session,
            stalled: false,
            startedAt: null,
            lastDurationMs: durationMs,
            messages: summaryText
              ? this.#limitTranscript([
                  ...session.messages,
                  {
                    ...this.#makeEntry(
                      status === "failed" ? "error" : "system",
                      `[${status}] ${summaryText}`
                    ),
                    taskId: event.taskId,
                    ...(durationMs !== null ? { durationMs } : {})
                  }
                ])
              : session.messages
          };
        });
        this.#state = { ...this.#state, tasks, workers, workerSessions };
        this.#notify();
        return;
      }
      case "tool.started": {
        const existing = this.#state.activeToolCalls.some(
          (call) => call.id === event.toolCallId
        );
        const nextEntry: ActiveToolCall = {
          id: event.toolCallId,
          ...(event.title ? { title: event.title } : {}),
          ...(event.taskId ? { taskId: event.taskId } : {})
        };
        const activeToolCalls = existing
          ? this.#state.activeToolCalls.map((call) =>
              call.id === event.toolCallId ? nextEntry : call
            )
          : [...this.#state.activeToolCalls, nextEntry];
        this.#state = { ...this.#state, activeToolCalls };
        this.#notify();
        return;
      }
      case "tool.finished": {
        const activeToolCalls = this.#state.activeToolCalls.filter(
          (call) => call.id !== event.toolCallId
        );
        const shouldFirePendingSteer =
          this.#state.pendingSteer !== null &&
          activeToolCalls.length === 0 &&
          this.#state.permissionModal === null &&
          this.#state.busy;
        this.#state = {
          ...this.#state,
          activeToolCalls,
          ...(shouldFirePendingSteer ? { pendingSteer: null } : {})
        };
        this.#notify();
        if (shouldFirePendingSteer) {
          this.cancelActiveRun("Steered by user after tool call");
        }
        return;
      }
      case "review.started": {
        const now = this.#now();
        const nowIso = now.toISOString();
        const reviewId = `review-${event.taskId}`;
        const targetTask = this.#state.tasks.find((t) => t.id === event.taskId);
        const title = targetTask
          ? `Review ${event.taskId}: ${targetTask.title}`
          : `Review ${event.taskId}`;
        const existing = this.#state.workerSessions.some(
          (session) => session.taskId === reviewId
        );
        const workerSessions = existing
          ? this.#state.workerSessions.map((session) =>
              session.taskId === reviewId
                ? {
                    ...session,
                    title,
                    status: "running" as const,
                    startedAt: now.getTime(),
                    updatedAt: nowIso
                  }
                : session
            )
          : [
              ...this.#state.workerSessions,
              {
                taskId: reviewId,
                title,
                role: "reviewer" as const,
                status: "running" as const,
                kind: "reviewer" as const,
                busy: false,
                startedAt: now.getTime(),
                lastDurationMs: null,
                updatedAt: nowIso,
                messages: [
                  {
                    ...this.#makeEntry(
                      "system",
                      `Reviewing task ${event.taskId}${targetTask ? ` (${targetTask.title})` : ""}…`
                    ),
                    taskId: reviewId
                  }
                ]
              }
            ];
        this.#state = { ...this.#state, workerSessions };
        this.#notify();
        return;
      }
      case "review.finished": {
        const now = this.#now();
        const nowIso = now.toISOString();
        const reviewId = `review-${event.taskId}`;
        const verdictStatus: TaskStatus = event.approved ? "completed" : "failed";
        const verdictText = [
          `[${event.approved ? "approved" : "changes requested"}] ${event.summary.trim()}`,
          ...(event.issues && event.issues.length > 0
            ? ["", "Issues:", ...event.issues.map((issue, idx) => `${idx + 1}. ${issue}`)]
            : [])
        ].join("\n");
        const hasReviewerSession = this.#state.workerSessions.some(
          (session) => session.taskId === reviewId
        );
        let workerSessions = hasReviewerSession
          ? this.#state.workerSessions.map((session) => {
              if (session.taskId !== reviewId) return session;
              const durationMs =
                session.startedAt !== null
                  ? Math.max(0, now.getTime() - session.startedAt)
                  : session.lastDurationMs;
              return {
                ...session,
                status: verdictStatus,
                startedAt: null,
                lastDurationMs: durationMs,
                updatedAt: nowIso,
                messages: this.#limitTranscript([
                  ...session.messages,
                  {
                    ...this.#makeEntry(
                      event.approved ? "worker" : "error",
                      verdictText
                    ),
                    taskId: reviewId,
                    ...(durationMs !== null ? { durationMs } : {})
                  }
                ])
              };
            })
          : [
              ...this.#state.workerSessions,
              {
                taskId: reviewId,
                title: `Review ${event.taskId}`,
                role: "reviewer" as const,
                status: verdictStatus,
                kind: "reviewer" as const,
                busy: false,
                startedAt: null,
                lastDurationMs: null,
                updatedAt: nowIso,
                messages: [
                  {
                    ...this.#makeEntry(
                      event.approved ? "worker" : "error",
                      verdictText
                    ),
                    taskId: reviewId
                  }
                ]
              }
            ];

        // Also record the reviewer verdict inside the reviewed worker's session
        // so direct Worker Chat always sees why a retry occurred.
        workerSessions = workerSessions.map((session) =>
          session.taskId === event.taskId
            ? {
                ...session,
                updatedAt: nowIso,
                messages: this.#limitTranscript([
                  ...session.messages,
                  {
                    ...this.#makeEntry(
                      event.approved ? "system" : "error",
                      `Reviewer (${event.approved ? "approved" : "rejected — retrying"}): ${event.summary.trim()}`
                    ),
                    taskId: event.taskId
                  }
                ])
              }
            : session
        );
        this.#state = { ...this.#state, workerSessions };
        this.#notify();
        return;
      }
      case "board.updated": {
        this.#state = {
          ...this.#state,
          sharedBoard: event.snapshot
        };
        this.#notify();
        return;
      }
      case "team.recruited": {
        const edge: RecruitmentEdge = {
          parentTaskId: event.parentTaskId,
          taskId: event.taskId,
          role: event.role,
          title: event.title,
          depth: event.depth,
          createdAt: this.#timestamp()
        };
        const existsTask = this.#state.tasks.some((t) => t.id === event.taskId);
        const tasks = existsTask
          ? this.#state.tasks
          : [
              ...this.#state.tasks,
              {
                id: event.taskId,
                title: event.title,
                role: event.role,
                workspace: "isolated" as WorkspaceMode,
                status: "queued" as TaskStatus,
                dependsOn: []
              }
            ];
        const existsWorker = this.#state.workers.some(
          (w) => w.taskId === event.taskId
        );
        const workers = existsWorker
          ? this.#state.workers
          : [
              ...this.#state.workers,
              {
                taskId: event.taskId,
                title: event.title,
                role: event.role,
                status: "queued" as TaskStatus,
                recentOutput: "",
                updatedAt: this.#timestamp()
              }
            ];
        const existsSession = this.#state.workerSessions.some(
          (ws) => ws.taskId === event.taskId
        );
        const workerSessions = existsSession
          ? this.#state.workerSessions
          : [
              ...this.#state.workerSessions,
              {
                taskId: event.taskId,
                title: `${event.title} (← ${event.parentTaskId})`,
                role: event.role,
                status: "queued" as TaskStatus,
                kind: "worker" as const,
                messages: [],
                busy: false,
                startedAt: null,
                lastDurationMs: null,
                updatedAt: this.#timestamp()
              }
            ];
        this.#state = {
          ...this.#state,
          tasks,
          workers,
          workerSessions,
          recruitmentTree: [...this.#state.recruitmentTree, edge]
        };
        this.#notify();
        return;
      }
      case "team.retired": {
        const retiredTasks = this.#state.retiredTasks.includes(event.taskId)
          ? this.#state.retiredTasks
          : [...this.#state.retiredTasks, event.taskId];
        this.#state = {
          ...this.#state,
          retiredTasks
        };
        this.#notify();
        return;
      }
      case "run.budget": {
        const previous = this.#state.budget;
        this.#state = {
          ...this.#state,
          budget: {
            spentUSD: event.spentUSD,
            ...(event.limitUSD === undefined ? {} : { limitUSD: event.limitUSD }),
            inputTokens: event.inputTokens,
            outputTokens: event.outputTokens,
            warning: event.warning ?? previous?.warning ?? false,
            exceeded: event.exceeded ?? previous?.exceeded ?? false
          }
        };
        this.#notify();
        return;
      }
      case "run.finished": {
        this.#finishRun(event.summary, event.status, "planner", event.runId);
        return;
      }
      case "run.error": {
        const entry = this.#makeEntry("error", event.message);
        this.#state = {
          ...this.#state,
          transcript: this.#limitTranscript([...this.#state.transcript, entry])
        };
        this.#notify();
        return;
      }
    }
  }

  #finishRun(
    summary: string,
    status: RunStatus,
    kind: "planner" | "error" = "planner",
    explicitRunId?: string
  ): void {
    const runId = explicitRunId ?? this.#state.runId;
    const alreadyFinalized = runId !== null && this.#finalizedRuns.has(runId);
    if (alreadyFinalized) {
      this.#streamingEntryId = null;
      this.#streamingRunId = null;
      this.#state = {
        ...this.#state,
        runStatus: status,
        busy: false,
        runStartedAt: null,
        activeAbortController: null,
        permissionModal: null
      };
      this.#notify();
      return;
    }
    if (runId !== null) this.#finalizedRuns.add(runId);

    this.#cancelAllPermissions();
    const cleaned =
      kind === "planner" ? unwrapFinalAnswerText(summary) : summary.trim();
    const streamingId = this.#streamingEntryId;
    this.#streamingEntryId = null;
    this.#streamingRunId = null;
    let transcript = this.#state.transcript;
    if (
      streamingId !== null &&
      transcript.some((entry) => entry.id === streamingId)
    ) {
      if (kind === "planner") {
        transcript = transcript.map((entry) => {
          if (entry.id !== streamingId) return entry;
          const { streaming: _streaming, ...rest } = entry;
          return { ...rest, text: cleaned || entry.text };
        });
      } else {
        transcript = transcript.map((entry) => {
          if (entry.id !== streamingId) return entry;
          const { streaming: _streaming, ...rest } = entry;
          return rest;
        });
        if (cleaned) {
          transcript = this.#limitTranscript([
            ...transcript,
            this.#makeEntry(kind, cleaned)
          ]);
        }
      }
    } else if (cleaned) {
      transcript = this.#limitTranscript([
        ...transcript,
        this.#makeEntry(kind, cleaned)
      ]);
    }
    const tasks =
      status === "cancelled"
        ? this.#state.tasks.map((task) =>
            task.status === "queued" ||
            task.status === "assigned" ||
            task.status === "running" ||
            task.status === "waiting_input" ||
            task.status === "reviewing"
              ? { ...task, status: "cancelled" as const }
              : task
          )
        : this.#state.tasks;
    const workers =
      status === "cancelled"
        ? this.#state.workers.map((worker) =>
            worker.status === "queued" ||
            worker.status === "assigned" ||
            worker.status === "running" ||
            worker.status === "waiting_input" ||
            worker.status === "reviewing"
              ? { ...worker, status: "cancelled" as const }
              : worker
          )
        : this.#state.workers;
    this.#state = {
      ...this.#state,
      transcript,
      tasks,
      workers,
      activeToolCalls: [],
      pendingSteer: null,
      runStatus: status,
      busy: false,
      runStartedAt: null,
      activeAbortController: null,
      permissionModal: null
    };
    this.#notify();
  }

  #activatePermission(pending: PendingPermission): void {
    const modal: PermissionModalState = {
      id: `permission-${++this.#permissionSequence}`,
      request: pending.request,
      options: pending.request.options,
      selectedIndex: 0
    };
    this.#pendingPermission = pending;
    this.#state = { ...this.#state, permissionModal: modal };
    this.#notify();
  }

  #detachPermissionAbort(pending: PendingPermission): void {
    if (pending.request.signal && pending.onAbort) {
      pending.request.signal.removeEventListener("abort", pending.onAbort);
    }
  }

  #cancelAllPermissions(): void {
    const queued = this.#permissionQueue.splice(0);
    const active = this.#pendingPermission;
    this.#pendingPermission = undefined;
    if (this.#state.permissionModal !== null) {
      this.#state = { ...this.#state, permissionModal: null };
      this.#notify();
    }
    if (active) {
      this.#detachPermissionAbort(active);
      active.resolve("cancelled");
    }
    for (const pending of queued) {
      this.#detachPermissionAbort(pending);
      pending.resolve("cancelled");
    }
  }

  #finishPermission(decision: PermissionDecision): void {
    const pending = this.#pendingPermission;
    if (!pending) return;
    this.#pendingPermission = undefined;
    this.#detachPermissionAbort(pending);

    const next = this.#permissionQueue.shift();
    let shouldTriggerSteer = false;
    if (next) {
      this.#activatePermission(next);
    } else {
      shouldTriggerSteer =
        this.#state.pendingSteer !== null &&
        this.#state.activeToolCalls.length === 0 &&
        this.#state.busy;
      this.#state = {
        ...this.#state,
        permissionModal: null,
        ...(shouldTriggerSteer ? { pendingSteer: null } : {})
      };
      this.#notify();
    }
    pending.resolve(decision);
    if (shouldTriggerSteer) {
      this.cancelActiveRun("Steered by user after permission");
    }
  }

  #abortAllAuxiliaries(reason: string): void {
    for (const controller of this.#workerAbortControllers.values()) {
      if (!controller.signal.aborted) controller.abort(new Error(reason));
    }
    this.#workerAbortControllers.clear();
    this.#workerStreamingEntryIds.clear();
    if (this.#btwAbortController && !this.#btwAbortController.signal.aborted) {
      this.#btwAbortController.abort(new Error(reason));
    }
    this.#btwAbortController = null;
  }

  #makeEntry(kind: TranscriptKind, text: string): TranscriptEntry {
    return {
      id: `entry-${++this.#entrySequence}`,
      kind,
      text,
      createdAt: this.#timestamp()
    };
  }

  #limitTranscript(entries: TranscriptEntry[]): TranscriptEntry[] {
    if (entries.length <= this.#maxTranscriptEntries) return entries;
    return entries.slice(entries.length - this.#maxTranscriptEntries);
  }

  #timestamp(): string {
    return this.#now().toISOString();
  }

  #notify(): void {
    for (const listener of [...this.#listeners]) listener();
  }
}

export function createTuiStore(
  options: CreateTuiStoreOptions = {}
): InkTuiStore {
  return new InkTuiStore(options);
}

function formatProtocolVersion(version: string): string {
  const normalized = version.trim().toLowerCase();
  if (normalized === "v1" || normalized === "1" || normalized === "acp-v1") {
    return "ACP v1";
  }
  if (normalized === "v2" || normalized === "2" || normalized === "acp-v2") {
    return "ACP v2";
  }
  return version;
}

function taskFromSpec(task: TaskSpec): TuiTask {
  return {
    id: task.id,
    title: task.title,
    role: task.role,
    workspace: task.workspace,
    status: "queued",
    dependsOn: [...task.dependsOn]
  };
}

function workerFromTask(task: TaskSpec, updatedAt: string): TuiWorker {
  return {
    taskId: task.id,
    title: task.title,
    role: task.role,
    status: "queued",
    recentOutput: "",
    updatedAt
  };
}

function updateTaskStatus(
  tasks: TuiTask[],
  taskId: string,
  status: TaskStatus
): TuiTask[] {
  return tasks.map((task) =>
    task.id === taskId ? { ...task, status } : task
  );
}

function updateWorkerStatus(
  workers: TuiWorker[],
  taskId: string,
  status: TaskStatus,
  now: Date
): TuiWorker[] {
  return workers.map((worker) =>
    worker.taskId === taskId
      ? { ...worker, status, updatedAt: now.toISOString() }
      : worker
  );
}

function ensureWorker(
  workers: TuiWorker[],
  taskId: string,
  role: AgentRole,
  status: TaskStatus,
  now: Date
): TuiWorker[] {
  if (workers.some((worker) => worker.taskId === taskId)) {
    return workers;
  }
  return [
    ...workers,
    {
      taskId,
      title: taskId,
      role,
      status,
      recentOutput: "",
      updatedAt: now.toISOString()
    }
  ];
}

function taskStatusFromResult(result: TaskResult): TaskStatus {
  switch (result.status) {
    case "done":
      return "completed";
    case "blocked":
      return "blocked";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
  }
}

function sanitizeWorkerProgress(chunk: string): string {
  // Strip fenced JSON protocol blocks so internal structured worker responses
  // never appear as raw JSON in the progress strip.
  const withoutJsonFence = chunk.replace(/```json[\s\S]*?(?:```|$)/gi, "");
  const trimmed = withoutJsonFence.trim();
  if (trimmed.length === 0) return "";
  if (
    trimmed.startsWith("{") &&
    (trimmed.includes('"taskId"') ||
      trimmed.includes('"changedFiles"') ||
      trimmed.includes('"tasks"'))
  ) {
    return "";
  }
  return withoutJsonFence;
}

function appendOutput(
  current: string,
  chunk: string,
  maxChars: number
): string {
  return tail(`${current}${chunk}`, maxChars);
}

function tail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `…${text.slice(text.length - maxChars + 1)}`;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  if (typeof error === "string" && error.length > 0) return error;
  return "Unknown error";
}

function mergeTaskGroupWorkerSessions(
  existing: readonly WorkerSession[],
  tasks: readonly TaskSpec[],
  nowIso: string,
  makeSystemEntry: (text: string) => TranscriptEntry
): WorkerSession[] {
  const byId = new Map(existing.map((session) => [session.taskId, session]));
  const result = [...existing];
  for (const task of tasks) {
    const prev = byId.get(task.id);
    if (prev) {
      const idx = result.findIndex((item) => item.taskId === task.id);
      if (idx >= 0) {
        result[idx] = {
          ...prev,
          title: task.title,
          role: task.role,
          status: "queued",
          updatedAt: nowIso
        };
      }
      continue;
    }
    const created: WorkerSession = {
      taskId: task.id,
      title: task.title,
      role: task.role,
      status: "queued",
      kind: "worker",
      busy: false,
      startedAt: null,
      lastDurationMs: null,
      updatedAt: nowIso,
      messages: [
        {
          ...makeSystemEntry(
            `Assigned task ${task.id} (${task.role}/${task.workspace}): ${task.title}\n${task.instruction}`
          ),
          taskId: task.id
        }
      ]
    };
    result.push(created);
  }
  return result;
}

function ensureWorkerSession(
  sessions: readonly WorkerSession[],
  taskId: string,
  role: AgentRole,
  status: TaskStatus,
  nowIso: string
): WorkerSession[] {
  if (sessions.some((session) => session.taskId === taskId)) {
    return [...sessions];
  }
  return [
    ...sessions,
    {
      taskId,
      title: taskId,
      role,
      status,
      kind: "worker",
      busy: false,
      startedAt: null,
      lastDurationMs: null,
      updatedAt: nowIso,
      messages: []
    }
  ];
}

function updateWorkerSessionStatus(
  sessions: readonly WorkerSession[],
  taskId: string,
  status: TaskStatus,
  nowIso: string
): WorkerSession[] {
  return sessions.map((session) =>
    session.taskId === taskId
      ? { ...session, status, updatedAt: nowIso }
      : session
  );
}
