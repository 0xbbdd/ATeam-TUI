import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { RunStore } from "../orchestrator/contracts.js";
import type { WorkerMessage, WorkerMessageKind } from "../orchestrator/message-bus.js";
import {
  reviewResultSchema,
  taskResultSchema,
  taskSpecSchema,
  teamPlanSchema,
  type ReviewResult,
  type TaskResult,
  type TaskSpec,
  type TeamPlan
} from "../protocol/team.js";

export interface SqliteRunStoreOptions {
  databasePath?: string;
  path?: string;
  dbPath?: string;
  busyTimeoutMs?: number;
}

export interface StoredRun {
  id: string;
  sessionId: string | null;
  goal: string;
  cwd: string;
  status: string;
  summary: string | null;
  plan: TeamPlan | null;
  createdAt: string;
  updatedAt: string;
  deliveredAt?: string | null;
}

export type LedgerEntryKind = "constraint" | "correction" | "open_question";
export type LedgerEntryStatus = "active" | "superseded" | "closed";

export interface StoredLedgerEntry {
  id: string;
  sessionId: string;
  kind: LedgerEntryKind;
  status: LedgerEntryStatus;
  content: string;
  source: string | null;
  expiresAt: string | null;
  supersededBy: string | null;
  closedReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SaveLedgerEntryInput {
  id?: string;
  sessionId: string;
  kind: LedgerEntryKind;
  content: string;
  source?: string | null;
  expiresAt?: string | null;
  supersedesId?: string | null;
}

export interface CrashRecoveryReport {
  readonly interruptedRuns: StoredRun[];
  readonly undeliveredCompletedRuns: StoredRun[];
}

export interface StoredSession {
  id: string;
  title: string;
  cwd: string;
  summary: string | null;
  compactedUpToSeq: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export type SessionMessageKind = "user" | "planner" | "worker" | "system" | "error";

export interface StoredSessionMessage {
  id: string;
  sessionId: string;
  runId: string | null;
  seq: number;
  kind: SessionMessageKind;
  taskId: string | null;
  content: string;
  createdAt: string;
}

export interface AppendSessionMessageInput {
  id?: string;
  sessionId: string;
  runId?: string | null;
  kind: SessionMessageKind;
  taskId?: string | null;
  content: string;
  createdAt?: string;
}

export type MemoryScope = "global" | "project" | "session" | "role";
export type MemoryKind = "fact" | "preference" | "decision" | "lesson";

export interface StoredMemory {
  id: string;
  scope: MemoryScope;
  scopeKey: string;
  kind: MemoryKind;
  memoryKey: string | null;
  content: string;
  tags: string[];
  confidence: number;
  sourceRunId: string | null;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
}

export interface SaveMemoryInput {
  id?: string;
  scope: MemoryScope;
  scopeKey?: string;
  kind: MemoryKind;
  memoryKey?: string | null;
  content: string;
  tags?: readonly string[];
  confidence?: number;
  sourceRunId?: string | null;
}

export interface ListMemoriesFilter {
  scope?: MemoryScope;
  scopeKey?: string;
  kind?: MemoryKind;
  limit?: number;
}

export interface SearchMemoriesOptions {
  scopes?: ReadonlyArray<{ scope: MemoryScope; scopeKey: string }>;
  kind?: MemoryKind;
  limit?: number;
}

export interface StoredTask {
  runId: string;
  taskId: string;
  role: string;
  status: string;
  spec: TaskSpec;
  createdAt: string;
  updatedAt: string;
}

export interface StoredResult {
  runId: string;
  taskId: string;
  result: TaskResult;
  createdAt: string;
  updatedAt: string;
}

export interface StoredReview {
  runId: string;
  taskId: string;
  review: ReviewResult;
  createdAt: string;
  updatedAt: string;
}

export interface StoredWorkerMessage {
  id: string;
  runId: string;
  fromTaskId: string;
  toTaskId: string;
  kind: WorkerMessageKind;
  body: string;
  createdAt: string;
}

export type RunRecord = StoredRun;
export type TaskRecord = StoredTask;
export type ResultRecord = StoredResult;
export type ReviewRecord = StoredReview;

export class RunStoreError extends Error {
  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "RunStoreError";
  }
}

type SqliteRow = Record<string, unknown>;

function nowIso(): string {
  return new Date().toISOString();
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") {
    return null;
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function resolveDatabasePath(input?: string | SqliteRunStoreOptions): string {
  let configured: string | undefined;

  if (typeof input === "string") {
    configured = input;
  } else if (input !== undefined) {
    configured = input.databasePath ?? input.path ?? input.dbPath;
  }

  const databasePath = configured ?? join(process.cwd(), ".ateam", "state.sqlite");
  if (databasePath === ":memory:" || databasePath.startsWith("file:")) {
    return databasePath;
  }
  const absolutePath = resolve(databasePath);
  mkdirSync(dirname(absolutePath), { recursive: true });
  return absolutePath;
}

function busyTimeout(input?: string | SqliteRunStoreOptions): number {
  if (input !== undefined && typeof input !== "string") {
    return input.busyTimeoutMs ?? 5_000;
  }
  return 5_000;
}

/**
 * SQLite-backed RunStore using Node's built-in DatabaseSync implementation.
 *
 * The full current plan/task/result/review payloads are stored as validated
 * JSON, while the columns commonly needed for UI/timeline queries are indexed
 * separately. Results and reviews are upserted so retries and re-reviews do not
 * create duplicate rows.
 */
export class SqliteRunStore implements RunStore {
  readonly databasePath: string;
  readonly #db: DatabaseSync;
  #closed = false;

  constructor(input: string | SqliteRunStoreOptions = {}) {
    this.databasePath = resolveDatabasePath(input);
    this.#db = new DatabaseSync(this.databasePath, {
      timeout: busyTimeout(input)
    });
    this.#initializeSchema();
  }

  get database(): DatabaseSync {
    this.#assertOpen();
    return this.#db;
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new RunStoreError("RunStore is already closed");
    }
  }

  #initializeSchema(): void {
    this.#db.exec("PRAGMA foreign_keys = ON");
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        cwd TEXT NOT NULL,
        summary TEXT,
        compacted_up_to_seq INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT
      ) STRICT;

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        goal TEXT NOT NULL,
        cwd TEXT NOT NULL,
        status TEXT NOT NULL,
        summary TEXT,
        plan_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS session_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        run_id TEXT,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        task_id TEXT,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      ) STRICT;

      CREATE VIRTUAL TABLE IF NOT EXISTS session_messages_fts USING fts5(
        message_id UNINDEXED,
        session_id UNINDEXED,
        content
      );

      CREATE TABLE IF NOT EXISTS session_ledger (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        content TEXT NOT NULL,
        source TEXT,
        expires_at TEXT,
        superseded_by TEXT,
        closed_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        memory_key TEXT,
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        confidence REAL NOT NULL,
        source_run_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_used_at TEXT
      ) STRICT;

      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        memory_id UNINDEXED,
        content,
        tags,
        memory_key
      );

      CREATE TABLE IF NOT EXISTS tasks (
        run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        role TEXT NOT NULL,
        status TEXT NOT NULL,
        spec_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (run_id, task_id),
        FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE IF NOT EXISTS results (
        run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (run_id, task_id),
        FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE IF NOT EXISTS reviews (
        run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        review_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (run_id, task_id),
        FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE IF NOT EXISTS worker_messages (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        from_task_id TEXT NOT NULL,
        to_task_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_sessions_updated
        ON sessions(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_session_messages_session_seq
        ON session_messages(session_id, seq ASC);
      CREATE INDEX IF NOT EXISTS idx_session_ledger_session_status
        ON session_ledger(session_id, status, updated_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_dedup
        ON memories(scope, scope_key, memory_key)
        WHERE memory_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_memories_scope
        ON memories(scope, scope_key, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tasks_run_status
        ON tasks(run_id, status);
      CREATE INDEX IF NOT EXISTS idx_results_run
        ON results(run_id);
      CREATE INDEX IF NOT EXISTS idx_reviews_run
        ON reviews(run_id);
      CREATE INDEX IF NOT EXISTS idx_worker_messages_run
        ON worker_messages(run_id, created_at ASC);
    `);

    const runColumns = this.#db
      .prepare("PRAGMA table_info(runs)")
      .all() as Array<{ name?: unknown }>;
    if (!runColumns.some((column) => column.name === "session_id")) {
      this.#db.exec(
        "ALTER TABLE runs ADD COLUMN session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL"
      );
    }
    if (!runColumns.some((column) => column.name === "delivered_at")) {
      this.#db.exec("ALTER TABLE runs ADD COLUMN delivered_at TEXT");
    }
    const sessionColumns = this.#db
      .prepare("PRAGMA table_info(sessions)")
      .all() as Array<{ name?: unknown }>;
    if (!sessionColumns.some((column) => column.name === "compacted_up_to_seq")) {
      this.#db.exec(
        "ALTER TABLE sessions ADD COLUMN compacted_up_to_seq INTEGER NOT NULL DEFAULT 0"
      );
    }
    this.#db.exec(
      "CREATE INDEX IF NOT EXISTS idx_runs_session ON runs(session_id, created_at ASC)"
    );
    // Backfill session_messages_fts for any existing messages not yet indexed.
    this.#db.exec(`
      INSERT INTO session_messages_fts (message_id, session_id, content)
      SELECT m.id, m.session_id, m.content
      FROM session_messages m
      WHERE NOT EXISTS (
        SELECT 1 FROM session_messages_fts f WHERE f.message_id = m.id
      );
    `);
    this.#db.exec("PRAGMA user_version = 4");
  }

  #transaction<T>(operation: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        // Preserve the original operation error.
      }
      throw error;
    }
  }

  async createRun(
    runId: string,
    goal: string,
    cwd: string,
    sessionId?: string
  ): Promise<void> {
    this.#assertOpen();
    const timestamp = nowIso();
    try {
      this.#db
        .prepare(
          `INSERT INTO runs (id, session_id, goal, cwd, status, summary, plan_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'idle', NULL, NULL, ?, ?)`
        )
        .run(runId, sessionId ?? null, goal, cwd, timestamp, timestamp);
    } catch (error) {
      throw new RunStoreError(`Failed to create run ${runId}`, { cause: error });
    }
  }

  async updateRun(runId: string, status: string, summary?: string): Promise<void> {
    this.#assertOpen();
    const timestamp = nowIso();
    const result = this.#db
      .prepare(
        `UPDATE runs
         SET status = ?, summary = COALESCE(?, summary), updated_at = ?
         WHERE id = ?`
      )
      .run(status, summary ?? null, timestamp, runId);
    if (result.changes === 0n || result.changes === 0) {
      throw new RunStoreError(`Run not found: ${runId}`);
    }
  }

  async savePlan(runId: string, plan: TeamPlan): Promise<void> {
    this.#assertOpen();
    let validated: TeamPlan;
    try {
      validated = teamPlanSchema.parse(plan);
    } catch (error) {
      throw new RunStoreError(`Invalid team plan for run ${runId}`, { cause: error });
    }

    const timestamp = nowIso();
    try {
      this.#transaction(() => {
        const updated = this.#db
          .prepare("UPDATE runs SET plan_json = ?, updated_at = ? WHERE id = ?")
          .run(JSON.stringify(validated), timestamp, runId);
        if (updated.changes === 0n || updated.changes === 0) {
          throw new RunStoreError(`Run not found: ${runId}`);
        }

        const insertTask = this.#db.prepare(
          `INSERT INTO tasks
             (run_id, task_id, role, status, spec_json, created_at, updated_at)
           VALUES (?, ?, ?, 'queued', ?, ?, ?)
           ON CONFLICT(run_id, task_id) DO UPDATE SET
             role = excluded.role,
             status = 'queued',
             spec_json = excluded.spec_json,
             updated_at = excluded.updated_at`
        );
        for (const task of validated.tasks) {
          insertTask.run(
            runId,
            task.id,
            task.role,
            JSON.stringify(task),
            timestamp,
            timestamp
          );
        }
      });
    } catch (error) {
      if (error instanceof RunStoreError) {
        throw error;
      }
      throw new RunStoreError(`Failed to save plan for run ${runId}`, { cause: error });
    }
  }

  async updateTask(runId: string, taskId: string, status: string): Promise<void> {
    this.#assertOpen();
    const result = this.#db
      .prepare(
        `UPDATE tasks SET status = ?, updated_at = ?
         WHERE run_id = ? AND task_id = ?`
      )
      .run(status, nowIso(), runId, taskId);
    if (result.changes === 0n || result.changes === 0) {
      throw new RunStoreError(`Task not found: ${runId}/${taskId}`);
    }
  }

  async saveTask(runId: string, task: TaskSpec): Promise<void> {
    this.#assertOpen();
    const timestamp = nowIso();
    try {
      this.#db
        .prepare(
          `INSERT INTO tasks
             (run_id, task_id, role, status, spec_json, created_at, updated_at)
           VALUES (?, ?, ?, 'queued', ?, ?, ?)
           ON CONFLICT(run_id, task_id) DO UPDATE SET
             role = excluded.role,
             spec_json = excluded.spec_json,
             updated_at = excluded.updated_at`
        )
        .run(runId, task.id, task.role, JSON.stringify(task), timestamp, timestamp);
    } catch (error) {
      throw new RunStoreError(`Failed to save task ${runId}/${task.id}`, {
        cause: error
      });
    }
  }

  async saveResult(runId: string, result: TaskResult): Promise<void> {
    this.#assertOpen();
    let validated: TaskResult;
    try {
      validated = taskResultSchema.parse(result);
    } catch (error) {
      throw new RunStoreError(`Invalid task result for run ${runId}`, { cause: error });
    }

    const timestamp = nowIso();
    const taskStatus =
      validated.status === "done"
        ? "completed"
        : validated.status === "blocked"
          ? "blocked"
          : validated.status === "cancelled"
            ? "cancelled"
            : "failed";

    try {
      this.#transaction(() => {
        const task = this.#db
          .prepare("SELECT 1 AS present FROM tasks WHERE run_id = ? AND task_id = ?")
          .get(runId, validated.taskId);
        if (task === undefined) {
          throw new RunStoreError(`Task not found: ${runId}/${validated.taskId}`);
        }

        this.#db
          .prepare(
            `INSERT INTO results
               (run_id, task_id, result_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(run_id, task_id) DO UPDATE SET
               result_json = excluded.result_json,
               updated_at = excluded.updated_at`
          )
          .run(runId, validated.taskId, JSON.stringify(validated), timestamp, timestamp);

        this.#db
          .prepare(
            `UPDATE tasks SET status = ?, updated_at = ?
             WHERE run_id = ? AND task_id = ?`
          )
          .run(taskStatus, timestamp, runId, validated.taskId);
      });
    } catch (error) {
      if (error instanceof RunStoreError) {
        throw error;
      }
      throw new RunStoreError(`Failed to save result for ${runId}/${validated.taskId}`, {
        cause: error
      });
    }
  }

  async saveReview(runId: string, review: ReviewResult): Promise<void> {
    this.#assertOpen();
    let validated: ReviewResult;
    try {
      validated = reviewResultSchema.parse(review);
    } catch (error) {
      throw new RunStoreError(`Invalid review for run ${runId}`, { cause: error });
    }

    const timestamp = nowIso();
    try {
      this.#transaction(() => {
        const task = this.#db
          .prepare("SELECT 1 AS present FROM tasks WHERE run_id = ? AND task_id = ?")
          .get(runId, validated.taskId);
        if (task === undefined) {
          throw new RunStoreError(`Task not found: ${runId}/${validated.taskId}`);
        }

        this.#db
          .prepare(
            `INSERT INTO reviews
               (run_id, task_id, review_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(run_id, task_id) DO UPDATE SET
               review_json = excluded.review_json,
               updated_at = excluded.updated_at`
          )
          .run(runId, validated.taskId, JSON.stringify(validated), timestamp, timestamp);

        if (validated.approved) {
          this.#db
            .prepare(
              `UPDATE tasks SET status = 'completed', updated_at = ?
               WHERE run_id = ? AND task_id = ?`
            )
            .run(timestamp, runId, validated.taskId);
        }
      });
    } catch (error) {
      if (error instanceof RunStoreError) {
        throw error;
      }
      throw new RunStoreError(`Failed to save review for ${runId}/${validated.taskId}`, {
        cause: error
      });
    }
  }

  getRun(runId: string): StoredRun | null {
    this.#assertOpen();
    const row = this.#db
      .prepare("SELECT * FROM runs WHERE id = ?")
      .get(runId) as SqliteRow | undefined;
    return row === undefined ? null : this.#mapRun(row);
  }

  listRuns(): StoredRun[] {
    this.#assertOpen();
    const rows = this.#db
      .prepare("SELECT * FROM runs ORDER BY created_at ASC")
      .all() as SqliteRow[];
    return rows.map((row) => this.#mapRun(row));
  }

  getTask(runId: string, taskId: string): StoredTask | null {
    this.#assertOpen();
    const row = this.#db
      .prepare("SELECT * FROM tasks WHERE run_id = ? AND task_id = ?")
      .get(runId, taskId) as SqliteRow | undefined;
    return row === undefined ? null : this.#mapTask(row);
  }

  listTasks(runId: string): StoredTask[] {
    this.#assertOpen();
    const rows = this.#db
      .prepare("SELECT * FROM tasks WHERE run_id = ? ORDER BY created_at ASC, task_id ASC")
      .all(runId) as SqliteRow[];
    return rows.map((row) => this.#mapTask(row));
  }

  getResult(runId: string, taskId: string): StoredResult | null {
    this.#assertOpen();
    const row = this.#db
      .prepare("SELECT * FROM results WHERE run_id = ? AND task_id = ?")
      .get(runId, taskId) as SqliteRow | undefined;
    return row === undefined ? null : this.#mapResult(row);
  }

  listResults(runId: string): StoredResult[] {
    this.#assertOpen();
    const rows = this.#db
      .prepare("SELECT * FROM results WHERE run_id = ? ORDER BY created_at ASC, task_id ASC")
      .all(runId) as SqliteRow[];
    return rows.map((row) => this.#mapResult(row));
  }

  getReview(runId: string, taskId: string): StoredReview | null {
    this.#assertOpen();
    const row = this.#db
      .prepare("SELECT * FROM reviews WHERE run_id = ? AND task_id = ?")
      .get(runId, taskId) as SqliteRow | undefined;
    return row === undefined ? null : this.#mapReview(row);
  }

  listReviews(runId: string): StoredReview[] {
    this.#assertOpen();
    const rows = this.#db
      .prepare("SELECT * FROM reviews WHERE run_id = ? ORDER BY created_at ASC, task_id ASC")
      .all(runId) as SqliteRow[];
    return rows.map((row) => this.#mapReview(row));
  }

  saveWorkerMessage(message: WorkerMessage): StoredWorkerMessage {
    this.#assertOpen();
    try {
      this.#db
        .prepare(
          `INSERT INTO worker_messages
             (id, run_id, from_task_id, to_task_id, kind, body, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO NOTHING`
        )
        .run(
          message.id,
          message.runId,
          message.fromTaskId,
          message.toTaskId,
          message.kind,
          message.body,
          message.createdAt
        );
    } catch (error) {
      throw new RunStoreError(`Failed to save worker message ${message.id}`, { cause: error });
    }
    return {
      id: message.id,
      runId: message.runId,
      fromTaskId: message.fromTaskId,
      toTaskId: message.toTaskId,
      kind: message.kind,
      body: message.body,
      createdAt: message.createdAt
    };
  }

  listWorkerMessages(runId: string): StoredWorkerMessage[] {
    this.#assertOpen();
    const rows = this.#db
      .prepare(
        "SELECT * FROM worker_messages WHERE run_id = ? ORDER BY created_at ASC, id ASC"
      )
      .all(runId) as SqliteRow[];
    return rows.map((row) => ({
      id: String(row.id),
      runId: String(row.run_id),
      fromTaskId: String(row.from_task_id),
      toTaskId: String(row.to_task_id),
      kind: String(row.kind) as WorkerMessageKind,
      body: String(row.body),
      createdAt: String(row.created_at)
    }));
  }

  deleteRun(runId: string): boolean {
    this.#assertOpen();
    return this.#transaction(() => {
      this.#db.prepare("DELETE FROM worker_messages WHERE run_id = ?").run(runId);
      const result = this.#db.prepare("DELETE FROM runs WHERE id = ?").run(runId);
      return result.changes !== 0n && result.changes !== 0;
    });
  }

  listRunsBySession(sessionId: string): StoredRun[] {
    this.#assertOpen();
    const rows = this.#db
      .prepare("SELECT * FROM runs WHERE session_id = ? ORDER BY created_at ASC")
      .all(sessionId) as SqliteRow[];
    return rows.map((row) => this.#mapRun(row));
  }

  createSession(input: {
    id?: string;
    title: string;
    cwd: string;
    summary?: string | null;
  }): StoredSession {
    this.#assertOpen();
    const id = input.id ?? `session-${randomUUID()}`;
    const timestamp = nowIso();
    try {
      this.#db
        .prepare(
          `INSERT INTO sessions (id, title, cwd, summary, created_at, updated_at, archived_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL)`
        )
        .run(
          id,
          input.title.trim() || "Untitled session",
          resolve(input.cwd),
          input.summary ?? null,
          timestamp,
          timestamp
        );
    } catch (error) {
      throw new RunStoreError(`Failed to create session ${id}`, { cause: error });
    }
    return this.getSession(id)!;
  }

  getSession(sessionId: string): StoredSession | null {
    this.#assertOpen();
    const row = this.#db
      .prepare("SELECT * FROM sessions WHERE id = ?")
      .get(sessionId) as SqliteRow | undefined;
    return row === undefined ? null : this.#mapSession(row);
  }

  listSessions(
    options: { cwd?: string; includeArchived?: boolean; limit?: number } = {}
  ): StoredSession[] {
    this.#assertOpen();
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (options.cwd !== undefined) {
      clauses.push("cwd = ?");
      params.push(resolve(options.cwd));
    }
    if (!options.includeArchived) {
      clauses.push("archived_at IS NULL");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit =
      options.limit !== undefined && options.limit > 0
        ? `LIMIT ${Math.floor(options.limit)}`
        : "";
    const rows = this.#db
      .prepare(
        `SELECT * FROM sessions ${where} ORDER BY updated_at DESC, created_at DESC ${limit}`
      )
      .all(...params) as SqliteRow[];
    return rows.map((row) => this.#mapSession(row));
  }

  updateSession(
    sessionId: string,
    patch: {
      title?: string;
      summary?: string | null;
      compactedUpToSeq?: number;
      archivedAt?: string | null;
    }
  ): StoredSession {
    this.#assertOpen();
    const existing = this.getSession(sessionId);
    if (!existing) {
      throw new RunStoreError(`Session not found: ${sessionId}`);
    }
    const timestamp = nowIso();
    const nextTitle =
      patch.title !== undefined
        ? patch.title.trim() || existing.title
        : existing.title;
    const nextSummary =
      patch.summary !== undefined ? patch.summary : existing.summary;
    const nextCompactedSeq =
      patch.compactedUpToSeq !== undefined
        ? Math.max(0, Math.floor(patch.compactedUpToSeq))
        : existing.compactedUpToSeq;
    const nextArchived =
      patch.archivedAt !== undefined ? patch.archivedAt : existing.archivedAt;
    this.#db
      .prepare(
        `UPDATE sessions
         SET title = ?, summary = ?, compacted_up_to_seq = ?, archived_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        nextTitle,
        nextSummary,
        nextCompactedSeq,
        nextArchived,
        timestamp,
        sessionId
      );
    return this.getSession(sessionId)!;
  }

  deleteSession(sessionId: string): boolean {
    this.#assertOpen();
    return this.#transaction(() => {
      const sessionMemories = this.#db
        .prepare("SELECT id FROM memories WHERE scope = 'session' AND scope_key = ?")
        .all(sessionId) as Array<{ id?: unknown }>;
      for (const row of sessionMemories) {
        if (typeof row.id === "string") {
          this.#db
            .prepare("DELETE FROM memories_fts WHERE memory_id = ?")
            .run(row.id);
        }
      }
      this.#db
        .prepare("DELETE FROM memories WHERE scope = 'session' AND scope_key = ?")
        .run(sessionId);
      this.#db
        .prepare("DELETE FROM session_messages_fts WHERE session_id = ?")
        .run(sessionId);
      const result = this.#db
        .prepare("DELETE FROM sessions WHERE id = ?")
        .run(sessionId);
      return result.changes !== 0n && result.changes !== 0;
    });
  }

  appendSessionMessage(input: AppendSessionMessageInput): StoredSessionMessage {
    this.#assertOpen();
    const id = input.id ?? `msg-${randomUUID()}`;
    const timestamp = input.createdAt ?? nowIso();
    return this.#transaction(() => {
      const session = this.#db
        .prepare("SELECT 1 AS present FROM sessions WHERE id = ?")
        .get(input.sessionId);
      if (session === undefined) {
        throw new RunStoreError(`Session not found: ${input.sessionId}`);
      }
      const nextRow = this.#db
        .prepare(
          "SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM session_messages WHERE session_id = ?"
        )
        .get(input.sessionId) as { next_seq?: unknown };
      const seq = Number(nextRow.next_seq ?? 1);
      this.#db
        .prepare(
          `INSERT INTO session_messages
             (id, session_id, run_id, seq, kind, task_id, content, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.sessionId,
          input.runId ?? null,
          seq,
          input.kind,
          input.taskId ?? null,
          input.content,
          timestamp
        );
      this.#db
        .prepare(
          `INSERT INTO session_messages_fts (message_id, session_id, content)
           VALUES (?, ?, ?)`
        )
        .run(id, input.sessionId, input.content);
      this.#db
        .prepare("UPDATE sessions SET updated_at = ? WHERE id = ?")
        .run(timestamp, input.sessionId);
      return {
        id,
        sessionId: input.sessionId,
        runId: input.runId ?? null,
        seq,
        kind: input.kind,
        taskId: input.taskId ?? null,
        content: input.content,
        createdAt: timestamp
      };
    });
  }

  listSessionMessages(
    sessionId: string,
    options: { limit?: number; afterSeq?: number } = {}
  ): StoredSessionMessage[] {
    this.#assertOpen();
    const afterSeq = options.afterSeq ?? 0;
    if (options.limit !== undefined && options.limit > 0) {
      const rows = this.#db
        .prepare(
          `SELECT * FROM (
             SELECT * FROM session_messages
             WHERE session_id = ? AND seq > ?
             ORDER BY seq DESC
             LIMIT ?
           ) ORDER BY seq ASC`
        )
        .all(sessionId, afterSeq, Math.floor(options.limit)) as SqliteRow[];
      return rows.map((row) => this.#mapSessionMessage(row));
    }
    const rows = this.#db
      .prepare(
        `SELECT * FROM session_messages
         WHERE session_id = ? AND seq > ?
         ORDER BY seq ASC`
      )
      .all(sessionId, afterSeq) as SqliteRow[];
    return rows.map((row) => this.#mapSessionMessage(row));
  }

  saveMemory(input: SaveMemoryInput): StoredMemory {
    this.#assertOpen();
    const content = input.content.trim();
    if (content.length === 0) {
      throw new RunStoreError("Memory content must not be empty");
    }
    const scopeKey = normalizeScopeKey(input.scope, input.scopeKey);
    const memoryKey =
      input.memoryKey !== undefined && input.memoryKey !== null
        ? input.memoryKey.trim() || null
        : null;
    const tags = normalizeTags(input.tags ?? []);
    const confidence = clampConfidence(input.confidence ?? 0.8);
    const timestamp = nowIso();

    const savedId = this.#transaction(() => {
      let targetId = input.id ?? `mem-${randomUUID()}`;
      if (memoryKey !== null) {
        const existing = this.#db
          .prepare(
            `SELECT id FROM memories
             WHERE scope = ? AND scope_key = ? AND memory_key = ?`
          )
          .get(input.scope, scopeKey, memoryKey) as { id?: unknown } | undefined;
        if (typeof existing?.id === "string") {
          targetId = existing.id;
        }
      }

      const existingById = this.#db
        .prepare("SELECT id FROM memories WHERE id = ?")
        .get(targetId) as { id?: unknown } | undefined;

      if (existingById !== undefined) {
        this.#db
          .prepare(
            `UPDATE memories
             SET scope = ?, scope_key = ?, kind = ?, memory_key = ?, content = ?,
                 tags_json = ?, confidence = ?, source_run_id = COALESCE(?, source_run_id),
                 updated_at = ?
             WHERE id = ?`
          )
          .run(
            input.scope,
            scopeKey,
            input.kind,
            memoryKey,
            content,
            JSON.stringify(tags),
            confidence,
            input.sourceRunId ?? null,
            timestamp,
            targetId
          );
        this.#db
          .prepare("DELETE FROM memories_fts WHERE memory_id = ?")
          .run(targetId);
      } else {
        this.#db
          .prepare(
            `INSERT INTO memories
               (id, scope, scope_key, kind, memory_key, content, tags_json, confidence, source_run_id, created_at, updated_at, last_used_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
          )
          .run(
            targetId,
            input.scope,
            scopeKey,
            input.kind,
            memoryKey,
            content,
            JSON.stringify(tags),
            confidence,
            input.sourceRunId ?? null,
            timestamp,
            timestamp
          );
      }

      this.#db
        .prepare(
          `INSERT INTO memories_fts (memory_id, content, tags, memory_key)
           VALUES (?, ?, ?, ?)`
        )
        .run(targetId, content, tags.join(" "), memoryKey ?? "");

      return targetId;
    });

    return this.getMemory(savedId)!;
  }

  getMemory(id: string): StoredMemory | null {
    this.#assertOpen();
    const row = this.#db
      .prepare("SELECT * FROM memories WHERE id = ?")
      .get(id) as SqliteRow | undefined;
    return row === undefined ? null : this.#mapMemory(row);
  }

  listMemories(filter: ListMemoriesFilter = {}): StoredMemory[] {
    this.#assertOpen();
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.scope !== undefined) {
      clauses.push("scope = ?");
      params.push(filter.scope);
    }
    if (filter.scopeKey !== undefined) {
      clauses.push("scope_key = ?");
      params.push(
        filter.scope === "project" ? resolve(filter.scopeKey) : filter.scopeKey
      );
    }
    if (filter.kind !== undefined) {
      clauses.push("kind = ?");
      params.push(filter.kind);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit =
      filter.limit !== undefined && filter.limit > 0
        ? `LIMIT ${Math.floor(filter.limit)}`
        : "";
    const rows = this.#db
      .prepare(
        `SELECT * FROM memories ${where} ORDER BY updated_at DESC, created_at DESC ${limit}`
      )
      .all(...params) as SqliteRow[];
    return rows.map((row) => this.#mapMemory(row));
  }

  searchMemories(
    query: string,
    options: SearchMemoriesOptions = {}
  ): StoredMemory[] {
    this.#assertOpen();
    const limit = Math.max(1, Math.floor(options.limit ?? 12));
    const scopes = (options.scopes ?? []).map(({ scope, scopeKey }) => ({
      scope,
      scopeKey: normalizeScopeKey(scope, scopeKey)
    }));

    const scopeFilterSql = (tableAlias: string): { sql: string; params: string[] } => {
      const clauses: string[] = [];
      const params: string[] = [];
      if (scopes.length > 0) {
        const pairs = scopes.map(() => `(${tableAlias}.scope = ? AND ${tableAlias}.scope_key = ?)`);
        clauses.push(`(${pairs.join(" OR ")})`);
        for (const item of scopes) {
          params.push(item.scope, item.scopeKey);
        }
      }
      if (options.kind !== undefined) {
        clauses.push(`${tableAlias}.kind = ?`);
        params.push(options.kind);
      }
      return {
        sql: clauses.length > 0 ? clauses.join(" AND ") : "1 = 1",
        params
      };
    };

    const collected = new Map<string, StoredMemory>();
    const ftsQuery = buildFtsQuery(query);
    if (ftsQuery.length > 0) {
      const filter = scopeFilterSql("m");
      try {
        const rows = this.#db
          .prepare(
            `SELECT m.*
             FROM memories_fts f
             JOIN memories m ON m.id = f.memory_id
             WHERE memories_fts MATCH ? AND ${filter.sql}
             ORDER BY bm25(memories_fts), m.confidence DESC, m.updated_at DESC
             LIMIT ?`
          )
          .all(ftsQuery, ...filter.params, limit) as SqliteRow[];
        for (const row of rows) {
          const memory = this.#mapMemory(row);
          collected.set(memory.id, memory);
        }
      } catch {
        // Fall through to LIKE matching on exotic punctuation queries.
      }
    }

    // Substring fallback ensures CJK/Chinese terms and short tokens still match reliably.
    if (collected.size < limit) {
      const terms = extractSearchTerms(query);
      if (terms.length > 0) {
        const filter = scopeFilterSql("m");
        const likeClauses = terms.map(
          () => "(LOWER(m.content) LIKE ? OR LOWER(m.tags_json) LIKE ? OR LOWER(COALESCE(m.memory_key, '')) LIKE ?)"
        );
        const likeParams = terms.flatMap((term) => {
          const pattern = `%${term}%`;
          return [pattern, pattern, pattern];
        });
        const rows = this.#db
          .prepare(
            `SELECT m.*
             FROM memories m
             WHERE (${likeClauses.join(" OR ")}) AND ${filter.sql}
             ORDER BY m.confidence DESC, m.updated_at DESC
             LIMIT ?`
          )
          .all(...likeParams, ...filter.params, limit) as SqliteRow[];
        for (const row of rows) {
          const memory = this.#mapMemory(row);
          if (!collected.has(memory.id)) {
            collected.set(memory.id, memory);
            if (collected.size >= limit) break;
          }
        }
      }
    }

    return [...collected.values()].slice(0, limit);
  }

  touchMemories(ids: readonly string[]): void {
    this.#assertOpen();
    if (ids.length === 0) return;
    const timestamp = nowIso();
    this.#transaction(() => {
      const stmt = this.#db.prepare(
        "UPDATE memories SET last_used_at = ? WHERE id = ?"
      );
      for (const id of ids) {
        stmt.run(timestamp, id);
      }
    });
  }

  deleteMemory(id: string): boolean {
    this.#assertOpen();
    return this.#transaction(() => {
      this.#db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(id);
      const result = this.#db.prepare("DELETE FROM memories WHERE id = ?").run(id);
      return result.changes !== 0n && result.changes !== 0;
    });
  }

  close(): void {
    if (this.#closed) {
      return;
    }
    this.#db.close();
    this.#closed = true;
  }

  #mapRun(row: SqliteRow): StoredRun {
    const plan = parseJson(row.plan_json);
    return {
      id: String(row.id),
      sessionId: row.session_id == null ? null : String(row.session_id),
      goal: String(row.goal),
      cwd: String(row.cwd),
      status: String(row.status),
      summary: row.summary === null ? null : String(row.summary),
      plan: plan === null ? null : teamPlanSchema.parse(plan),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      deliveredAt:
        row.delivered_at === null || row.delivered_at === undefined
          ? null
          : String(row.delivered_at)
    };
  }

  #mapSession(row: SqliteRow): StoredSession {
    return {
      id: String(row.id),
      title: String(row.title),
      cwd: String(row.cwd),
      summary: row.summary == null ? null : String(row.summary),
      compactedUpToSeq: Number(row.compacted_up_to_seq ?? 0),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      archivedAt: row.archived_at == null ? null : String(row.archived_at)
    };
  }

  #mapSessionMessage(row: SqliteRow): StoredSessionMessage {
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      runId: row.run_id == null ? null : String(row.run_id),
      seq: Number(row.seq),
      kind: String(row.kind) as SessionMessageKind,
      taskId: row.task_id == null ? null : String(row.task_id),
      content: String(row.content),
      createdAt: String(row.created_at)
    };
  }

  #mapMemory(row: SqliteRow): StoredMemory {
    const parsedTags = parseJson(row.tags_json);
    const tags = Array.isArray(parsedTags)
      ? parsedTags.filter((item): item is string => typeof item === "string")
      : [];
    return {
      id: String(row.id),
      scope: String(row.scope) as MemoryScope,
      scopeKey: String(row.scope_key),
      kind: String(row.kind) as MemoryKind,
      memoryKey: row.memory_key == null ? null : String(row.memory_key),
      content: String(row.content),
      tags,
      confidence: Number(row.confidence),
      sourceRunId: row.source_run_id == null ? null : String(row.source_run_id),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      lastUsedAt: row.last_used_at == null ? null : String(row.last_used_at)
    };
  }

  #mapTask(row: SqliteRow): StoredTask {
    return {
      runId: String(row.run_id),
      taskId: String(row.task_id),
      role: String(row.role),
      status: String(row.status),
      spec: taskSpecSchema.parse(parseJson(row.spec_json)),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    };
  }

  #mapResult(row: SqliteRow): StoredResult {
    return {
      runId: String(row.run_id),
      taskId: String(row.task_id),
      result: taskResultSchema.parse(parseJson(row.result_json)),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    };
  }

  #mapReview(row: SqliteRow): StoredReview {
    return {
      runId: String(row.run_id),
      taskId: String(row.task_id),
      review: reviewResultSchema.parse(parseJson(row.review_json)),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    };
  }

  saveLedgerEntry(input: SaveLedgerEntryInput): StoredLedgerEntry {
    this.#assertOpen();
    const id = input.id ?? `led-${randomUUID()}`;
    const timestamp = nowIso();
    const content = input.content.trim();
    if (content.length === 0) {
      throw new RunStoreError("Ledger entry content cannot be empty");
    }
    return this.#transaction(() => {
      const session = this.#db
        .prepare("SELECT 1 AS present FROM sessions WHERE id = ?")
        .get(input.sessionId);
      if (session === undefined) {
        throw new RunStoreError(`Session not found: ${input.sessionId}`);
      }
      this.#db
        .prepare(
          `INSERT INTO session_ledger
             (id, session_id, kind, status, content, source, expires_at, superseded_by, closed_reason, created_at, updated_at)
           VALUES (?, ?, ?, 'active', ?, ?, ?, NULL, NULL, ?, ?)`
        )
        .run(
          id,
          input.sessionId,
          input.kind,
          content,
          input.source ?? null,
          input.expiresAt ?? null,
          timestamp,
          timestamp
        );
      if (input.supersedesId) {
        this.#db
          .prepare(
            `UPDATE session_ledger
             SET status = 'superseded', superseded_by = ?, updated_at = ?
             WHERE id = ? AND session_id = ?`
          )
          .run(id, timestamp, input.supersedesId, input.sessionId);
      }
      const row = this.#db
        .prepare("SELECT * FROM session_ledger WHERE id = ?")
        .get(id) as SqliteRow;
      return this.#mapLedgerEntry(row);
    });
  }

  closeLedgerEntry(entryId: string, reason = "resolved"): StoredLedgerEntry | null {
    this.#assertOpen();
    const timestamp = nowIso();
    const result = this.#db
      .prepare(
        `UPDATE session_ledger
         SET status = 'closed', closed_reason = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(reason, timestamp, entryId);
    if (result.changes === 0n || result.changes === 0) return null;
    const row = this.#db
      .prepare("SELECT * FROM session_ledger WHERE id = ?")
      .get(entryId) as SqliteRow | undefined;
    return row ? this.#mapLedgerEntry(row) : null;
  }

  listLedgerEntries(
    sessionId: string,
    options: { status?: LedgerEntryStatus; kind?: LedgerEntryKind } = {}
  ): StoredLedgerEntry[] {
    this.#assertOpen();
    const clauses = ["session_id = ?"];
    const params: string[] = [sessionId];
    if (options.status) {
      clauses.push("status = ?");
      params.push(options.status);
    }
    if (options.kind) {
      clauses.push("kind = ?");
      params.push(options.kind);
    }
    const rows = this.#db
      .prepare(
        `SELECT * FROM session_ledger
         WHERE ${clauses.join(" AND ")}
         ORDER BY updated_at DESC, rowid DESC`
      )
      .all(...params) as SqliteRow[];
    return rows.map((row) => this.#mapLedgerEntry(row));
  }

  searchSessionMessages(
    sessionId: string,
    query: string,
    limit = 8
  ): StoredSessionMessage[] {
    this.#assertOpen();
    const trimmed = query.trim();
    if (trimmed.length === 0) return [];
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    const ftsQuery = buildFtsQuery(trimmed);
    const seen = new Map<string, StoredSessionMessage>();

    if (ftsQuery.length > 0) {
      try {
        const rows = this.#db
          .prepare(
            `SELECT m.*
             FROM session_messages_fts f
             JOIN session_messages m ON m.id = f.message_id
             WHERE f.session_id = ? AND session_messages_fts MATCH ?
             ORDER BY bm25(session_messages_fts), m.seq DESC
             LIMIT ?`
          )
          .all(sessionId, ftsQuery, safeLimit) as SqliteRow[];
        for (const row of rows) {
          const msg = this.#mapSessionMessage(row);
          seen.set(msg.id, msg);
        }
      } catch {
        // Fallback to substring search below (e.g. CJK queries or special syntax).
      }
    }

    if (seen.size < safeLimit) {
      const terms = extractSearchTerms(trimmed);
      if (terms.length > 0) {
        const all = this.listSessionMessages(sessionId);
        const scored: Array<{ msg: StoredSessionMessage; score: number }> = [];
        for (const msg of all) {
          if (seen.has(msg.id)) continue;
          const lower = msg.content.toLowerCase();
          let score = 0;
          for (const term of terms) {
            if (lower.includes(term)) score += 1;
          }
          if (score > 0) scored.push({ msg, score });
        }
        scored.sort((a, b) => b.score - a.score || b.msg.seq - a.msg.seq);
        for (const item of scored.slice(0, safeLimit - seen.size)) {
          seen.set(item.msg.id, item.msg);
        }
      }
    }

    return [...seen.values()].slice(0, safeLimit);
  }

  markRunDelivered(runId: string): boolean {
    this.#assertOpen();
    const timestamp = nowIso();
    const result = this.#db
      .prepare("UPDATE runs SET delivered_at = ?, updated_at = ? WHERE id = ?")
      .run(timestamp, timestamp, runId);
    return result.changes !== 0n && result.changes !== 0;
  }

  recoverInterruptedRuns(): CrashRecoveryReport {
    this.#assertOpen();
    const timestamp = nowIso();
    return this.#transaction(() => {
      const activeRows = this.#db
        .prepare(
          `SELECT * FROM runs
           WHERE status IN ('planning', 'awaiting_approval', 'executing', 'reviewing', 'integrating')
           ORDER BY created_at ASC`
        )
        .all() as SqliteRow[];
      const interruptedRuns: StoredRun[] = [];
      for (const row of activeRows) {
        const id = String(row.id);
        const reason = "Interrupted by previous process exit (not silently re-executed).";
        this.#db
          .prepare(
            `UPDATE runs
             SET status = 'failed', summary = COALESCE(summary, ?), updated_at = ?, delivered_at = ?
             WHERE id = ?`
          )
          .run(reason, timestamp, timestamp, id);
        this.#db
          .prepare(
            `UPDATE tasks
             SET status = 'failed', updated_at = ?
             WHERE run_id = ? AND status IN ('queued', 'assigned', 'running', 'reviewing', 'waiting_input')`
          )
          .run(timestamp, id);
        const updated = this.#db
          .prepare("SELECT * FROM runs WHERE id = ?")
          .get(id) as SqliteRow | undefined;
        if (updated) interruptedRuns.push(this.#mapRun(updated));
      }

      const undeliveredRows = this.#db
        .prepare(
          `SELECT * FROM runs
           WHERE status = 'completed' AND delivered_at IS NULL
           ORDER BY created_at ASC`
        )
        .all() as SqliteRow[];
      const undeliveredCompletedRuns = undeliveredRows.map((row) => this.#mapRun(row));

      return { interruptedRuns, undeliveredCompletedRuns };
    });
  }

  #mapLedgerEntry(row: SqliteRow): StoredLedgerEntry {
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      kind: String(row.kind) as LedgerEntryKind,
      status: String(row.status) as LedgerEntryStatus,
      content: String(row.content),
      source: row.source === null || row.source === undefined ? null : String(row.source),
      expiresAt:
        row.expires_at === null || row.expires_at === undefined
          ? null
          : String(row.expires_at),
      supersededBy:
        row.superseded_by === null || row.superseded_by === undefined
          ? null
          : String(row.superseded_by),
      closedReason:
        row.closed_reason === null || row.closed_reason === undefined
          ? null
          : String(row.closed_reason),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    };
  }
}

function normalizeScopeKey(scope: MemoryScope, scopeKey?: string): string {
  if (scope === "global") return "";
  const raw = (scopeKey ?? "").trim();
  if (scope === "project" && raw.length > 0) {
    return resolve(raw);
  }
  return raw;
}

function normalizeTags(tags: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const tag of tags) {
    const trimmed = tag.trim().toLowerCase();
    if (trimmed.length > 0) unique.add(trimmed);
  }
  return [...unique];
}

function clampConfidence(value: number): number {
  if (!Number.isFinite(value)) return 0.8;
  return Math.max(0, Math.min(1, value));
}

function buildFtsQuery(raw: string): string {
  const tokens = raw
    .toLowerCase()
    .match(/[a-z0-9_]+/g);
  if (!tokens || tokens.length === 0) return "";
  const unique = [...new Set(tokens.filter((token) => token.length >= 2))].slice(0, 12);
  if (unique.length === 0) return "";
  return unique.map((token) => `"${token}"*`).join(" OR ");
}

function extractSearchTerms(raw: string): string[] {
  const lowered = raw.trim().toLowerCase();
  if (lowered.length === 0) return [];
  const terms = new Set<string>();
  for (const match of lowered.matchAll(/[a-z0-9_.-]{2,}|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,}/gu)) {
    terms.add(match[0]);
    // Also add 2-char CJK chunks for Chinese phrases so partial matches work.
    if (/^[\p{Script=Han}]{3,}$/u.test(match[0])) {
      const chars = [...match[0]];
      for (let i = 0; i < Math.min(chars.length - 1, 6); i += 1) {
        terms.add(`${chars[i]}${chars[i + 1]}`);
      }
    }
    if (terms.size >= 12) break;
  }
  if (terms.size === 0 && lowered.length >= 1) {
    terms.add(lowered.slice(0, 32));
  }
  return [...terms].slice(0, 12);
}
