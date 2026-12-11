#!/usr/bin/env node
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runCli } from "./main.js";

export * from "./events.js";
export * from "./main.js";
export * from "./permissions.js";

if (isMainModule()) {
  runCli().catch((error: unknown) => {
    process.stderr.write(
      `ateam: ${error instanceof Error ? error.message : String(error)}\n`
    );
    process.exitCode = 1;
  });
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && pathToFileURL(resolve(entry)).href === import.meta.url;
}
