import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EventSink, OrchestratorEvent } from "../../src/protocol/events.js";
import type { TaskResult, TaskSpec } from "../../src/protocol/team.js";
import type { RunContext, TaskExecutor } from "../../src/orchestrator/contracts.js";
import { WorkspaceTaskExecutor } from "../../src/runtime.js";
import { WorkspaceManager } from "../../src/workspace/index.js";

const tempDirectories: string[] = [];
const managers: WorkspaceManager[] = [];

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    await manager.cleanup().catch(() => undefined);
  }
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function makeTempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "ateam-automerge-test-"));
  tempDirectories.push(directory);
  return directory;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

function commit(
  cwd: string,
  message: string,
  options: { all?: boolean } = {}
): string {
  if (options.all) {
    git(cwd, ["add", "-A"]);
  }
  git(cwd, [
    "-c",
    "user.name=ATeam Test",
    "-c",
    "user.email=ateam@example.test",
    "commit",
    "-m",
    message
  ]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

function makeRepository(): string {
  const root = makeTempDirectory();
  const repo = join(root, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "README.md"), "hello\n");
  git(repo, ["init", "-b", "main"]);
  git(repo, ["add", "-A"]);
  git(repo, [
    "-c",
    "user.name=ATeam Test",
    "-c",
    "user.email=ateam@example.test",
    "commit",
    "-m",
    "initial"
  ]);
  return repo;
}

function makeManager(repo: string): WorkspaceManager {
  const root = dirname(repo);
  const manager = new WorkspaceManager(repo, {
    mode: "isolated",
    root: join(root, "worktrees"),
    tempRoot: join(root, "tmp"),
    cleanup: true,
    autoMerge: true
  });
  managers.push(manager);
  return manager;
}

function task(id: string, title = `Merge ${id}`): TaskSpec {
  return {
    id,
    role: "coder",
    title,
    instruction: `Implement ${id}`,
    dependsOn: [],
    workspace: "isolated",
    acceptance: ["done"],
    priority: "medium"
  };
}

function runContext(cwd: string, runId: string): RunContext {
  const events: EventSink = {
    emit: (_event: OrchestratorEvent) => undefined
  };
  return {
    runId,
    goal: "test auto merge",
    cwd,
    signal: new AbortController().signal,
    emit: async (event) => events.emit(event),
    now: () => new Date()
  };
}

describe("workspace auto merge", () => {
  it("auto-commits worker changes, merges into main, and deletes the merged branch on release", async () => {
    const repo = makeRepository();
    const manager = makeManager(repo);
    const lease = await manager.acquire(task("clean-merge"));

    expect(lease.kind).toBe("git-worktree");
    expect(lease.branch).toMatch(/^ateam\/clean-merge-/);
    const branch = lease.branch;
    if (branch === undefined) {
      throw new Error("git worktree lease did not expose a branch");
    }

    writeFileSync(join(lease.path, "worker.txt"), "created by worker\n");
    const result = await manager.merge(lease, {
      commitMessage: "ateam(clean-merge): clean merge"
    });

    expect(result.status).toBe("merged");
    expect(result.branch).toBe(branch);
    expect(result.commitSha).toBe(git(repo, ["rev-parse", "HEAD"]));
    expect(git(repo, ["status", "--porcelain"])).toBe("");
    expect(readFileSync(join(repo, "worker.txt"), "utf8")).toBe(
      "created by worker\n"
    );
    expect(git(repo, ["branch", "--list", branch])).toContain(branch);

    await lease.release();
    expect(existsSync(lease.path)).toBe(false);
    expect(git(repo, ["branch", "--list", branch])).toBe("");
  });

  it("serializes concurrent merges from two worktrees modifying different files", async () => {
    const repo = makeRepository();
    const manager = makeManager(repo);
    const first = await manager.acquire(task("parallel-a"));
    const second = await manager.acquire(task("parallel-b"));

    writeFileSync(join(first.path, "a.txt"), "from a\n");
    writeFileSync(join(second.path, "b.txt"), "from b\n");

    const [firstMerge, secondMerge] = await Promise.all([
      manager.merge(first),
      manager.merge(second)
    ]);

    expect(firstMerge.status).toBe("merged");
    expect(secondMerge.status).toBe("merged");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("from a\n");
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("from b\n");
    expect(git(repo, ["status", "--porcelain"])).toBe("");

    await Promise.all([first.release(), second.release()]);
  });

  it("returns conflict details, leaves the target clean, and preserves the unmerged branch", async () => {
    const repo = makeRepository();
    writeFileSync(join(repo, "conflict.txt"), "base\n");
    commit(repo, "add conflict file", { all: true });

    const manager = makeManager(repo);
    const lease = await manager.acquire(task("conflict-task"));
    const branch = lease.branch;
    if (branch === undefined) {
      throw new Error("git worktree lease did not expose a branch");
    }

    writeFileSync(join(lease.path, "conflict.txt"), "worker version\n");
    writeFileSync(join(repo, "conflict.txt"), "main version\n");
    commit(repo, "advance main", { all: true });

    const result = await manager.merge(lease);

    expect(result.status).toBe("conflict");
    expect(result.branch).toBe(branch);
    expect(result.conflictFiles).toContain("conflict.txt");
    expect(git(repo, ["status", "--porcelain"])).toBe("");
    expect(readFileSync(join(repo, "conflict.txt"), "utf8")).toBe(
      "main version\n"
    );
    expect(git(repo, ["branch", "--list", branch])).toContain(branch);

    await lease.release();
    expect(existsSync(lease.path)).toBe(false);
    expect(git(repo, ["branch", "--list", branch])).toContain(branch);
  });

  it("refuses to merge into a dirty target without touching user changes", async () => {
    const repo = makeRepository();
    const manager = makeManager(repo);
    const lease = await manager.acquire(task("dirty-target"));
    const branch = lease.branch;
    if (branch === undefined) {
      throw new Error("git worktree lease did not expose a branch");
    }

    writeFileSync(join(lease.path, "worker.txt"), "worker\n");
    writeFileSync(join(repo, "README.md"), "user edit\n");
    writeFileSync(join(repo, "untracked.txt"), "keep me\n");

    const result = await manager.merge(lease);

    expect(result.status).toBe("dirty_target");
    expect(result.branch).toBe(branch);
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("user edit\n");
    expect(readFileSync(join(repo, "untracked.txt"), "utf8")).toBe("keep me\n");
    expect(git(repo, ["status", "--porcelain"])).toContain("README.md");
    expect(git(repo, ["status", "--porcelain"])).toContain("untracked.txt");
    expect(git(repo, ["branch", "--list", branch])).toContain(branch);

    await lease.release();
    expect(git(repo, ["branch", "--list", branch])).toContain(branch);
  });

  it("merges after an approving afterExecute gate and skips merging after rejection", async () => {
    const repo = makeRepository();
    const manager = makeManager(repo);
    const inner: TaskExecutor = {
      async executeTask(current, context): Promise<TaskResult> {
        writeFileSync(join(context.cwd, `${current.id}.txt`), "worker output\n");
        return {
          taskId: current.id,
          status: "done",
          summary: "worker completed",
          changedFiles: [`${current.id}.txt`],
          artifacts: [],
          tests: [],
          blockers: []
        };
      }
    };
    const executor = new WorkspaceTaskExecutor(
      inner,
      manager,
      1_800,
      undefined,
      true
    );

    const approved = await executor.executeTask(
      task("approved-task"),
      runContext(repo, "run-approved"),
      undefined,
      async (result) => ({
        ...result,
        summary: "reviewer approved"
      })
    );
    expect(approved.status).toBe("done");
    expect(
      approved.artifacts.some((artifact) => artifact.startsWith("merge:merged:"))
    ).toBe(true);
    expect(readFileSync(join(repo, "approved-task.txt"), "utf8")).toBe(
      "worker output\n"
    );

    const rejected = await executor.executeTask(
      task("rejected-task"),
      runContext(repo, "run-rejected"),
      undefined,
      async (result) => ({
        ...result,
        status: "failed",
        summary: "reviewer rejected",
        blockers: ["reviewer rejected"]
      })
    );
    expect(rejected.status).toBe("failed");
    expect(
      rejected.artifacts.some((artifact) => artifact.startsWith("merge:"))
    ).toBe(false);
    expect(existsSync(join(repo, "rejected-task.txt"))).toBe(false);
  });

  it("prepares and finalizes conflict resolution in an isolated worktree without polluting gitRoot", async () => {
    const repo = makeRepository();
    writeFileSync(join(repo, "shared.txt"), "base\n");
    commit(repo, "add shared file", { all: true });

    const root = dirname(repo);
    const manager = new WorkspaceManager(repo, {
      mode: "isolated",
      root: join(root, "worktrees"),
      tempRoot: join(root, "tmp"),
      cleanup: true,
      autoMerge: true,
      autoResolveConflicts: true
    });
    managers.push(manager);
    expect(manager.autoResolveConflicts).toBe(true);

    const lease = await manager.acquire(task("resolve-direct"));
    const branch = lease.branch;
    if (branch === undefined) {
      throw new Error("git worktree lease did not expose a branch");
    }

    writeFileSync(join(lease.path, "shared.txt"), "worker version\n");
    writeFileSync(join(repo, "shared.txt"), "main version\n");
    commit(repo, "advance main on shared.txt", { all: true });

    const initialMerge = await manager.merge(lease);
    expect(initialMerge.status).toBe("conflict");
    expect(initialMerge.conflictFiles).toContain("shared.txt");
    expect(git(repo, ["status", "--porcelain"])).toBe("");

    const resolution = await manager.prepareConflictResolution(branch, {
      taskId: "resolve-direct"
    });
    expect(resolution.sourceBranch).toBe(branch);
    expect(resolution.resolutionBranch).toMatch(/^ateam-resolve\/resolve-direct-/);
    expect(resolution.conflictFiles).toContain("shared.txt");
    expect(resolution.path).not.toBe(repo);
    expect(git(repo, ["status", "--porcelain"])).toBe("");

    const conflictedContent = readFileSync(join(resolution.path, "shared.txt"), "utf8");
    expect(conflictedContent).toContain("<<<<<<<");
    expect(conflictedContent).toContain("=======");
    expect(conflictedContent).toContain(">>>>>>>");

    writeFileSync(join(resolution.path, "shared.txt"), "main version\nworker version\n");
    git(resolution.path, ["add", "shared.txt"]);

    const finalized = await manager.finalizeConflictResolution(resolution, {
      commitMessage: "ateam(integrate:resolve-direct): resolve merge conflicts"
    });
    expect(finalized.status).toBe("merged");
    expect(finalized.branch).toBe(branch);
    expect(finalized.commitSha).toBe(git(repo, ["rev-parse", "HEAD"]));
    expect(git(repo, ["status", "--porcelain"])).toBe("");
    expect(readFileSync(join(repo, "shared.txt"), "utf8")).toBe(
      "main version\nworker version\n"
    );

    await resolution.release({ cleanup: true });
    expect(existsSync(resolution.path)).toBe(false);
    expect(git(repo, ["branch", "--list", resolution.resolutionBranch])).toBe("");

    await lease.release();
    expect(existsSync(lease.path)).toBe(false);
    expect(git(repo, ["branch", "--list", branch])).toBe("");
  });

  it("dispatches an integrator worker on conflict when autoResolveConflicts is enabled and merges cleanly", async () => {
    const repo = makeRepository();
    writeFileSync(join(repo, "app.txt"), "base\n");
    commit(repo, "add app.txt", { all: true });

    const manager = makeManager(repo);
    expect(manager.autoResolveConflicts).toBe(false);

    const dispatched: TaskSpec[] = [];
    const emitted: OrchestratorEvent[] = [];
    const inner: TaskExecutor = {
      async executeTask(current, context): Promise<TaskResult> {
        dispatched.push(current);
        if (current.role === "integrator") {
          expect(context.cwd).not.toBe(repo);
          expect(current.instruction).toContain("app.txt");
          const conflicted = readFileSync(join(context.cwd, "app.txt"), "utf8");
          expect(conflicted).toContain("<<<<<<<");
          writeFileSync(join(context.cwd, "app.txt"), "main edit\ncoder edit\n");
          git(context.cwd, ["add", "app.txt"]);
          return {
            taskId: current.id,
            status: "done",
            summary: "resolved app.txt conflict",
            changedFiles: ["app.txt"],
            artifacts: [],
            tests: [],
            blockers: []
          };
        }

        writeFileSync(join(context.cwd, "app.txt"), "coder edit\n");
        writeFileSync(join(repo, "app.txt"), "main edit\n");
        commit(repo, "concurrent main edit", { all: true });
        return {
          taskId: current.id,
          status: "done",
          summary: "updated app.txt",
          changedFiles: ["app.txt"],
          artifacts: [],
          tests: [],
          blockers: []
        };
      }
    };

    const executor = new WorkspaceTaskExecutor(
      inner,
      manager,
      1_800,
      undefined,
      true,
      true
    );
    const context: RunContext = {
      ...runContext(repo, "run-auto-resolve"),
      emit: async (event) => {
        emitted.push(event);
      }
    };

    const result = await executor.executeTask(task("auto-resolve"), context);

    expect(dispatched.map((spec) => spec.role)).toEqual(["coder", "integrator"]);
    expect(
      emitted.some(
        (event) =>
          event.type === "task.output" &&
          event.taskId === "auto-resolve" &&
          event.text.includes("integrator")
      )
    ).toBe(true);
    expect(result.status).toBe("done");
    expect(result.blockers).toEqual([]);
    expect(
      result.artifacts.some((artifact) =>
        artifact.startsWith("merge:resolved:ateam/auto-resolve-")
      )
    ).toBe(true);
    expect(readFileSync(join(repo, "app.txt"), "utf8")).toBe(
      "main edit\ncoder edit\n"
    );
    expect(git(repo, ["status", "--porcelain"])).toBe("");
    expect(git(repo, ["branch", "--list", "ateam-resolve/*"])).toBe("");
    expect(git(repo, ["branch", "--list", "ateam/auto-resolve-*"])).toBe("");
  });

  it("keeps gitRoot clean and preserves the original task branch when integrator fails or leaves conflict markers", async () => {
    const repo = makeRepository();
    writeFileSync(join(repo, "conflict.txt"), "base\n");
    commit(repo, "add conflict.txt", { all: true });

    const manager = makeManager(repo);

    // Case 1: integrator reports done but leaves conflict markers / unmerged index
    const sloppyInner: TaskExecutor = {
      async executeTask(current, context): Promise<TaskResult> {
        if (current.role === "integrator") {
          return {
            taskId: current.id,
            status: "done",
            summary: "did not resolve conflict markers",
            changedFiles: [],
            artifacts: [],
            tests: [],
            blockers: []
          };
        }
        writeFileSync(join(context.cwd, "conflict.txt"), "worker A\n");
        writeFileSync(join(repo, "conflict.txt"), "main A\n");
        commit(repo, "advance main A", { all: true });
        return {
          taskId: current.id,
          status: "done",
          summary: "worker A done",
          changedFiles: ["conflict.txt"],
          artifacts: [],
          tests: [],
          blockers: []
        };
      }
    };

    const sloppyExecutor = new WorkspaceTaskExecutor(
      sloppyInner,
      manager,
      1_800,
      undefined,
      true,
      true
    );
    const unresolvedResult = await sloppyExecutor.executeTask(
      task("unresolved-markers"),
      runContext(repo, "run-unresolved")
    );

    expect(git(repo, ["status", "--porcelain"])).toBe("");
    expect(readFileSync(join(repo, "conflict.txt"), "utf8")).toBe("main A\n");
    expect(
      unresolvedResult.artifacts.some((artifact) =>
        artifact.startsWith("merge:conflict:ateam/unresolved-markers-")
      )
    ).toBe(true);
    expect(
      unresolvedResult.blockers.some((blocker) =>
        blocker.includes("Unresolved merge conflicts remain")
      )
    ).toBe(true);
    expect(git(repo, ["branch", "--list", "ateam/unresolved-markers-*"])).toContain(
      "ateam/unresolved-markers-"
    );
    expect(git(repo, ["branch", "--list", "ateam-resolve/*"])).toBe("");

    // Case 2: integrator fails outright
    const failingInner: TaskExecutor = {
      async executeTask(current, context): Promise<TaskResult> {
        if (current.role === "integrator") {
          return {
            taskId: current.id,
            status: "failed",
            summary: "unable to reconcile conflicting logic",
            changedFiles: [],
            artifacts: [],
            tests: [],
            blockers: ["cannot reconcile conflicting implementations"]
          };
        }
        writeFileSync(join(context.cwd, "conflict.txt"), "worker B\n");
        writeFileSync(join(repo, "conflict.txt"), "main B\n");
        commit(repo, "advance main B", { all: true });
        return {
          taskId: current.id,
          status: "done",
          summary: "worker B done",
          changedFiles: ["conflict.txt"],
          artifacts: [],
          tests: [],
          blockers: []
        };
      }
    };

    const failingExecutor = new WorkspaceTaskExecutor(
      failingInner,
      manager,
      1_800,
      undefined,
      true,
      true
    );
    const failedResult = await failingExecutor.executeTask(
      task("failed-integrator"),
      runContext(repo, "run-failed-integrator")
    );

    expect(git(repo, ["status", "--porcelain"])).toBe("");
    expect(readFileSync(join(repo, "conflict.txt"), "utf8")).toBe("main B\n");
    expect(
      failedResult.artifacts.some((artifact) =>
        artifact.startsWith("merge:conflict:ateam/failed-integrator-")
      )
    ).toBe(true);
    expect(
      failedResult.blockers.some((blocker) =>
        blocker.includes("cannot reconcile conflicting implementations")
      )
    ).toBe(true);
    expect(git(repo, ["branch", "--list", "ateam/failed-integrator-*"])).toContain(
      "ateam/failed-integrator-"
    );
    expect(git(repo, ["branch", "--list", "ateam-resolve/*"])).toBe("");
  });
});
