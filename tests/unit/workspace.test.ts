import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { WorkspaceManager } from "../../src/workspace/index.js";

const tempDirectories: string[] = [];
const managers: WorkspaceManager[] = [];

function makeTempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "ateam-workspace-test-"));
  tempDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  for (const manager of managers.splice(0)) {
    await manager.cleanup().catch(() => undefined);
  }
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("WorkspaceManager", () => {
  it("uses cwd directly for shared and readonly tasks", async () => {
    const cwd = makeTempDirectory();
    const manager = new WorkspaceManager(cwd, { mode: "shared" });
    managers.push(manager);

    const shared = await manager.acquire({ id: "task-shared", workspace: "shared" });
    expect(shared.path).toBe(cwd);
    expect(shared.managed).toBe(false);
    expect(shared.kind).toBe("cwd");
    await shared.release();
    expect(existsSync(cwd)).toBe(true);

    const readonly = await manager.acquire("task-readonly", { mode: "readonly" });
    expect(readonly.path).toBe(cwd);
    expect(readonly.mode).toBe("readonly");
    await readonly.release();
    expect(existsSync(cwd)).toBe(true);
  });

  it("creates a temporary directory for isolated non-Git projects and removes it", async () => {
    const cwd = makeTempDirectory();
    const tempRoot = join(makeTempDirectory(), "isolated");
    const manager = new WorkspaceManager(cwd, {
      tempRoot,
      root: join(cwd, ".ateam", "worktrees"),
      cleanup: true
    });
    managers.push(manager);

    const lease = await manager.acquire({ id: "task-temp", workspace: "isolated" });
    expect(lease.kind).toBe("temp");
    expect(lease.managed).toBe(true);
    expect(lease.retained).toBe(false);
    expect(lease.path).not.toBe(cwd);
    expect(existsSync(lease.path)).toBe(true);

    writeFileSync(join(lease.path, "work.txt"), "temporary");
    await lease.release();
    expect(existsSync(lease.path)).toBe(false);
  });

  it("retains a managed workspace when cleanup is disabled", async () => {
    const cwd = makeTempDirectory();
    const manager = new WorkspaceManager(cwd, {
      tempRoot: join(makeTempDirectory(), "retained"),
      cleanup: false
    });
    managers.push(manager);

    const lease = await manager.acquire({ id: "task-retained", workspace: "isolated" });
    expect(lease.retained).toBe(true);
    writeFileSync(join(lease.path, "keep.txt"), "retained");
    await lease.release();

    expect(lease.retained).toBe(true);
    expect(existsSync(lease.path)).toBe(true);
    expect(readFileSync(join(lease.path, "keep.txt"), "utf8")).toBe("retained");
    expect(manager.activeWorkspaces).toHaveLength(0);
  });

  it("prefers a Git worktree for isolated Git projects", async () => {
    const root = makeTempDirectory();
    const repo = join(root, "repo");
    const worktrees = join(root, "worktrees");
    const tempRoot = join(root, "tmp");
    mkdirSync(repo);
    writeFileSync(join(repo, "README.md"), "hello\n");

    execFileSync("git", ["init", repo], { stdio: "ignore" });
    execFileSync("git", ["-C", repo, "add", "README.md"]);
    execFileSync(
      "git",
      [
        "-C",
        repo,
        "-c",
        "user.name=ATeam Test",
        "-c",
        "user.email=ateam@example.test",
        "commit",
        "-m",
        "initial"
      ],
      { stdio: "ignore" }
    );

    const manager = new WorkspaceManager(repo, {
      root: worktrees,
      tempRoot,
      cleanup: true
    });
    managers.push(manager);

    const lease = await manager.acquire({ id: "task-git", workspace: "isolated" });
    expect(lease.kind).toBe("git-worktree");
    expect(lease.path).not.toBe(repo);
    expect(readFileSync(join(lease.path, "README.md"), "utf8")).toBe("hello\n");

    await lease.release();
    expect(existsSync(lease.path)).toBe(false);
  });

  it("rejects path traversal and pre-aborted operations", async () => {
    const cwd = makeTempDirectory();
    const manager = new WorkspaceManager(cwd, { tempRoot: join(makeTempDirectory(), "tmp") });
    managers.push(manager);

    await expect(manager.acquire("../escape")).rejects.toThrow("path separators");
    const controller = new AbortController();
    controller.abort(new Error("cancelled by test"));
    await expect(
      manager.acquire("aborted", { signal: controller.signal })
    ).rejects.toThrow("cancelled by test");
  });
});
