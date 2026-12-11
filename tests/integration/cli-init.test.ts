import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/main.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  );
});

describe("ateam init", () => {
  it("creates config, prompts and safe gitignore entries", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ateam-cli-init-"));
    tempDirs.push(cwd);

    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await runCli(["node", "ateam", "--cwd", cwd, "init"]);
    } finally {
      stdout.mockRestore();
    }

    const config = await readFile(join(cwd, ".ateam", "team.yaml"), "utf8");
    const planner = await readFile(
      join(cwd, ".ateam", "prompts", "planner.md"),
      "utf8"
    );
    const gitignore = await readFile(join(cwd, ".gitignore"), "utf8");

    expect(config).toContain("planner:");
    expect(planner).toContain("ATeam planner");
    expect(gitignore).toContain(".ateam/state.sqlite");
    expect(gitignore).toContain(".ateam/workspaces/");
  });
});
