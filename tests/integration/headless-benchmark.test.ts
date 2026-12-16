import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessDescriptor } from "../../src/adapters/types.js";
import {
  captureGitState,
  runHeadlessGoal
} from "../../src/cli/headless.js";
import { runCli } from "../../src/cli/main.js";
import {
  JsonlTraceRecorder,
  type JsonlTraceRecord
} from "../../src/cli/trace.js";
import { parseConfig } from "../../src/config/loader.js";
import { stringify as stringifyYaml } from "yaml";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const originalHome = process.env.ATEAM_HOME;

afterEach(async () => {
  process.exitCode = undefined;
  if (originalHome === undefined) delete process.env.ATEAM_HOME;
  else process.env.ATEAM_HOME = originalHome;
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  );
});

async function createTempDir(prefix = "ateam-bench-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function fakeHarnessDescriptor(): HarnessDescriptor {
  const tsxCli = resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");
  const fakeAgent = resolve(process.cwd(), "src/testing/fake-acp-agent.ts");
  return {
    id: "fake",
    name: "Fake benchmark harness",
    command: process.execPath,
    args: [tsxCli, fakeAgent],
    env: { FAKE_ACP_TEAM_MODE: "1" },
    roles: ["planner", "worker", "researcher", "coder", "reviewer"],
    protocol: "acp-v1"
  };
}

describe("headless benchmark mode (ateam run + JSONL trace + git diff capture)", () => {
  it("records incremental JSONL trajectory lines and aggregates metrics", async () => {
    const dir = await createTempDir();
    const tracePath = join(dir, "nested", "trace.jsonl");
    const verboseLines: string[] = [];
    const recorder = new JsonlTraceRecorder({
      tracePath,
      onVerboseLine: (line) => verboseLines.push(line)
    });

    recorder.writeMeta({
      runId: "run-12345678",
      cwd: dir,
      prompt: "Fix bug in parser",
      promptTokensEstimated: 5,
      plannerHarness: "codex",
      workerHarness: "codex",
      reviewerHarness: "codex",
      workspaceMode: "shared",
      permissionPolicy: "allow",
      ephemeral: true,
      timeoutSeconds: 600,
      maxConcurrency: 2,
      maxRetries: 1
    });

    recorder.emit({
      type: "plan.created",
      runId: "run-12345678",
      tasks: [
        {
          id: "t1",
          title: "Fix parser",
          instruction: "Fix off-by-one",
          role: "coder",
          workspace: "isolated",
          dependsOn: [],
          acceptance: ["tests pass"],
          priority: "high"
        }
      ]
    });
    recorder.emit({ type: "task.started", runId: "run-12345678", taskId: "t1", role: "coder" });
    // Duplicate streaming tool.started / tool.finished updates for the same toolCallId must deduplicate
    recorder.emit({ type: "tool.started", runId: "run-12345678", taskId: "t1", toolCallId: "tc1", title: "edit" });
    recorder.emit({ type: "tool.started", runId: "run-12345678", taskId: "t1", toolCallId: "tc1" });
    recorder.emit({ type: "tool.finished", runId: "run-12345678", taskId: "t1", toolCallId: "tc1", status: "completed" });
    recorder.emit({ type: "tool.finished", runId: "run-12345678", taskId: "t1", toolCallId: "tc1", status: "completed" });
    recorder.emit({ type: "task.output", runId: "run-12345678", taskId: "t1", text: "Patched parser.ts cleanly." });
    recorder.emit({
      type: "task.finished",
      runId: "run-12345678",
      taskId: "t1",
      result: {
        taskId: "t1",
        status: "done",
        summary: "Fixed off-by-one bug",
        changedFiles: ["src/parser.ts"],
        artifacts: [],
        tests: [],
        blockers: []
      }
    });
    recorder.emit({
      type: "review.finished",
      runId: "run-12345678",
      taskId: "t1",
      approved: true,
      summary: "LGTM"
    });
    recorder.recordStderr("codex", "debug stderr line\n");

    const summary = recorder.finalize({
      status: "completed",
      exitCode: 0,
      summary: "All tasks completed",
      gitChangedFiles: ["src/parser.ts", "tests/parser.test.ts"],
      gitDiff: "diff --git a/src/parser.ts b/src/parser.ts\n"
    });

    expect(summary.status).toBe("completed");
    expect(summary.exitCode).toBe(0);
    expect(summary.changedFiles).toEqual(["src/parser.ts", "tests/parser.test.ts"]);
    expect(summary.metrics.planTaskCount).toBe(1);
    expect(summary.metrics.tasksCompleted).toBe(1);
    expect(summary.metrics.toolCallsStarted).toBe(1);
    expect(summary.metrics.toolCallsCompleted).toBe(1);
    expect(summary.metrics.reviewsApproved).toBe(1);
    expect(summary.metrics.estimatedOutputTokens).toBeGreaterThan(0);
    expect(verboseLines.length).toBeGreaterThanOrEqual(4);

    const rawLines = (await readFile(tracePath, "utf8")).trim().split("\n");
    const records = rawLines.map((line) => JSON.parse(line) as JsonlTraceRecord);
    expect(records[0]?.kind).toBe("meta");
    expect(records.some((r) => r.kind === "stderr" && r.harnessId === "codex")).toBe(true);
    expect(records.at(-1)?.kind).toBe("result");
  });

  it("captures tracked modifications and untracked new files in unified git diff", async () => {
    const repo = await createTempDir("ateam-git-");
    await execFileAsync("git", ["init"], { cwd: repo });
    await execFileAsync("git", ["config", "user.email", "bench@example.com"], { cwd: repo });
    await execFileAsync("git", ["config", "user.name", "Bench"], { cwd: repo });
    await writeFile(join(repo, "app.txt"), "line1\n", "utf8");
    await execFileAsync("git", ["add", "app.txt"], { cwd: repo });
    await execFileAsync("git", ["commit", "-m", "initial"], { cwd: repo });

    await writeFile(join(repo, "app.txt"), "line1\nline2\n", "utf8");
    await writeFile(join(repo, "new_helper.txt"), "brand new file\n", "utf8");

    const captured = await captureGitState(repo, true);
    expect(captured.isGitRepo).toBe(true);
    expect(captured.changedFiles).toEqual(
      expect.arrayContaining(["app.txt", "new_helper.txt"])
    );
    expect(captured.diff).toContain("a/app.txt");
    expect(captured.diff).toContain("+line2");
    expect(captured.diff).toContain("new_helper.txt");
    expect(captured.diff).toContain("+brand new file");
  });

  it("runs planner -> worker -> reviewer headlessly with JSONL trace and supports --no-reviewer ablation", async () => {
    const cwd = await createTempDir("ateam-headless-run-");
    const traceFull = join(cwd, "full.jsonl");
    const traceNoReviewer = join(cwd, "no-reviewer.jsonl");
    const diffOut = join(cwd, "out.patch");
    const fake = fakeHarnessDescriptor();

    const config = parseConfig({
      planner: { harness: "fake" },
      workers: { researcher: { harness: "fake" }, coder: { harness: "fake" } },
      reviewer: { harness: "fake" },
      defaultWorker: { harness: "fake" },
      orchestration: {
        maxConcurrency: 2,
        maxRetries: 0,
        maxNestedDepth: 1,
        taskTimeoutSeconds: 30
      },
      workspace: { mode: "isolated", autoMerge: false, cleanup: true }
    });

    const full = await runHeadlessGoal({
      prompt: "Inspect repo and summarize",
      cwd,
      configOverride: config,
      customHarnesses: [fake],
      workspaceMode: "shared",
      ephemeral: true,
      tracePath: traceFull,
      diffOutPath: diffOut
    });

    expect(full.status).toBe("completed");
    expect(full.exitCode).toBe(0);
    expect(full.workspaceMode).toBe("shared");
    expect(full.ephemeral).toBe(true);
    expect(full.metrics.planTaskCount).toBeGreaterThanOrEqual(1);
    expect(full.metrics.tasksCompleted).toBeGreaterThanOrEqual(1);
    expect(full.metrics.reviewsTotal).toBeGreaterThanOrEqual(1);

    const traceRecords = (await readFile(traceFull, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as JsonlTraceRecord);
    expect(traceRecords[0]?.kind).toBe("meta");
    expect(traceRecords.at(-1)?.kind).toBe("result");

    // Ablation: disableReviewer skips reviewer stage cleanly
    const ablation = await runHeadlessGoal({
      prompt: "Inspect repo without reviewer",
      cwd,
      configOverride: config,
      customHarnesses: [fake],
      workspaceMode: "shared",
      ephemeral: true,
      disableReviewer: true,
      tracePath: traceNoReviewer
    });

    expect(ablation.status).toBe("completed");
    expect(ablation.reviewerHarness).toBeNull();
    expect(ablation.metrics.reviewsTotal).toBe(0);
  });

  it("executes `ateam run --prompt-file --trace --json` via runCli", async () => {
    const dir = await createTempDir("ateam-cli-run-");
    process.env.ATEAM_HOME = join(dir, "home");
    const fake = fakeHarnessDescriptor();
    const configPath = join(dir, "config.yaml");
    const promptFile = join(dir, "prompt.txt");
    const traceFile = join(dir, "cli-trace.jsonl");

    await writeFile(
      configPath,
      stringifyYaml({
        version: 1,
        harnesses: [fake],
        planner: { harness: "fake" },
        workers: { researcher: { harness: "fake" } },
        reviewer: { harness: "fake" },
        defaultWorker: { harness: "fake" },
        orchestration: {
          maxConcurrency: 2,
          maxRetries: 0,
          maxNestedDepth: 1,
          taskTimeoutSeconds: 30
        }
      }),
      "utf8"
    );
    await writeFile(promptFile, "Verify headless CLI flow", "utf8");

    const chunks: string[] = [];
    const stdout = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: string | Uint8Array) => {
        chunks.push(String(chunk));
        return true;
      });
    try {
      await runCli([
        "node",
        "ateam",
        "run",
        "--cwd",
        dir,
        "--config",
        configPath,
        "--prompt-file",
        promptFile,
        "--trace",
        traceFile,
        "--no-reviewer",
        "--json"
      ]);
    } finally {
      stdout.mockRestore();
    }

    const parsed = JSON.parse(chunks.join("")) as {
      status: string;
      exitCode: number;
      reviewerHarness: string | null;
      tracePath: string;
    };
    expect(parsed.status).toBe("completed");
    expect(parsed.exitCode).toBe(0);
    expect(parsed.reviewerHarness).toBeNull();
    expect(parsed.tracePath).toBe(traceFile);
    expect(process.exitCode).toBe(0);
  });
});
