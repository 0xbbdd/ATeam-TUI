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
  updatedAt: string;
}

export interface PermissionModalState {
  id: string;
  request: AcpPermissionRequest;
  options: PermissionOption[];
  selectedIndex: number;
}

export interface TuiState {
  transcript: TranscriptEntry[];
  runStatus: RunStatus;
  runId: string | null;
  sessionId: string | null;
  sessionTitle: string | null;
  tasks: TuiTask[];
  workers: TuiWorker[];
  busy: boolean;
  activeAbortController: AbortController | null;
  permissionModal: PermissionModalState | null;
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
  loadSession(session: LoadTuiSessionInput): void;
  addSystemMessage(text: string): void;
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
      tasks: [],
      workers: [],
      busy: false,
      activeAbortController: null,
      permissionModal: null,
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
    this.#state = {
      ...this.#state,
      transcript: this.#limitTranscript([...this.#state.transcript, entry]),
      runStatus: "planning",
      runId,
      tasks: [],
      workers: [],
      busy: true,
      activeAbortController: controller,
      permissionModal: null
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
    this.#state = {
      ...this.#state,
      transcript: [],
      runStatus: "idle",
      runId: null,
      sessionId: null,
      sessionTitle: null,
      tasks: [],
      workers: [],
      busy: false,
      activeAbortController: null,
      permissionModal: null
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

  loadSession(session: LoadTuiSessionInput): void {
    const controller = this.#state.activeAbortController;
    if (controller && !controller.signal.aborted) {
      controller.abort(new Error("Switched session"));
    }
    this.#cancelAllPermissions();
    this.#finalizedRuns.clear();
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
      tasks: [],
      workers: [],
      busy: false,
      activeAbortController: null,
      permissionModal: null,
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
        this.#state = {
          ...this.#state,
          runId: event.runId,
          runStatus: "planning",
          busy: true
        };
        this.#notify();
        return;
      }
      case "run.status": {
        this.#state = { ...this.#state, runStatus: event.status };
        this.#notify();
        return;
      }
      case "plan.created": {
        const tasks = event.tasks.map(taskFromSpec);
        const now = this.#now().toISOString();
        const workers = event.tasks.map((task) => workerFromTask(task, now));
        const entry = this.#makeEntry(
          "system",
          `Planner created ${tasks.length} task${tasks.length === 1 ? "" : "s"}.`
        );
        this.#state = {
          ...this.#state,
          tasks,
          workers,
          runStatus: "executing",
          transcript: this.#limitTranscript([
            ...this.#state.transcript,
            entry
          ])
        };
        this.#notify();
        return;
      }
      case "task.status": {
        this.#state = {
          ...this.#state,
          tasks: updateTaskStatus(this.#state.tasks, event.taskId, event.status),
          workers: updateWorkerStatus(
            this.#state.workers,
            event.taskId,
            event.status,
            this.#now()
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
        const workers = ensureWorker(
          this.#state.workers,
          event.taskId,
          event.role,
          "running",
          this.#now()
        );
        this.#state = { ...this.#state, tasks, workers };
        this.#notify();
        return;
      }
      case "task.output": {
        const updatedAt = this.#now();
        const workers = this.#state.workers.map((worker) =>
          worker.taskId === event.taskId
            ? {
                ...worker,
                status: worker.status === "queued" ? "running" : worker.status,
                recentOutput: appendOutput(
                  worker.recentOutput,
                  event.text,
                  this.#maxOutputChars
                ),
                updatedAt: updatedAt.toISOString()
              }
            : worker
        );
        const ensured =
          workers.length === this.#state.workers.length
            ? ensureWorker(
                workers,
                event.taskId,
                "worker",
                "running",
                updatedAt
              )
            : workers;
        const transcriptId = `worker-output:${event.runId}:${event.taskId}`;
        const existing = this.#state.transcript.find(
          (entry) => entry.id === transcriptId
        );
        const text = existing
          ? appendOutput(existing.text, event.text, this.#maxOutputChars)
          : event.text;
        const transcript = upsertEntry(
          this.#state.transcript,
          {
            id: transcriptId,
            kind: "worker",
            taskId: event.taskId,
            text,
            createdAt: this.#timestamp()
          },
          this.#maxTranscriptEntries
        );
        this.#state = { ...this.#state, workers: ensured, transcript };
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
                recentOutput: appendOutput(
                  worker.recentOutput,
                  event.result.summary,
                  this.#maxOutputChars
                ),
                updatedAt: updatedAt.toISOString()
              }
            : worker
        );
        const transcriptId = `worker-output:${event.runId}:${event.taskId}`;
        const existing = this.#state.transcript.find(
          (entry) => entry.id === transcriptId
        );
        const finishedText = formatWorkerResult(event.result);
        const text = existing
          ? `${existing.text}${existing.text.length > 0 ? "\n\n" : ""}${finishedText}`
          : finishedText;
        const transcript = upsertEntry(
          this.#state.transcript,
          {
            id: transcriptId,
            kind: "worker",
            taskId: event.taskId,
            text: tail(text, this.#maxOutputChars),
            createdAt: this.#timestamp()
          },
          this.#maxTranscriptEntries
        );
        this.#state = { ...this.#state, tasks, workers, transcript };
        this.#notify();
        return;
      }
      case "review.finished": {
        const verdict = event.approved ? "approved" : "requested changes";
        this.addSystemMessage(
          `Reviewer ${verdict} ${event.taskId}: ${event.summary}`
        );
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
      this.#state = {
        ...this.#state,
        runStatus: status,
        busy: false,
        activeAbortController: null,
        permissionModal: null
      };
      this.#notify();
      return;
    }
    if (runId !== null) this.#finalizedRuns.add(runId);

    this.#cancelAllPermissions();
    const trimmed = summary.trim();
    const transcript = trimmed
      ? this.#limitTranscript([
          ...this.#state.transcript,
          this.#makeEntry(kind, trimmed)
        ])
      : this.#state.transcript;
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
      runStatus: status,
      busy: false,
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
    if (next) {
      this.#activatePermission(next);
    } else {
      this.#state = { ...this.#state, permissionModal: null };
      this.#notify();
    }
    pending.resolve(decision);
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

function formatWorkerResult(result: TaskResult): string {
  const status = taskStatusFromResult(result);
  const summary = result.summary.trim();
  const tests =
    result.tests.length > 0
      ? `\nTests: ${result.tests
          .map((test) => `${test.command} (${test.status})`)
          .join(", ")}`
      : "";
  const blockers =
    result.blockers.length > 0
      ? `\nBlockers: ${result.blockers.join("; ")}`
      : "";
  return `[${status}] ${summary}${tests}${blockers}`.trim();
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

function upsertEntry(
  entries: TranscriptEntry[],
  next: TranscriptEntry,
  maxEntries: number
): TranscriptEntry[] {
  const index = entries.findIndex((entry) => entry.id === next.id);
  const updated =
    index === -1
      ? [...entries, next]
      : entries.map((entry, entryIndex) =>
          entryIndex === index ? next : entry
        );
  return updated.length > maxEntries
    ? updated.slice(updated.length - maxEntries)
    : updated;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  if (typeof error === "string" && error.length > 0) return error;
  return "Unknown error";
}
