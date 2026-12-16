import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { EventSink, OrchestratorEvent, RunStatus } from "../protocol/events.js";
import type { WorkspaceMode } from "../protocol/team.js";
import { estimateTokens } from "../session/compaction.js";

export interface TraceRunMeta {
  readonly runId: string;
  readonly cwd: string;
  readonly prompt: string;
  readonly promptTokensEstimated: number;
  readonly plannerHarness: string;
  readonly plannerModel?: string;
  readonly workerHarness: string;
  readonly workerModel?: string;
  readonly reviewerHarness: string | null;
  readonly workspaceMode: WorkspaceMode;
  readonly permissionPolicy: string;
  readonly ephemeral: boolean;
  readonly timeoutSeconds: number;
  readonly maxConcurrency: number;
  readonly maxRetries: number;
}

export interface HeadlessMetrics {
  readonly planTaskCount: number;
  readonly tasksStarted: number;
  readonly tasksCompleted: number;
  readonly tasksFailed: number;
  readonly tasksCancelled: number;
  readonly tasksStalled: number;
  readonly reviewsTotal: number;
  readonly reviewsApproved: number;
  readonly reviewsRejected: number;
  readonly toolCallsStarted: number;
  readonly toolCallsCompleted: number;
  readonly toolCallsFailed: number;
  readonly plannerOutputChars: number;
  readonly workerOutputChars: number;
  readonly estimatedPromptTokens: number;
  readonly estimatedOutputTokens: number;
  readonly eventCount: number;
}

export interface HeadlessRunSummary {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly status: RunStatus | "timeout";
  readonly exitCode: number;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly cwd: string;
  readonly plannerHarness: string;
  readonly workerHarness: string;
  readonly reviewerHarness: string | null;
  readonly workspaceMode: WorkspaceMode;
  readonly permissionPolicy: string;
  readonly ephemeral: boolean;
  readonly summary: string;
  readonly error?: string;
  readonly tracePath?: string;
  readonly diffOutPath?: string;
  readonly changedFiles: readonly string[];
  readonly gitDiffBytes: number;
  readonly gitDiff?: string;
  readonly metrics: HeadlessMetrics;
}

export type JsonlTraceRecord =
  | {
      readonly seq: number;
      readonly ts: string;
      readonly elapsedMs: number;
      readonly kind: "meta";
      readonly meta: TraceRunMeta;
    }
  | {
      readonly seq: number;
      readonly ts: string;
      readonly elapsedMs: number;
      readonly kind: "event";
      readonly event: OrchestratorEvent;
    }
  | {
      readonly seq: number;
      readonly ts: string;
      readonly elapsedMs: number;
      readonly kind: "stderr";
      readonly harnessId: string;
      readonly text: string;
    }
  | {
      readonly seq: number;
      readonly ts: string;
      readonly elapsedMs: number;
      readonly kind: "result";
      readonly result: HeadlessRunSummary;
    };

export interface JsonlTraceRecorderOptions {
  readonly tracePath?: string;
  readonly now?: () => Date;
  readonly onVerboseLine?: (line: string) => void;
}

export interface TraceFinalizeInput {
  readonly status: RunStatus | "timeout";
  readonly exitCode: number;
  readonly summary: string;
  readonly error?: string;
  readonly gitChangedFiles?: readonly string[];
  readonly gitDiff?: string;
  readonly includeDiffInSummary?: boolean;
  readonly diffOutPath?: string;
}

/**
 * Records full ATeam orchestration trajectories as incremental JSONL lines
 * (one JSON object per line) while aggregating benchmark metrics.
 */
export class JsonlTraceRecorder implements EventSink {
  readonly #tracePath: string | undefined;
  readonly #now: () => Date;
  readonly #onVerboseLine: ((line: string) => void) | undefined;
  readonly #startedAt: Date;
  readonly #startedMs: number;
  #seq = 0;
  #meta: TraceRunMeta | undefined;
  #fileInitialized = false;

  #planTaskCount = 0;
  #tasksStarted = 0;
  #tasksCompleted = 0;
  #tasksFailed = 0;
  #tasksCancelled = 0;
  #tasksStalled = 0;
  #reviewsTotal = 0;
  #reviewsApproved = 0;
  #reviewsRejected = 0;
  #toolCallsStarted = 0;
  #toolCallsCompleted = 0;
  #toolCallsFailed = 0;
  readonly #startedToolCallIds = new Set<string>();
  readonly #finishedToolCallIds = new Set<string>();
  #plannerOutputChars = 0;
  #workerOutputChars = 0;
  #eventCount = 0;
  readonly #changedFiles = new Set<string>();
  #outputBufferForTokens = "";

  constructor(options: JsonlTraceRecorderOptions = {}) {
    this.#tracePath = options.tracePath;
    this.#now = options.now ?? (() => new Date());
    this.#onVerboseLine = options.onVerboseLine;
    this.#startedAt = this.#now();
    this.#startedMs = this.#startedAt.getTime();

    if (this.#tracePath) {
      mkdirSync(dirname(this.#tracePath), { recursive: true });
      writeFileSync(this.#tracePath, "", "utf8");
      this.#fileInitialized = true;
    }
  }

  get tracePath(): string | undefined {
    return this.#tracePath;
  }

  writeMeta(meta: TraceRunMeta): void {
    this.#meta = meta;
    this.#appendRecord({
      seq: ++this.#seq,
      ts: this.#now().toISOString(),
      elapsedMs: this.#elapsedMs(),
      kind: "meta",
      meta
    });
    this.#verbose(
      `run ${meta.runId.slice(0, 8)} started (${meta.plannerHarness} -> ${meta.workerHarness}, workspace=${meta.workspaceMode}, perm=${meta.permissionPolicy})`
    );
  }

  emit(event: OrchestratorEvent): void {
    this.#eventCount += 1;
    switch (event.type) {
      case "plan.created":
        this.#planTaskCount = event.tasks.length;
        this.#verbose(
          `plan created: ${event.tasks.length} task${event.tasks.length === 1 ? "" : "s"}`
        );
        break;
      case "planner.output":
        this.#plannerOutputChars += event.text.length;
        this.#outputBufferForTokens += event.text;
        break;
      case "task.started":
        this.#tasksStarted += 1;
        this.#verbose(`task ${event.taskId} (${event.role}) started`);
        break;
      case "task.output":
        this.#workerOutputChars += event.text.length;
        this.#outputBufferForTokens += event.text;
        break;
      case "task.stalled":
        this.#tasksStalled += 1;
        this.#verbose(`task ${event.taskId} stalled: ${event.reason}`);
        break;
      case "task.finished":
        if (event.result.status === "done") this.#tasksCompleted += 1;
        else if (event.result.status === "cancelled") this.#tasksCancelled += 1;
        else this.#tasksFailed += 1;
        for (const file of event.result.changedFiles) {
          if (file.trim().length > 0) this.#changedFiles.add(file.trim());
        }
        this.#verbose(
          `task ${event.taskId} ${event.result.status}: ${event.result.summary.slice(0, 100)}`
        );
        break;
      case "tool.started": {
        const key = `${event.taskId ?? "planner"}:${event.toolCallId}`;
        if (!this.#startedToolCallIds.has(key)) {
          this.#startedToolCallIds.add(key);
          this.#toolCallsStarted += 1;
        }
        break;
      }
      case "tool.finished": {
        const key = `${event.taskId ?? "planner"}:${event.toolCallId}`;
        if (!this.#finishedToolCallIds.has(key)) {
          this.#finishedToolCallIds.add(key);
          if (event.status === "completed") this.#toolCallsCompleted += 1;
          else this.#toolCallsFailed += 1;
        }
        break;
      }
      case "review.finished":
        this.#reviewsTotal += 1;
        if (event.approved) this.#reviewsApproved += 1;
        else this.#reviewsRejected += 1;
        this.#verbose(
          `review ${event.taskId}: ${event.approved ? "approved" : "changes requested"}`
        );
        break;
      case "run.error":
        this.#verbose(`run error: ${event.message}`);
        break;
      default:
        break;
    }

    this.#appendRecord({
      seq: ++this.#seq,
      ts: this.#now().toISOString(),
      elapsedMs: this.#elapsedMs(),
      kind: "event",
      event
    });
  }

  recordStderr(harnessId: string, chunk: string): void {
    if (!chunk) return;
    this.#appendRecord({
      seq: ++this.#seq,
      ts: this.#now().toISOString(),
      elapsedMs: this.#elapsedMs(),
      kind: "stderr",
      harnessId,
      text: chunk
    });
  }

  finalize(input: TraceFinalizeInput): HeadlessRunSummary {
    const finishedAt = this.#now();
    const durationMs = Math.max(0, finishedAt.getTime() - this.#startedMs);
    for (const file of input.gitChangedFiles ?? []) {
      if (file.trim().length > 0) this.#changedFiles.add(file.trim());
    }
    const meta = this.#meta;
    const gitDiff = input.gitDiff ?? "";
    const summary: HeadlessRunSummary = {
      schemaVersion: 1,
      runId: meta?.runId ?? "unknown",
      status: input.status,
      exitCode: input.exitCode,
      startedAt: this.#startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs,
      cwd: meta?.cwd ?? process.cwd(),
      plannerHarness: meta?.plannerHarness ?? "unknown",
      workerHarness: meta?.workerHarness ?? "unknown",
      reviewerHarness: meta?.reviewerHarness ?? null,
      workspaceMode: meta?.workspaceMode ?? "shared",
      permissionPolicy: meta?.permissionPolicy ?? "allow",
      ephemeral: meta?.ephemeral ?? true,
      summary: input.summary,
      ...(input.error ? { error: input.error } : {}),
      ...(this.#tracePath ? { tracePath: this.#tracePath } : {}),
      ...(input.diffOutPath ? { diffOutPath: input.diffOutPath } : {}),
      changedFiles: [...this.#changedFiles].sort(),
      gitDiffBytes: Buffer.byteLength(gitDiff, "utf8"),
      ...(input.includeDiffInSummary ? { gitDiff } : {}),
      metrics: {
        planTaskCount: this.#planTaskCount,
        tasksStarted: this.#tasksStarted,
        tasksCompleted: this.#tasksCompleted,
        tasksFailed: this.#tasksFailed,
        tasksCancelled: this.#tasksCancelled,
        tasksStalled: this.#tasksStalled,
        reviewsTotal: this.#reviewsTotal,
        reviewsApproved: this.#reviewsApproved,
        reviewsRejected: this.#reviewsRejected,
        toolCallsStarted: this.#toolCallsStarted,
        toolCallsCompleted: this.#toolCallsCompleted,
        toolCallsFailed: this.#toolCallsFailed,
        plannerOutputChars: this.#plannerOutputChars,
        workerOutputChars: this.#workerOutputChars,
        estimatedPromptTokens: meta?.promptTokensEstimated ?? 0,
        estimatedOutputTokens: estimateTokens(this.#outputBufferForTokens),
        eventCount: this.#eventCount
      }
    };

    this.#appendRecord({
      seq: ++this.#seq,
      ts: finishedAt.toISOString(),
      elapsedMs: durationMs,
      kind: "result",
      result: summary
    });
    this.#verbose(
      `run finished status=${summary.status} exitCode=${summary.exitCode} duration=${(durationMs / 1000).toFixed(1)}s changedFiles=${summary.changedFiles.length}`
    );
    return summary;
  }

  #elapsedMs(): number {
    return Math.max(0, this.#now().getTime() - this.#startedMs);
  }

  #verbose(message: string): void {
    if (!this.#onVerboseLine) return;
    const sec = (this.#elapsedMs() / 1000).toFixed(1);
    this.#onVerboseLine(`[ateam +${sec}s] ${message}\n`);
  }

  #appendRecord(record: JsonlTraceRecord): void {
    if (!this.#tracePath) return;
    if (!this.#fileInitialized) {
      mkdirSync(dirname(this.#tracePath), { recursive: true });
      this.#fileInitialized = true;
    }
    appendFileSync(this.#tracePath, `${JSON.stringify(record)}\n`, "utf8");
  }
}
