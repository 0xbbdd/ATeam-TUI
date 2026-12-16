#!/usr/bin/env node
import { appendFileSync, mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ateamHome } from "../config/home.js";
import { runCli } from "./main.js";

export * from "./events.js";
export * from "./headless.js";
export * from "./main.js";
export * from "./permissions.js";
export * from "./trace.js";

if (isMainModule()) {
  runCli().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    const reportPath = writeCrashReport(error);
    process.stderr.write(
      `ateam: ${message}${reportPath ? `\nCrash report: ${reportPath}` : ""}\n`
    );
    process.exitCode = 1;
  });
}

function writeCrashReport(error: unknown): string | null {
  try {
    const logDir = join(ateamHome(), "logs");
    const logPath = join(logDir, "crash.log");
    mkdirSync(logDir, { recursive: true });
    const stack = error instanceof Error ? (error.stack ?? error.message) : String(error);
    appendFileSync(
      logPath,
      `\n[${new Date().toISOString()}] ateam crash\n${stack}\n`,
      "utf8"
    );
    return logPath;
  } catch {
    return null;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return (
      realpathSync(resolve(entry)) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}
