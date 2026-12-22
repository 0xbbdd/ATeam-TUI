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
});
