import { isAbsolute, relative, resolve } from "node:path";
import readline from "node:readline/promises";
import type {
  AcpPermissionHandler,
  AcpPermissionRequest
} from "../acp/permission.js";
import type { PermissionsConfig } from "../config/schema.js";

export type PermissionMode = "ask" | "allow" | "deny" | "safe";

export interface PermissionOptions {
  cwd: string;
  config?: PermissionsConfig;
  ask?: (request: AcpPermissionRequest) => Promise<string>;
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
): "allow" | "deny" | undefined {
  const locations = request.toolCall.locations ?? [];
  if (locations.length === 0) return undefined;
  const paths = locations.map((location) =>
    resolve(options.cwd, String(location.path))
  );
  const denied = options.config?.deniedPaths ?? [];
  if (
    paths.some((path) =>
      denied.some((deniedPath) =>
        isInside(resolve(options.cwd, deniedPath), path)
      )
    )
  ) {
    return "deny";
  }
  const allowed = options.config?.allowedPaths ?? [];
  if (
    allowed.length > 0 &&
    paths.some(
      (path) =>
        !allowed.some((allowedPath) =>
          isInside(resolve(options.cwd, allowedPath), path)
        )
    )
  ) {
    return "deny";
  }
  return undefined;
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel.length === 0 ||
    (!rel.startsWith("..") && !isAbsolute(rel))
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
  const answer = (
    await rl.question("Choose an option (default deny): ")
  ).trim();
  const selected = Number.parseInt(answer, 10);
  if (Number.isInteger(selected) && selected >= 1 && selected <= request.options.length) {
    return request.options[selected - 1]?.optionId ?? "deny";
  }
  return request.options.find((option) => option.kind.startsWith("reject"))?.optionId ??
    "deny";
}
