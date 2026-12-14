import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { RunStore } from "../orchestrator/contracts.js";
import {
  reviewResultSchema,
  taskResultSchema,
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
  goal: string;
  cwd: string;
  status: string;
  summary: string | null;
  plan: TeamPlan | null;
  createdAt: string;
  updatedAt: string;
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
  let busyTimeoutMs: number | undefined;

  if (typeof input === "string") {
    configured = input;
  } else if (input !== undefined) {
    configured = input.databasePath ?? input.path ?? input.dbPath;
    busyTimeoutMs = input.busyTimeoutMs;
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
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        goal TEXT NOT NULL,
        cwd TEXT NOT NULL,
        status TEXT NOT NULL,
        summary TEXT,
        plan_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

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

      CREATE INDEX IF NOT EXISTS idx_tasks_run_status
        ON tasks(run_id, status);
      CREATE INDEX IF NOT EXISTS idx_results_run
        ON results(run_id);
      CREATE INDEX IF NOT EXISTS idx_reviews_run
        ON reviews(run_id);
    `);
    this.#db.exec("PRAGMA user_version = 1");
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

  async createRun(runId: string, goal: string, cwd: string): Promise<void> {
    this.#assertOpen();
    const timestamp = nowIso();
    try {
      this.#db
        .prepare(
          `INSERT INTO runs (id, goal, cwd, status, summary, plan_json, created_at, updated_at)
           VALUES (?, ?, ?, 'idle', NULL, NULL, ?, ?)`
        )
        .run(runId, goal, cwd, timestamp, timestamp);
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

  deleteRun(runId: string): boolean {
    this.#assertOpen();
    const result = this.#db.prepare("DELETE FROM runs WHERE id = ?").run(runId);
    return result.changes !== 0n && result.changes !== 0;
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
      goal: String(row.goal),
      cwd: String(row.cwd),
      status: String(row.status),
      summary: row.summary === null ? null : String(row.summary),
      plan: plan === null ? null : teamPlanSchema.parse(plan),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    };
  }

  #mapTask(row: SqliteRow): StoredTask {
    return {
      runId: String(row.run_id),
      taskId: String(row.task_id),
      role: String(row.role),
      status: String(row.status),
      spec: teamPlanSchema.shape.tasks.element.parse(parseJson(row.spec_json)),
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
}
