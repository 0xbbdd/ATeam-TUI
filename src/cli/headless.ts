import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { HarnessDescriptor } from "../adapters/types.js";
import {
  ateamHome,
  createDefaultConfig,
  ensureGlobalConfig,
  globalConfigPath,
  globalDatabasePath,
  readGlobalConfig
} from "../config/index.js";
import type { TeamConfig } from "../config/schema.js";
import type { ReviewPolicy } from "../orchestrator/contracts.js";
import { PluginHost, createBuiltinPlugins } from "../plugins/index.js";
import type { WorkspaceMode } from "../protocol/team.js";
import { createRuntime } from "../runtime.js";
import { estimateTokens } from "../session/compaction.js";
import {
  createPermissionHandler,
  type PermissionMode
} from "./permissions.js";
import {
  JsonlTraceRecorder,
  type HeadlessRunSummary
} from "./trace.js";

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER = 32 * 1024 * 1024;

export interface HeadlessRunOptions {
  readonly prompt: string;
  readonly cwd: string;
  readonly configPath?: string;
  readonly configOverride?: TeamConfig;
  readonly permissionMode?: Exclude<PermissionMode, "ask">;
  readonly workspaceMode?: WorkspaceMode;
  readonly ephemeral?: boolean;
  readonly loadPlugins?: boolean;
  readonly plannerHarness?: string;
  readonly workerHarness?: string;
  readonly reviewerHarness?: string;
  readonly plannerModel?: string;
  readonly workerModel?: string;
  readonly disableReviewer?: boolean;
  readonly reviewPolicy?: ReviewPolicy;
  readonly fastPath?: boolean;
  readonly directWorker?: boolean;
  readonly selfManage?: boolean;
  readonly maxConcurrency?: number;
  readonly maxRetries?: number;
  readonly timeoutSeconds?: number;
  readonly tracePath?: string;
  readonly diffOutPath?: string;
  readonly captureDiff?: boolean;
  readonly includeDiffInSummary?: boolean;
  readonly verbose?: boolean;
  readonly onVerboseLine?: (line: string) => void;
  readonly signal?: AbortSignal;
  readonly customHarnesses?: HarnessDescriptor[];
}

export interface GitCaptureResult {
  readonly isGitRepo: boolean;
  readonly changedFiles: readonly string[];
  readonly diff: string;
}

/**
 * Executes a single non-interactive ATeam run suitable for benchmarks
 * (SWE-bench, Terminal-Bench, CI, or batch evaluation).
 */
export async function runHeadlessGoal(
  options: HeadlessRunOptions
): Promise<HeadlessRunSummary> {
  const prompt = options.prompt.trim();
  if (prompt.length === 0) {
    throw new Error("Headless run requires a non-empty prompt.");
  }

  const cwd = resolve(options.cwd);
  const ephemeral = options.ephemeral ?? true;
  const workspaceMode: WorkspaceMode = options.workspaceMode ?? "shared";
  const permissionMode: Exclude<PermissionMode, "ask"> =
    options.permissionMode ?? "allow";
  const loadPlugins = options.loadPlugins ?? !ephemeral;
  const runId = randomUUID();

  const baseConfig =
    options.configOverride ??
    (() => {
      if (options.configPath) {
        const resolvedConfig = resolve(options.configPath);
        if (!existsSync(resolvedConfig)) {
          throw new Error(`Config file not found: ${resolvedConfig}`);
        }
        return readGlobalConfig(resolvedConfig);
      }
      if (ephemeral) {
        const defaultPath = globalConfigPath();
        return existsSync(defaultPath)
          ? readGlobalConfig(defaultPath)
          : createDefaultConfig();
      }
      return ensureGlobalConfig(globalConfigPath()).config;
    })();
  const effectiveConfig = applyHeadlessOverrides(baseConfig, options, workspaceMode, permissionMode);
  const timeoutSeconds =
    options.timeoutSeconds ?? effectiveConfig.orchestration.taskTimeoutSeconds;

  const tracePath = options.tracePath ? resolve(options.tracePath) : undefined;
  const diffOutPath = options.diffOutPath ? resolve(options.diffOutPath) : undefined;
  const recorder = new JsonlTraceRecorder({
    ...(tracePath ? { tracePath } : {}),
    ...(options.verbose
      ? {
          onVerboseLine:
            options.onVerboseLine ?? ((line) => process.stderr.write(line))
        }
      : {})
  });

  recorder.writeMeta({
    runId,
    cwd,
    prompt,
    promptTokensEstimated: estimateTokens(prompt),
    plannerHarness: effectiveConfig.planner.harness,
    ...(effectiveConfig.planner.model
      ? { plannerModel: effectiveConfig.planner.model }
      : {}),
    workerHarness: effectiveConfig.defaultWorker.harness,
    ...(effectiveConfig.defaultWorker.model
      ? { workerModel: effectiveConfig.defaultWorker.model }
      : {}),
    reviewerHarness: options.disableReviewer
      ? null
      : (effectiveConfig.reviewer?.harness ?? null),
    workspaceMode,
    permissionPolicy: permissionMode,
    ephemeral,
    timeoutSeconds,
    maxConcurrency: effectiveConfig.orchestration.maxConcurrency,
    maxRetries: effectiveConfig.orchestration.maxRetries
  });

  const controller = new AbortController();
  let timedOut = false;
  let externallyCancelled = false;

  const onExternalAbort = (): void => {
    externallyCancelled = true;
    controller.abort(options.signal?.reason ?? new Error("Cancelled by signal"));
  };
  if (options.signal) {
    if (options.signal.aborted) {
      onExternalAbort();
    } else {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  if (Number.isFinite(timeoutSeconds) && timeoutSeconds > 0) {
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Run timed out after ${timeoutSeconds}s`));
    }, timeoutSeconds * 1_000);
    timeoutHandle.unref?.();
  }

  let ephemeralRoot: string | undefined;
  let pluginHost: PluginHost | undefined;

  try {
    let databasePath: string;
    let workspaceRoot: string;
    if (ephemeral) {
      ephemeralRoot = await mkdtemp(join(tmpdir(), "ateam-headless-"));
      databasePath = join(ephemeralRoot, "state.sqlite");
      workspaceRoot = join(ephemeralRoot, "workspaces");
    } else {
      databasePath = globalDatabasePath();
      workspaceRoot = join(ateamHome(), "workspaces");
    }

    if (loadPlugins) {
      pluginHost = new PluginHost({
        root: join(ateamHome(), "plugins"),
        builtins: createBuiltinPlugins()
      });
      await pluginHost.load();
    }

    const permissionHandler = createPermissionHandler(permissionMode, {
      cwd,
      config: effectiveConfig.permissions
    });

    const effectiveReviewPolicy: ReviewPolicy | undefined = options.disableReviewer
      ? "never"
      : options.reviewPolicy ??
        (options.fastPath || options.directWorker ? "on_demand" : undefined);

    const runtime = createRuntime({
      cwd,
      config: effectiveConfig,
      events: recorder,
      permissionHandler,
      databasePath,
      workspaceRoot,
      ...(pluginHost ? { pluginRegistry: pluginHost.registry } : {}),
      ...(options.customHarnesses
        ? { customHarnesses: options.customHarnesses }
        : {}),
      forceWorkspaceMode: workspaceMode,
      disableMemory: ephemeral,
      ...(options.disableReviewer ? { disableReviewer: true } : {}),
      ...(effectiveReviewPolicy ? { reviewPolicy: effectiveReviewPolicy } : {}),
      ...(options.fastPath || options.directWorker ? { fastPath: true } : {}),
      onHarnessStderr: (harnessId, chunk) => recorder.recordStderr(harnessId, chunk)
    });

    let runStatus: HeadlessRunSummary["status"] = "failed";
    let summaryText = "";
    let errorMessage: string | undefined;
    let exitCode = 1;

    try {
      const session = runtime.sessions.ensureSession(undefined, cwd, prompt);
      const result = await runtime.orchestrator.run(prompt, cwd, {
        runId,
        sessionId: session.id,
        signal: controller.signal,
        ...(options.directWorker ? { directWorker: true } : {}),
        ...(options.fastPath || options.directWorker ? { fastPath: true } : {}),
        ...(options.selfManage ? { selfManage: true } : {}),
        ...(effectiveReviewPolicy ? { reviewPolicy: effectiveReviewPolicy } : {})
      });
      summaryText = result.summary;
      if (timedOut) {
        runStatus = "timeout";
        exitCode = 124;
        errorMessage = `Run timed out after ${timeoutSeconds}s`;
      } else if (result.status === "completed") {
        runStatus = "completed";
        exitCode = 0;
      } else if (result.status === "cancelled" || externallyCancelled) {
        runStatus = "cancelled";
        exitCode = 130;
        errorMessage = result.summary || "Cancelled";
      } else {
        runStatus = result.status;
        exitCode = 1;
        errorMessage = result.summary || "Run failed";
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (timedOut) {
        runStatus = "timeout";
        exitCode = 124;
        summaryText = `Run timed out after ${timeoutSeconds}s`;
        errorMessage = summaryText;
      } else if (externallyCancelled) {
        runStatus = "cancelled";
        exitCode = 130;
        summaryText = msg || "Run cancelled";
        errorMessage = summaryText;
      } else {
        runStatus = "failed";
        exitCode = 1;
        summaryText = msg;
        errorMessage = msg;
      }
    } finally {
      await runtime.close();
    }

    const wantDiff = Boolean(
      options.captureDiff || options.includeDiffInSummary || diffOutPath
    );
    const gitState = await captureGitState(cwd, wantDiff);
    if (diffOutPath) {
      await mkdir(dirname(diffOutPath), { recursive: true });
      await writeFile(diffOutPath, gitState.diff, "utf8");
    }

    return recorder.finalize({
      status: runStatus,
      exitCode,
      summary: summaryText,
      ...(errorMessage ? { error: errorMessage } : {}),
      gitChangedFiles: gitState.changedFiles,
      gitDiff: gitState.diff,
      includeDiffInSummary: options.includeDiffInSummary === true,
      ...(diffOutPath ? { diffOutPath } : {})
    });
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    if (options.signal) {
      options.signal.removeEventListener("abort", onExternalAbort);
    }
    if (pluginHost) {
      await pluginHost.dispose().catch(() => undefined);
    }
    if (ephemeralRoot) {
      await rm(ephemeralRoot, { recursive: true, force: true }).catch(
        () => undefined
      );
    }
  }
}

function applyHeadlessOverrides(
  base: TeamConfig,
  options: HeadlessRunOptions,
  workspaceMode: WorkspaceMode,
  permissionMode: Exclude<PermissionMode, "ask">
): TeamConfig {
  const planner = {
    ...base.planner,
    ...(options.plannerHarness ? { harness: options.plannerHarness } : {}),
    ...(options.plannerModel ? { model: options.plannerModel } : {})
  };
  const defaultWorker = {
    ...base.defaultWorker,
    ...(options.workerHarness ? { harness: options.workerHarness } : {}),
    ...(options.workerModel ? { model: options.workerModel } : {})
  };
  const workers: TeamConfig["workers"] = {};
  for (const [role, binding] of Object.entries(base.workers)) {
    if (!binding) continue;
    workers[role as keyof TeamConfig["workers"]] = {
      ...binding,
      ...(options.workerHarness ? { harness: options.workerHarness } : {}),
      ...(options.workerModel ? { model: options.workerModel } : {})
    };
  }
  const reviewerInheritsWorkerHarness =
    !options.reviewerHarness ||
    options.reviewerHarness === options.workerHarness;
  const reviewer = {
    ...base.reviewer,
    ...(options.reviewerHarness
      ? { harness: options.reviewerHarness }
      : options.workerHarness
        ? { harness: options.workerHarness }
        : {}),
    ...(options.workerModel && reviewerInheritsWorkerHarness
      ? { model: options.workerModel }
      : {})
  };

  return {
    ...base,
    planner,
    workers,
    defaultWorker,
    reviewer,
    orchestration: {
      ...base.orchestration,
      ...(options.maxConcurrency !== undefined
        ? { maxConcurrency: options.maxConcurrency }
        : {}),
      ...(options.maxRetries !== undefined
        ? { maxRetries: options.maxRetries }
        : {}),
      ...(options.timeoutSeconds !== undefined
        ? { taskTimeoutSeconds: options.timeoutSeconds }
        : {})
    },
    workspace: {
      ...base.workspace,
      mode: workspaceMode
    },
    permissions: {
      ...base.permissions,
      defaultPolicy: permissionMode
    }
  };
}

/**
 * Inspects git status & captures a unified patch (including untracked files
 * without mutating the git index) for SWE-bench and trajectory diagnostics.
 */
export async function captureGitState(
  cwd: string,
  includeDiff: boolean
): Promise<GitCaptureResult> {
  let repoRoot: string;
  try {
    const check = await execFileAsync(
      "git",
      ["rev-parse", "--show-toplevel"],
      { cwd, encoding: "utf8" }
    );
    repoRoot = check.stdout.trim();
    if (!repoRoot) {
      return { isGitRepo: false, changedFiles: [], diff: "" };
    }
  } catch {
    return { isGitRepo: false, changedFiles: [], diff: "" };
  }

  const changedFiles: string[] = [];
  const untrackedFiles: string[] = [];

  try {
    const status = await execFileAsync(
      "git",
      ["status", "--porcelain", "-z", "--untracked-files=all"],
      { cwd: repoRoot, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER }
    );
    const entries = status.stdout.split("\0");
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry || entry.length < 4) continue;
      const code = entry.slice(0, 2);
      const path = entry.slice(3);
      // In `-z` format, renames/copies (`R`/`C`) follow with an extra NUL-terminated original path.
      if (code[0] === "R" || code[0] === "C" || code[1] === "R" || code[1] === "C") {
        i += 1;
      }
      if (!path) continue;
      changedFiles.push(path);
      if (code === "??") {
        untrackedFiles.push(path);
      }
    }
  } catch {
    // Non-fatal
  }

  if (!includeDiff) {
    return { isGitRepo: true, changedFiles, diff: "" };
  }

  const diffChunks: string[] = [];
  try {
    const tracked = await execFileAsync("git", ["diff", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER
    });
    if (tracked.stdout.length > 0) {
      diffChunks.push(tracked.stdout);
    }
  } catch {
    // Fallback for repos without HEAD commit yet
    try {
      const unstaged = await execFileAsync("git", ["diff"], {
        cwd: repoRoot,
        encoding: "utf8",
        maxBuffer: GIT_MAX_BUFFER
      });
      if (unstaged.stdout.length > 0) {
        diffChunks.push(unstaged.stdout);
      }
    } catch {
      // Non-fatal
    }
  }

  for (const relPath of untrackedFiles) {
    try {
      await execFileAsync(
        "git",
        ["diff", "--no-index", "--", "/dev/null", relPath],
        { cwd: repoRoot, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER }
      );
    } catch (error) {
      // `git diff --no-index` exits with code 1 when files differ (always true for /dev/null vs new file).
      const stdout =
        typeof error === "object" &&
        error !== null &&
        "stdout" in error &&
        typeof (error as { stdout?: unknown }).stdout === "string"
          ? (error as { stdout: string }).stdout
          : "";
      if (stdout.length > 0) {
        diffChunks.push(stdout);
      }
    }
  }

  return {
    isGitRepo: true,
    changedFiles,
    diff: diffChunks.join("")
  };
}
