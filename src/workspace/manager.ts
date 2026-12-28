import { execFile, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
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
  autoMerge?: boolean;
  autoResolveConflicts?: boolean;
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
  /** Branch created for a git worktree lease. */
  branch?: string;
  release(): Promise<void>;
}

export interface WorktreeMergeResult {
  status: "merged" | "no_changes" | "conflict" | "dirty_target" | "skipped";
  branch?: string;
  commitSha?: string;
  conflictFiles?: string[];
  message: string;
}

export interface ConflictResolutionWorkspace {
  path: string;
  resolutionBranch: string;
  sourceBranch: string;
  conflictFiles: readonly string[];
  release(options?: { cleanup?: boolean }): Promise<void>;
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
  branch?: string;
  baseSha?: string;
  merged: boolean;
}

interface ActiveConflictResolution {
  path: string;
  gitRoot: string;
  resolutionBranch: string;
  sourceBranch: string;
  baseSha: string;
  conflictFiles: readonly string[];
  merged: boolean;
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

const FALLBACK_GIT_IDENTITY = Object.freeze({
  GIT_AUTHOR_NAME: "ATeam",
  GIT_AUTHOR_EMAIL: "ateam@localhost",
  GIT_COMMITTER_NAME: "ATeam",
  GIT_COMMITTER_EMAIL: "ateam@localhost"
});

const UNMERGED_STATUS_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

function parseUnmergedPorcelainPaths(output: string): string[] {
  const paths: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const code = line.slice(0, 2);
    if (!UNMERGED_STATUS_CODES.has(code)) continue;
    let filePath = line.slice(3).trim();
    if (filePath.startsWith('"') && filePath.endsWith('"') && filePath.length >= 2) {
      filePath = filePath.slice(1, -1);
    }
    if (filePath.length > 0) {
      paths.push(filePath);
    }
  }
  return paths;
}

async function hasConflictMarkers(filePath: string): Promise<boolean> {
  try {
    const content = await readFile(filePath, "utf8");
    return (
      /^<{7}(?: |$)/m.test(content) &&
      /^={7}$/m.test(content) &&
      /^>{7}(?: |$)/m.test(content)
    );
  } catch {
    return false;
  }
}

function runGit(
  args: string[],
  cwd: string,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv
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
    if (env !== undefined) {
      options.env = env;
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

async function hasGitIdentity(
  cwd: string,
  key: "user.name" | "user.email",
  signal?: AbortSignal
): Promise<boolean> {
  try {
    const value = await runGit(["config", key], cwd, signal);
    return value.trim().length > 0;
  } catch (error) {
    if (signal?.aborted) {
      throw abortReason(signal);
    }
    return false;
  }
}

async function fallbackGitEnv(
  cwd: string,
  signal?: AbortSignal
): Promise<NodeJS.ProcessEnv | undefined> {
  const hasName = await hasGitIdentity(cwd, "user.name", signal);
  const hasEmail = await hasGitIdentity(cwd, "user.email", signal);
  if (hasName && hasEmail) {
    return undefined;
  }
  return {
    ...process.env,
    ...FALLBACK_GIT_IDENTITY
  };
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
 * - isolated Git tasks use a named git worktree branch.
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
  readonly autoMerge: boolean;
  readonly autoResolveConflicts: boolean;
  readonly #active = new Map<string, ActiveWorkspace>();
  readonly #pendingAcquires = new Set<string>();
  readonly #resolutions = new Map<string, ActiveConflictResolution>();
  #mergeQueue: Promise<void> = Promise.resolve();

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
    this.autoMerge = options.autoMerge ?? nested.autoMerge ?? false;
    this.autoResolveConflicts =
      options.autoResolveConflicts ?? nested.autoResolveConflicts ?? false;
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

    if (this.#active.has(taskId) || this.#pendingAcquires.has(taskId)) {
      throw new WorkspaceError(`Workspace already acquired for task: ${taskId}`);
    }

    this.#pendingAcquires.add(taskId);
    try {
      await ensureDirectory(this.cwd);
      const mode = options.mode ?? taskMode ?? this.defaultMode;

      if (mode === "readonly" || mode === "shared") {
        const active: ActiveWorkspace = {
          taskId,
          path: this.cwd,
          mode,
          managed: false,
          kind: "cwd",
          merged: false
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
    } finally {
      this.#pendingAcquires.delete(taskId);
    }
  }

  async merge(
    target: string | WorkspaceLease,
    options: { commitMessage?: string; signal?: AbortSignal } = {}
  ): Promise<WorktreeMergeResult> {
    return this.#enqueueMerge(
      () => this.#mergeWorkspace(target, options),
      options.signal
    );
  }

  async prepareConflictResolution(
    sourceBranch: string,
    options: { taskId?: string; signal?: AbortSignal } = {}
  ): Promise<ConflictResolutionWorkspace> {
    const { signal } = options;
    throwIfAborted(signal);
    const gitRoot = await this.#findGitRoot(signal);
    if (gitRoot === null) {
      throw new WorkspaceError(
        `Cannot prepare conflict resolution outside a git repository: ${this.cwd}`
      );
    }

    await mkdir(this.workspaceRoot, { recursive: true });
    const rawTaskId = options.taskId !== undefined && options.taskId.length > 0
      ? options.taskId
      : "conflict";
    const safeId = safeTaskId(rawTaskId);
    const shortId = randomUUID().slice(0, 8);
    const resolutionBranch = `ateam-resolve/${safeId}-${shortId}`;
    const worktreePath = join(this.workspaceRoot, `resolve-${safeId}-${shortId}`);
    assertInside(this.workspaceRoot, worktreePath);
    throwIfAborted(signal);

    try {
      const baseSha = (
        await runGit(["-C", gitRoot, "rev-parse", "HEAD"], gitRoot, signal)
      ).trim();
      if (baseSha.length === 0) {
        throw new WorkspaceError(`Could not determine base commit in ${gitRoot}`);
      }

      await runGit(
        [
          "-C",
          gitRoot,
          "worktree",
          "add",
          "-b",
          resolutionBranch,
          worktreePath,
          "HEAD"
        ],
        gitRoot,
        signal
      );
      throwIfAborted(signal);

      const mergeEnv = await fallbackGitEnv(worktreePath, signal);
      let mergeError: unknown;
      try {
        await runGit(
          ["merge", "--no-commit", "--no-ff", sourceBranch],
          worktreePath,
          signal,
          mergeEnv
        );
      } catch (error) {
        if (signal?.aborted) {
          throw abortReason(signal);
        }
        mergeError = error;
      }

      const conflictFiles = await this.#listUnmergedFiles(worktreePath, signal);
      if (mergeError !== undefined && conflictFiles.length === 0) {
        const hasMergeHead = await this.#hasMergeHead(worktreePath, signal);
        if (!hasMergeHead) {
          throw mergeError;
        }
      }

      const activeResolution: ActiveConflictResolution = {
        path: worktreePath,
        gitRoot,
        resolutionBranch,
        sourceBranch,
        baseSha,
        conflictFiles,
        merged: false
      };
      this.#resolutions.set(resolutionBranch, activeResolution);

      return {
        path: worktreePath,
        resolutionBranch,
        sourceBranch,
        conflictFiles,
        release: async (releaseOptions?: { cleanup?: boolean }) => {
          await this.#releaseConflictResolution(resolutionBranch, releaseOptions);
        }
      };
    } catch (error) {
      await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
      await runGit(
        ["-C", gitRoot, "worktree", "remove", "--force", worktreePath],
        gitRoot
      ).catch(() => "");
      await runGit(["-C", gitRoot, "worktree", "prune"], gitRoot).catch(() => "");
      await runGit(
        ["-C", gitRoot, "branch", "-D", resolutionBranch],
        gitRoot
      ).catch(() => "");
      throw error;
    }
  }

  async finalizeConflictResolution(
    resolution: ConflictResolutionWorkspace,
    options: { commitMessage?: string; signal?: AbortSignal } = {}
  ): Promise<WorktreeMergeResult> {
    return this.#enqueueMerge(
      () => this.#finalizeConflictResolution(resolution, options),
      options.signal
    );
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
    for (const resolutionBranch of [...this.#resolutions.keys()]) {
      try {
        await this.#releaseConflictResolution(resolutionBranch, { cleanup: true });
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
      ...(active.branch !== undefined ? { branch: active.branch } : {}),
      release: async () => {
        if (released) {
          return;
        }
        await this.release(lease);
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

    const branch = `ateam/${safeTaskId(taskId)}-${randomUUID().slice(0, 8)}`;

    try {
      const baseSha = (
        await runGit(["-C", gitRoot, "rev-parse", "HEAD"], gitRoot, signal)
      ).trim();
      if (baseSha.length === 0) {
        throw new WorkspaceError(`Could not determine base commit in ${gitRoot}`);
      }
      await runGit(
        [
          "-C",
          gitRoot,
          "worktree",
          "add",
          "-b",
          branch,
          worktreePath,
          "HEAD"
        ],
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
        gitRoot,
        branch,
        baseSha,
        merged: false
      };
    } catch (error) {
      await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
      await runGit(
        ["-C", gitRoot, "worktree", "remove", "--force", worktreePath],
        gitRoot
      ).catch(() => "");
      await runGit(["-C", gitRoot, "worktree", "prune"], gitRoot).catch(() => "");
      await runGit(["-C", gitRoot, "branch", "-D", branch], gitRoot).catch(() => "");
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
      kind: "temp",
      merged: false
    };
  }

  async #mergeWorkspace(
    target: string | WorkspaceLease,
    options: { commitMessage?: string; signal?: AbortSignal }
  ): Promise<WorktreeMergeResult> {
    const taskId = typeof target === "string" ? target : target.taskId;
    const active = this.#active.get(taskId);
    if (active === undefined) {
      return {
        status: "skipped",
        message: `Workspace for task ${taskId} is not active`
      };
    }
    if (typeof target !== "string" && resolve(target.path) !== resolve(active.path)) {
      return {
        status: "skipped",
        message: `Lease does not belong to task ${taskId}`
      };
    }
    if (
      active.kind !== "git-worktree" ||
      active.gitRoot === undefined ||
      active.branch === undefined ||
      active.baseSha === undefined
    ) {
      return {
        status: "skipped",
        ...(active.branch !== undefined ? { branch: active.branch } : {}),
        message: `Task ${taskId} does not have a mergeable git worktree`
      };
    }

    const { signal } = options;
    const branch = active.branch;
    const gitRoot = active.gitRoot;

    const dirtyWorktree = (
      await runGit(["status", "--porcelain"], active.path, signal)
    ).trim();
    if (dirtyWorktree.length > 0) {
      const commitEnv = await fallbackGitEnv(active.path, signal);
      await runGit(["add", "-A"], active.path, signal);
      await runGit(
        [
          "commit",
          "-m",
          options.commitMessage ?? `ateam(${active.taskId}): workspace changes`
        ],
        active.path,
        signal,
        commitEnv
      );
    }

    const ahead = Number.parseInt(
      (
        await runGit(
          ["rev-list", "--count", `${active.baseSha}..HEAD`],
          active.path,
          signal
        )
      ).trim(),
      10
    );
    if (!Number.isFinite(ahead) || ahead <= 0) {
      active.merged = true;
      return {
        status: "no_changes",
        branch,
        message: `Task ${active.taskId} produced no commits to merge`
      };
    }

    const dirtyTarget = (
      await runGit(["status", "--porcelain"], gitRoot, signal)
    ).trim();
    if (dirtyTarget.length > 0) {
      return {
        status: "dirty_target",
        branch,
        message: `Target repository has uncommitted changes; left ${branch} untouched`
      };
    }

    const mergeEnv = await fallbackGitEnv(gitRoot, signal);
    try {
      await runGit(
        ["merge", "--no-ff", "--no-edit", branch],
        gitRoot,
        signal,
        mergeEnv
      );
    } catch (error) {
      const conflictFiles = (
        await runGit(
          ["diff", "--name-only", "--diff-filter=U"],
          gitRoot,
          undefined
        ).catch(() => "")
      )
        .split("\n")
        .map((file) => file.trim())
        .filter((file) => file.length > 0);
      await runGit(["merge", "--abort"], gitRoot).catch(() => "");
      if (signal?.aborted) {
        throw abortReason(signal);
      }
      const detail = conflictFiles.length > 0
        ? ` in ${conflictFiles.join(", ")}`
        : "";
      return {
        status: "conflict",
        branch,
        ...(conflictFiles.length > 0 ? { conflictFiles } : {}),
        message: `Merging ${branch} into ${gitRoot} failed${detail}`
      };
    }

    const commitSha = (
      await runGit(["-C", gitRoot, "rev-parse", "HEAD"], gitRoot, signal)
    ).trim();
    active.merged = true;
    return {
      status: "merged",
      branch,
      commitSha,
      message: `Merged ${branch} into ${gitRoot}`
    };
  }

  async #enqueueMerge<T>(
    operation: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    throwIfAborted(signal);
    const previousMerge = this.#mergeQueue;
    let finishMerge!: () => void;
    this.#mergeQueue = new Promise<void>((resolvePromise) => {
      finishMerge = resolvePromise;
    });
    await previousMerge;
    try {
      throwIfAborted(signal);
      return await operation();
    } finally {
      finishMerge();
    }
  }

  async #listUnmergedFiles(cwd: string, signal?: AbortSignal): Promise<string[]> {
    const fromDiff = (
      await runGit(["diff", "--name-only", "--diff-filter=U"], cwd, signal)
    )
      .split(/\r?\n/)
      .map((file) => file.trim())
      .filter((file) => file.length > 0);
    const fromStatus = parseUnmergedPorcelainPaths(
      await runGit(["status", "--porcelain"], cwd, signal)
    );
    return [...new Set([...fromDiff, ...fromStatus])];
  }

  async #hasMergeHead(cwd: string, signal?: AbortSignal): Promise<boolean> {
    try {
      const sha = (
        await runGit(["rev-parse", "-q", "--verify", "MERGE_HEAD"], cwd, signal)
      ).trim();
      return sha.length > 0;
    } catch (error) {
      if (signal?.aborted) {
        throw abortReason(signal);
      }
      return false;
    }
  }

  async #finalizeConflictResolution(
    resolution: ConflictResolutionWorkspace,
    options: { commitMessage?: string; signal?: AbortSignal }
  ): Promise<WorktreeMergeResult> {
    const active = this.#resolutions.get(resolution.resolutionBranch);
    if (active === undefined || resolve(active.path) !== resolve(resolution.path)) {
      return {
        status: "skipped",
        branch: resolution.sourceBranch,
        message: `Conflict resolution workspace for ${resolution.sourceBranch} is not active`
      };
    }

    const { signal } = options;
    const { gitRoot, sourceBranch, resolutionBranch } = active;

    const unmerged = await this.#listUnmergedFiles(active.path, signal);
    const remainingSet = new Set(unmerged);
    for (const file of active.conflictFiles) {
      if (await hasConflictMarkers(join(active.path, file))) {
        remainingSet.add(file);
      }
    }
    const remainingConflicts = [...remainingSet];
    if (remainingConflicts.length > 0) {
      return {
        status: "conflict",
        branch: sourceBranch,
        conflictFiles: remainingConflicts,
        message: `Unresolved merge conflicts remain in ${remainingConflicts.join(", ")}`
      };
    }

    const mergeInProgress = await this.#hasMergeHead(active.path, signal);
    const dirtyResolution = (
      await runGit(["status", "--porcelain"], active.path, signal)
    ).trim();
    if (mergeInProgress || dirtyResolution.length > 0) {
      const commitEnv = await fallbackGitEnv(active.path, signal);
      if (dirtyResolution.length > 0) {
        await runGit(["add", "-A"], active.path, signal);
      }
      await runGit(
        [
          "commit",
          "-m",
          options.commitMessage ?? `ateam(resolve): merge ${sourceBranch}`
        ],
        active.path,
        signal,
        commitEnv
      );
    }

    const ahead = Number.parseInt(
      (
        await runGit(
          ["rev-list", "--count", `${active.baseSha}..HEAD`],
          active.path,
          signal
        )
      ).trim(),
      10
    );
    if (!Number.isFinite(ahead) || ahead <= 0) {
      return {
        status: "conflict",
        branch: sourceBranch,
        ...(active.conflictFiles.length > 0
          ? { conflictFiles: [...active.conflictFiles] }
          : {}),
        message: `Conflict resolution for ${sourceBranch} produced no merge commit`
      };
    }

    const dirtyTarget = (
      await runGit(["status", "--porcelain"], gitRoot, signal)
    ).trim();
    if (dirtyTarget.length > 0) {
      return {
        status: "dirty_target",
        branch: sourceBranch,
        message: `Target repository has uncommitted changes; left ${sourceBranch} untouched`
      };
    }

    const mergeEnv = await fallbackGitEnv(gitRoot, signal);
    try {
      await runGit(
        ["merge", "--no-edit", resolutionBranch],
        gitRoot,
        signal,
        mergeEnv
      );
    } catch {
      const conflictFiles = (
        await runGit(
          ["diff", "--name-only", "--diff-filter=U"],
          gitRoot,
          undefined
        ).catch(() => "")
      )
        .split(/\r?\n/)
        .map((file) => file.trim())
        .filter((file) => file.length > 0);
      await runGit(["merge", "--abort"], gitRoot).catch(() => "");
      if (signal?.aborted) {
        throw abortReason(signal);
      }
      const detail = conflictFiles.length > 0
        ? ` in ${conflictFiles.join(", ")}`
        : "";
      return {
        status: "conflict",
        branch: sourceBranch,
        ...(conflictFiles.length > 0 ? { conflictFiles } : {}),
        message: `Merging resolved branch ${resolutionBranch} into ${gitRoot} failed${detail}`
      };
    }

    const commitSha = (
      await runGit(["-C", gitRoot, "rev-parse", "HEAD"], gitRoot, signal)
    ).trim();
    active.merged = true;
    for (const entry of this.#active.values()) {
      if (entry.branch === sourceBranch) {
        entry.merged = true;
      }
    }
    return {
      status: "merged",
      branch: sourceBranch,
      commitSha,
      message: `Resolved conflicts and merged ${sourceBranch} into ${gitRoot}`
    };
  }

  async #releaseConflictResolution(
    resolutionBranch: string,
    options: { cleanup?: boolean } = {}
  ): Promise<void> {
    const active = this.#resolutions.get(resolutionBranch);
    if (active === undefined) {
      return;
    }
    const shouldCleanup = options.cleanup ?? true;
    if (shouldCleanup) {
      assertInside(this.workspaceRoot, active.path);
      try {
        await runGit(
          ["-C", active.gitRoot, "worktree", "remove", "--force", active.path],
          active.gitRoot
        );
      } catch {
        await rm(active.path, { recursive: true, force: true });
        await runGit(
          ["-C", active.gitRoot, "worktree", "prune"],
          active.gitRoot
        ).catch(() => "");
      }
      await runGit(
        ["-C", active.gitRoot, "branch", "-D", active.resolutionBranch],
        active.gitRoot
      ).catch(() => "");
    }
    this.#resolutions.delete(resolutionBranch);
  }

  async #removeWorktree(
    active: ActiveWorkspace,
    signal?: AbortSignal
  ): Promise<void> {
    assertInside(this.workspaceRoot, active.path);
    throwIfAborted(signal);
    const gitRoot = active.gitRoot ?? this.cwd;
    try {
      await runGit(
        [
          "-C",
          gitRoot,
          "worktree",
          "remove",
          "--force",
          active.path
        ],
        gitRoot,
        signal
      );
    } catch (error) {
      if (signal?.aborted) {
        throw abortReason(signal);
      }
      await rm(active.path, { recursive: true, force: true });
      await runGit(
        ["-C", gitRoot, "worktree", "prune"],
        gitRoot
      ).catch(() => "");
    }
    if (active.merged && active.branch !== undefined) {
      await runGit(
        ["-C", gitRoot, "branch", "-d", active.branch],
        gitRoot
      ).catch(() => "");
    }
  }
}
