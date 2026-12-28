import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { HarnessDescriptor } from "./types.js";

export interface HarnessHealth {
  descriptor: HarnessDescriptor;
  installed: boolean;
  executable?: string;
  error?: string;
}

export function checkHarness(descriptor: HarnessDescriptor): HarnessHealth {
  const executable = resolveExecutable(descriptor.command);
  if (!executable) {
    return {
      descriptor,
      installed: false,
      error: `Executable not found on PATH: ${descriptor.command}`
    };
  }
  return { descriptor, installed: true, executable };
}

export function resolveExecutable(command: string): string | undefined {
  if (isAbsolute(command) || command.includes("/") || command.includes("\\")) {
    return isExecutable(command) ? command : undefined;
  }

  const path = process.env.PATH ?? "";
  const extensions =
    process.platform === "win32"
      ? ["", ...(process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")]
      : [""];

  for (const directory of path.split(delimiter)) {
    if (!directory) continue;
    for (const extension of extensions) {
      const candidate = join(directory, `${command}${extension}`);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return undefined;
}

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
