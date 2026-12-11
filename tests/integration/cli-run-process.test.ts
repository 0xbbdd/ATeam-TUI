import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  );
});

describe("ateam run", () => {
  it("stays alive through harness shutdown and prints the planner summary", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ateam-cli-run-"));
    tempDirs.push(cwd);
    const tsxCli = resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");
    const fakeAgent = resolve(process.cwd(), "src/testing/fake-acp-agent.ts");
    const cli = resolve(process.cwd(), "src/cli/index.ts");
    await mkdir(join(cwd, ".ateam"), { recursive: true });
    await writeFile(
      join(cwd, ".ateam", "team.yaml"),
      `version: 1
harnesses:
  - id: fake
    name: Fake Team Agent
    command: ${JSON.stringify(process.execPath)}
    args:
      - ${JSON.stringify(tsxCli)}
      - ${JSON.stringify(fakeAgent)}
    env:
      FAKE_ACP_TEAM_MODE: "1"
    roles: [planner, worker, researcher, coder, tester, writer, reviewer, integrator]
planner:
  harness: fake
workers:
  researcher:
    harness: fake
reviewer:
  harness: fake
defaultWorker:
  harness: fake
orchestration:
  maxConcurrency: 1
  maxRetries: 0
  maxNestedDepth: 1
  taskTimeoutSeconds: 30
workspace:
  mode: readonly
  autoMerge: false
  cleanup: true
`,
      "utf8"
    );

    const result = await new Promise<{
      code: number | null;
      stdout: string;
      stderr: string;
    }>((resolvePromise, rejectPromise) => {
      const child = spawn(
        process.execPath,
        [tsxCli, cli, "--cwd", cwd, "run", "finish the CLI run", "--permissions", "allow"],
        { stdio: ["ignore", "pipe", "pipe"] }
      );
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.once("error", rejectPromise);
      child.once("exit", (code) => {
        resolvePromise({ code, stdout, stderr });
      });
    });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Fake team completed the goal.");
    expect(result.stderr).not.toContain("unsettled top-level await");
  }, 20_000);
});
