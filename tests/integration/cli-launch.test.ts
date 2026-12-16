import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/main.js";

const tempDirs: string[] = [];
const originalHome = process.env.ATEAM_HOME;

afterEach(async () => {
  if (originalHome === undefined) delete process.env.ATEAM_HOME;
  else process.env.ATEAM_HOME = originalHome;
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  );
});

describe("ateam launcher", () => {
  it("creates the home config and reports non-TTY mode without subcommands", async () => {
    const home = await mkdtemp(join(tmpdir(), "ateam-launch-"));
    tempDirs.push(home);
    process.env.ATEAM_HOME = home;
    const chunks: string[] = [];
    const stdout = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: string | Uint8Array) => {
        chunks.push(String(chunk));
        return true;
      });
    try {
      await runCli(["node", "ateam", "--cwd", process.cwd()]);
    } finally {
      stdout.mockRestore();
    }

    expect(chunks.join("")).toContain("requires an interactive terminal");
    const raw = await readFile(join(home, "config.yaml"), "utf8");
    expect(raw).toContain("harness: agy");
    expect(raw).toContain("harness: codex");
  });

  it("exposes launcher flags and plugin management only", async () => {
    const tsxCli = resolve("node_modules/tsx/dist/cli.mjs");
    const cli = resolve("src/cli/index.ts");
    const output = await new Promise<string>((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, [tsxCli, cli, "--help"], {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.once("error", rejectPromise);
      child.once("exit", () => resolvePromise(stdout));
    });
    expect(output).toContain("--cwd <path>");
    expect(output).toContain("--config <path>");
    expect(output).toContain("plugin");
    expect(output).toContain("run");
    expect(output).not.toContain("ateam init");
    for (const removed of ["chat", "acp", "agent", "team", "runs", "task"]) {
      expect(output).not.toMatch(new RegExp(`^  ${removed}\\b`, "m"));
    }
  });
});
