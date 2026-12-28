import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { HarnessDescriptor } from "./types.js";

const execFileAsync = promisify(execFile);

export interface HarnessInstallResult {
  id: string;
  command: string;
  stdout: string;
  stderr: string;
}

export async function installHarness(
  descriptor: HarnessDescriptor
): Promise<HarnessInstallResult> {
  return runHarnessCommand(descriptor, "install");
}

export async function updateHarness(
  descriptor: HarnessDescriptor
): Promise<HarnessInstallResult> {
  return runHarnessCommand(descriptor, "update");
}

async function runHarnessCommand(
  descriptor: HarnessDescriptor,
  action: "install" | "update"
): Promise<HarnessInstallResult> {
  const spec = descriptor[action];
  if (!spec) {
    throw new Error(
      `Harness "${descriptor.id}" does not provide an ${action} command`
    );
  }
  const { command, args } = spec;
  try {
    const result = await execFileAsync(command, args, {
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
      timeout: 10 * 60_000,
      env: process.env,
      shell: process.platform === "win32"
    });
    return {
      id: descriptor.id,
      command: [command, ...args].join(" "),
      stdout: result.stdout,
      stderr: result.stderr
    };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : String(error);
    throw new Error(
      `Failed to ${action} ${descriptor.name}: ${message}`,
      { cause: error }
    );
  }
}
