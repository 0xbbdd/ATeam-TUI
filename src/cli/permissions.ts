import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import readline from "node:readline/promises";
import type {
  AcpPermissionHandler,
  AcpPermissionRequest,
  PermissionDecision
} from "../acp/permission.js";
import type { PermissionsConfig } from "../config/schema.js";

export type PermissionMode = "ask" | "allow" | "deny" | "safe";

export interface PermissionOptions {
  cwd: string;
  config?: PermissionsConfig;
  ask?: (request: AcpPermissionRequest) => Promise<PermissionDecision>;
}

export function createPermissionHandler(
  mode: PermissionMode,
  options: PermissionOptions
): AcpPermissionHandler {
  return async (request) => {
    const pathDecision = evaluatePaths(request, options);
    if (pathDecision !== undefined) return pathDecision;

    if (mode === "allow") return "allow";
    if (mode === "deny") return "deny";
    if (mode === "safe") {
      return isReadOnly(request) ? "allow" : "deny";
    }
    if (options.config?.autoApproveReadOnly !== false && isReadOnly(request)) {
      return "allow";
    }
    return (options.ask ?? askPermission)(request);
  };
}

export function permissionModeFromConfig(
  config: PermissionsConfig | undefined
): PermissionMode {
  switch (config?.defaultPolicy) {
    case "safe":
      return "safe";
    case "deny":
      return "deny";
    case "allow":
      return "allow";
    default:
      return "ask";
  }
}

function isReadOnly(request: AcpPermissionRequest): boolean {
  return request.toolCall.kind === "read" || request.toolCall.kind === "search";
}

function evaluatePaths(
  request: AcpPermissionRequest,
  options: PermissionOptions
): "deny" | undefined {
  const locations = request.toolCall.locations ?? [];
  const allowed = options.config?.allowedPaths ?? [];
  const denied = options.config?.deniedPaths ?? [];
  if (locations.length === 0) {
    // A path allow-list cannot be enforced when the harness does not report
    // locations. Fail closed rather than auto-approving an unknown read.
    return allowed.length > 0 ? "deny" : undefined;
  }

  const paths = locations.map((location) =>
    canonicalizePath(options.cwd, String(location.path))
  );
  if (
    paths.some((path) =>
      denied.some((deniedPath) =>
        isInside(
          canonicalizePath(options.cwd, deniedPath),
          path
        )
      )
    )
  ) {
    return "deny";
  }
  if (
    allowed.length > 0 &&
    paths.some(
      (path) =>
        !allowed.some((allowedPath) =>
          isInside(
            canonicalizePath(options.cwd, allowedPath),
            path
          )
        )
    )
  ) {
    return "deny";
  }
  return undefined;
}

function canonicalizePath(cwd: string, path: string, depth = 0): string {
  const absolute = resolve(cwd, path);
  if (depth > 20) return absolute;

  try {
    return realpathSync.native(absolute);
  } catch {
    // Handle dangling symlinks and non-existent paths safely without bypassing path guards.
  }

  try {
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(absolute);
      return canonicalizePath(dirname(absolute), target, depth + 1);
    }
  } catch {
    // Path itself does not exist; walk ancestors.
  }

  const suffix: string[] = [];
  let current = absolute;
  while (dirname(current) !== current) {
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) {
        const target = readlinkSync(current);
        const resolvedBase = canonicalizePath(dirname(current), target, depth + 1);
        return join(resolvedBase, ...suffix);
      }
      return join(realpathSync.native(current), ...suffix);
    } catch {
      suffix.unshift(basename(current));
      current = dirname(current);
    }
  }
  try {
    return join(realpathSync.native(current), ...suffix);
  } catch {
    return absolute;
  }
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel.length === 0 ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

async function askPermission(request: AcpPermissionRequest): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr
  });
  try {
    return await promptForPermission(request, rl);
  } finally {
    rl.close();
  }
}

export async function promptForPermission(
  request: AcpPermissionRequest,
  rl: readline.Interface
): Promise<string> {
  process.stderr.write(
      `\nPermission requested: ${request.toolCall.title ?? "tool call"}` +
      `${request.toolCall.kind ? ` (${request.toolCall.kind})` : ""}\n`
  );
  request.options.forEach((option, index) => {
    process.stderr.write(`  ${index + 1}. ${option.name} [${option.kind}]\n`);
  });
  let answer: string;
  try {
    answer = (
      await rl.question(
        "Choose an option (default deny): ",
        request.signal ? { signal: request.signal } : {}
      )
    ).trim();
  } catch {
    if (request.signal?.aborted) {
      return "cancelled";
    }
    answer = "";
  }
  const selected = Number.parseInt(answer, 10);
  if (Number.isInteger(selected) && selected >= 1 && selected <= request.options.length) {
    return request.options[selected - 1]?.optionId ?? "deny";
  }
  return request.options.find((option) => option.kind.startsWith("reject"))?.optionId ??
    "deny";
}
