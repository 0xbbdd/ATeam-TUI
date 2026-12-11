import { spawn } from "node:child_process";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  );
});

describe("CLI entrypoint", () => {
  it("runs when invoked through a package-manager symlink", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ateam-cli-symlink-"));
    tempDirs.push(dir);
    const linkedEntry = join(dir, "ateam.ts");
    await symlink(resolve("src/cli/index.ts"), linkedEntry);
    const tsxCli = resolve("node_modules/tsx/dist/cli.mjs");

    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolvePromise, rejectPromise) => {
        const child = spawn(process.execPath, [tsxCli, linkedEntry, "--version"], {
          cwd: process.cwd(),
          stdio: ["ignore", "pipe", "pipe"]
        });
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
        child.once("exit", (code) => resolvePromise({ code, stdout, stderr }));
      }
    );

    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe("0.6.0");
    expect(result.stderr).toBe("");
  });
});
