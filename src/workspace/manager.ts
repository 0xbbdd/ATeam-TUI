import { execFile, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  isAbsolute,
  join,
  relative,
  resolve
} from "node:path";
import type { TaskSpec, WorkspaceMode } from "../protocol/team.js";
import type { WorkspaceConfig } from "../config/schema.js";

export interface WorkspaceManagerConfig {
  mode?: WorkspaceMode;
  root?: string;
  rootDir?: string;
  tempRoot?: string;
  cleanup?: boolean;
  workspace?: Partial<WorkspaceConfig>;
}

export interface WorkspaceManagerOptions extends WorkspaceManagerConfig {
  cwd?: string;
  config?: WorkspaceManagerConfig;
}

export type WorkspaceTask = string | TaskSpec | {
  id?: string;
  taskId?: string;
  workspace?: WorkspaceMode;
  mode?: WorkspaceMode;
};

export interface AcquireWorkspaceOptions {
  mode?: WorkspaceMode;
  signal?: AbortSignal;
}

export interface ReleaseWorkspaceOptions {
  signal?: AbortSignal;
  /** Override the manager's cleanupOnRelease setting for this release. */
  cleanup?: boolean;
}

export interface WorkspaceLease {
  path: string;
  taskId: string;
  mode: WorkspaceMode;
  /** True when ATeam created and owns the directory/worktree. */
  managed: boolean;
  /** True when release() leaves the managed directory/worktree on disk. */
  retained: boolean;
  kind: "cwd" | "git-worktree" | "temp";
  release(): Promise<void>;
}

export type Workspace = WorkspaceLease;

export class WorkspaceError extends Error {
  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "WorkspaceError";
  }
}

interface ActiveWorkspace {
  taskId: string;
  path: string;
  mode: WorkspaceMode;
  managed: boolean;
  kind: WorkspaceLease["kind"];
  gitRoot?: string;
}

function abortReason(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  return new DOMException("The operation was aborted", "AbortError");
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw abortReason(signal);
  }
}

function validateTaskId(taskId: string): void {
  if (taskId.length === 0 || taskId.length > 200) {
    throw new WorkspaceError("taskId must contain between 1 and 200 characters");
  }
  if (taskId.includes("\0")) {
    throw new WorkspaceError("taskId must not contain NUL bytes");
  }
  if (isAbsolute(taskId) || taskId.includes("/") || taskId.includes("\\")) {
    throw new WorkspaceError(`taskId must not contain path separators: ${taskId}`);
  }
  if (taskId === "." || taskId === ".." || taskId.includes("..")) {
    throw new WorkspaceError(`taskId must not contain traversal segments: ${taskId}`);
  }
}

function safeTaskId(taskId: string): string {
  return taskId.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function assertInside(root: string, candidate: string): void {
  const relativePath = relative(resolve(root), resolve(candidate));
  if (
    relativePath.length === 0 ||
    relativePath === ".." ||
    relativePath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) ||
    isAbsolute(relativePath)
  ) {
    throw new WorkspaceError(`Workspace path escapes its managed root: ${candidate}`);
  }
}

function runGit(
  args: string[],
  cwd: string,
  signal?: AbortSignal
): Promise<string> {
  throwIfAborted(signal);
  return new Promise((resolvePromise, rejectPromise) => {
    const options: ExecFileOptionsWithStringEncoding = {
      cwd,
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024
    };
    if (signal !== undefined) {
      options.signal = signal;
    }
    execFile("git", args, options, (error, stdout, stderr) => {
      if (error !== null) {
        const suffix = stderr.trim().length > 0 ? `: ${stderr.trim()}` : "";
        const wrapped = new WorkspaceError(`git ${args.join(" ")} failed${suffix}`, {
          cause: error
        });
        rejectPromise(wrapped);
        return;
      }
      resolvePromise(stdout);
    });
  });
}

async function ensureDirectory(path: string): Promise<void> {
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    throw new WorkspaceError(`Workspace root does not exist: ${path}`, { cause: error });
  }
  if (!info.isDirectory()) {
    throw new WorkspaceError(`Workspace root is not a directory: ${path}`);
  }
}

/**
 * Creates isolated workspaces for tasks.
 *
 * - readonly/shared tasks use the original cwd directly.
 * - isolated Git tasks use a detached git worktree.
 * - isolated non-Git tasks use an empty temporary directory.
 *
 * Non-Git projects are not copied automatically because doing so can include
 * secrets, build caches, or very large dependency trees. Callers that need a
 * populated fallback should seed the returned temp workspace explicitly.
 *
 * When cleanupOnRelease is false, release() removes the lease from the active
 * map but leaves managed directories/worktrees on disk. This also applies to
 * cleanup(), which then only detaches active leases; use Git's worktree
 * commands or the returned path when manual cleanup is desired.
 */
export class WorkspaceManager {
  readonly cwd: string;
  readonly workspaceRoot: string;
  readonly tempRoot: string;
  readonly defaultMode: WorkspaceMode;
  readonly cleanupOnRelease: boolean;
  readonly #active = new Map<string, ActiveWorkspace>();

  constructor(cwd: string, config?: WorkspaceManagerConfig);
  constructor(options: WorkspaceManagerOptions);
  constructor(
    cwdOrOptions: string | WorkspaceManagerOptions = process.cwd(),
    config?: WorkspaceManagerConfig
  ) {
    let options: WorkspaceManagerOptions;
    if (typeof cwdOrOptions === "string") {
      options = { cwd: cwdOrOptions, ...(config ?? {}) };
    } else {
      options = { ...cwdOrOptions, ...(cwdOrOptions.config ?? {}) };
    }

    this.cwd = resolve(options.cwd ?? process.cwd());
    const nested = options.workspace ?? {};
    const configuredRoot = options.root ?? options.rootDir ?? nested.root;
    this.workspaceRoot = configuredRoot === undefined
      ? join(this.cwd, ".ateam", "workspaces")
      : resolve(this.cwd, configuredRoot);
    this.tempRoot = options.tempRoot === undefined
      ? tmpdir()
      : resolve(this.cwd, options.tempRoot);
    this.defaultMode = options.mode ?? nested.mode ?? "isolated";
    this.cleanupOnRelease = options.cleanup ?? nested.cleanup ?? true;
  }

  get activeWorkspaces(): readonly WorkspaceLease[] {
    return [...this.#active.values()].map((entry) => this.#leaseFor(entry));
  }

  async acquire(
    task: WorkspaceTask,
    options: AcquireWorkspaceOptions = {}
  ): Promise<WorkspaceLease> {
    throwIfAborted(options.signal);
    const { taskId, mode: taskMode } = this.#normalizeTask(task);
    validateTaskId(taskId);

    if (this.#active.has(taskId)) {
      throw new WorkspaceError(`Workspace already acquired for task: ${taskId}`);
    }

    await ensureDirectory(this.cwd);
    const mode = options.mode ?? taskMode ?? this.defaultMode;

    if (mode === "readonly" || mode === "shared") {
      const active: ActiveWorkspace = {
        taskId,
        path: this.cwd,
        mode,
        managed: false,
        kind: "cwd"
      };
      this.#active.set(taskId, active);
      return this.#leaseFor(active);
    }

    if (mode !== "isolated") {
      throw new WorkspaceError(`Unsupported workspace mode: ${String(mode)}`);
    }

    const active = await this.#createIsolatedWorkspace(taskId, options.signal);
    this.#active.set(taskId, active);
    return this.#leaseFor(active);
  }

  async release(
    target: string | WorkspaceLease,
    options: ReleaseWorkspaceOptions = {}
  ): Promise<void> {
    const taskId = typeof target === "string" ? target : target.taskId;
    const active = this.#active.get(taskId);
    if (active === undefined) {
      return;
    }
    if (typeof target !== "string" && resolve(target.path) !== resolve(active.path)) {
      throw new WorkspaceError(`Lease does not belong to task ${taskId}`);
    }

    throwIfAborted(options.signal);
    const shouldCleanup = options.cleanup ?? this.cleanupOnRelease;
    if (active.managed && shouldCleanup) {
      if (active.kind === "git-worktree") {
        await this.#removeWorktree(active, options.signal);
      } else {
        assertInside(this.tempRoot, active.path);
        throwIfAborted(options.signal);
        await rm(active.path, { recursive: true, force: true });
      }
    }
    this.#active.delete(taskId);
  }

  async cleanup(): Promise<void> {
    const errors: unknown[] = [];
    for (const taskId of [...this.#active.keys()]) {
      try {
        await this.release(taskId);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, "Failed to clean up one or more workspaces");
    }
  }

  async dispose(): Promise<void> {
    await this.cleanup();
  }

  #normalizeTask(task: WorkspaceTask): {
    taskId: string;
    mode: WorkspaceMode | undefined;
  } {
    if (typeof task === "string") {
      return { taskId: task, mode: undefined };
    }
    const taskId = "id" in task ? task.id : task.taskId;
    if (typeof taskId !== "string") {
      throw new WorkspaceError("Workspace task must provide an id or taskId");
    }
    return {
      taskId,
      mode: task.workspace ?? task.mode
    };
  }

  #leaseFor(active: ActiveWorkspace): WorkspaceLease {
    let released = false;
    const lease: WorkspaceLease = {
      path: active.path,
      taskId: active.taskId,
      mode: active.mode,
      managed: active.managed,
      retained: active.managed && !this.cleanupOnRelease,
      kind: active.kind,
      release: async () => {
        if (released) {
          return;
        }
        await this.release(active.taskId);
        lease.retained = active.managed && !this.cleanupOnRelease;
        released = true;
      }
    };
    return lease;
  }

  async #createIsolatedWorkspace(
    taskId: string,
    signal?: AbortSignal
  ): Promise<ActiveWorkspace> {
    throwIfAborted(signal);
    const gitRoot = await this.#findGitRoot(signal);
    if (gitRoot !== null) {
      try {
        return await this.#createWorktree(taskId, gitRoot, signal);
      } catch (error) {
        if (signal?.aborted) {
          throw abortReason(signal);
        }
        // A repository without a commit, or a repository whose worktree
        // metadata is unavailable, can still use a safe temp workspace.
      }
    }
    return this.#createTempWorkspace(taskId, signal);
  }

  async #findGitRoot(signal?: AbortSignal): Promise<string | null> {
    try {
      const output = await runGit(
        ["rev-parse", "--show-toplevel"],
        this.cwd,
        signal
      );
      const root = output.trim();
      return root.length === 0 ? null : resolve(root);
    } catch (error) {
      if (signal?.aborted) {
        throw abortReason(signal);
      }
      return null;
    }
  }

  async #createWorktree(
    taskId: string,
    gitRoot: string,
    signal?: AbortSignal
  ): Promise<ActiveWorkspace> {
    await mkdir(this.workspaceRoot, { recursive: true });
    const worktreePath = join(
      this.workspaceRoot,
      `${safeTaskId(taskId)}-${randomUUID().slice(0, 8)}`
    );
    assertInside(this.workspaceRoot, worktreePath);
    throwIfAborted(signal);

    try {
      await runGit(
        ["-C", gitRoot, "worktree", "add", "--detach", worktreePath, "HEAD"],
        gitRoot,
        signal
      );
      throwIfAborted(signal);
      return {
        taskId,
        path: worktreePath,
        mode: "isolated",
        managed: true,
        kind: "git-worktree",
        gitRoot
      };
    } catch (error) {
      await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
      await runGit(
        ["-C", gitRoot, "worktree", "remove", "--force", worktreePath],
        gitRoot
      ).catch(() => "");
      await runGit(["-C", gitRoot, "worktree", "prune"], gitRoot).catch(() => "");
      throw error;
    }
  }

  async #createTempWorkspace(
    taskId: string,
    signal?: AbortSignal
  ): Promise<ActiveWorkspace> {
    await mkdir(this.tempRoot, { recursive: true });
    throwIfAborted(signal);
    const workspacePath = await mkdtemp(
      join(this.tempRoot, `ateam-${safeTaskId(taskId)}-`)
    );
    assertInside(this.tempRoot, workspacePath);
    try {
      throwIfAborted(signal);
    } catch (error) {
      await rm(workspacePath, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    return {
      taskId,
      path: workspacePath,
      mode: "isolated",
      managed: true,
      kind: "temp"
    };
  }

  async #removeWorktree(
    active: ActiveWorkspace,
    signal?: AbortSignal
  ): Promise<void> {
    assertInside(this.workspaceRoot, active.path);
    throwIfAborted(signal);
    try {
      await runGit(
        [
          "-C",
          active.gitRoot ?? this.cwd,
          "worktree",
          "remove",
          "--force",
          active.path
        ],
        active.gitRoot ?? this.cwd,
        signal
      );
    } catch (error) {
      if (signal?.aborted) {
        throw abortReason(signal);
      }
      await rm(active.path, { recursive: true, force: true });
      await runGit(
        ["-C", active.gitRoot ?? this.cwd, "worktree", "prune"],
        active.gitRoot ?? this.cwd
      ).catch(() => "");
    }
  }
}
