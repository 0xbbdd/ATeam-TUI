import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { isValidSemver } from "./semver.js";
import { PLUGIN_API_VERSION } from "./types.js";

export interface PluginValidationIssue {
  readonly severity: "error" | "warning";
  readonly code: string;
  readonly message: string;
  readonly file?: string;
}

export interface PluginValidationResult {
  readonly valid: boolean;
  readonly pluginId?: string;
  readonly version?: string;
  readonly issues: readonly PluginValidationIssue[];
}

const SECRET_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
  { name: "OpenAI/Anthropic key", regex: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: "GitHub PAT", regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: "AWS access key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "Private key block", regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ }
];

const SCANNABLE_EXT = /\.(?:m?js|cjs|ts|tsx|json|md|yaml|yml)$/i;

/**
 * Deterministic declarative package contract & hygiene validator for ATeam
 * plugins (MiniMax Code Section 5.2 / 5.4). Verifies manifest schema, semver,
 * API version, entry file existence, and checks for leaked credentials.
 */
export function validatePluginPackage(pluginDir: string): PluginValidationResult {
  const issues: PluginValidationIssue[] = [];
  const manifestPath = join(pluginDir, "plugin.json");

  if (!existsSync(manifestPath)) {
    issues.push({
      severity: "error",
      code: "MISSING_MANIFEST",
      message: "plugin.json is required at the package root.",
      file: "plugin.json"
    });
    return { valid: false, issues };
  }

  let parsed: Record<string, unknown>;
  try {
    const raw = readFileSync(manifestPath, "utf8");
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("plugin.json must be a JSON object");
    }
    parsed = value as Record<string, unknown>;
  } catch (error: unknown) {
    issues.push({
      severity: "error",
      code: "INVALID_MANIFEST_JSON",
      message: `Invalid plugin.json: ${error instanceof Error ? error.message : String(error)}`,
      file: "plugin.json"
    });
    return { valid: false, issues };
  }

  const id = typeof parsed.id === "string" ? parsed.id.trim() : "";
  const version = typeof parsed.version === "string" ? parsed.version.trim() : "";
  const apiVersion = parsed.apiVersion;
  const entry =
    typeof parsed.main === "string" && parsed.main.trim().length > 0
      ? parsed.main.trim()
      : typeof parsed.entry === "string" && parsed.entry.trim().length > 0
        ? parsed.entry.trim()
        : "index.mjs";

  if (id.length === 0 || !/^(?:@[a-z0-9-]+\/)?[a-z0-9][a-z0-9._-]*$/i.test(id)) {
    issues.push({
      severity: "error",
      code: "INVALID_ID",
      message: `Invalid plugin id "${id}". Expected kebab-case or @scope/name.`,
      file: "plugin.json"
    });
  }

  if (!isValidSemver(version)) {
    issues.push({
      severity: "error",
      code: "INVALID_SEMVER",
      message: `Invalid semver version "${version}".`,
      file: "plugin.json"
    });
  }

  if (apiVersion !== PLUGIN_API_VERSION) {
    issues.push({
      severity: "error",
      code: "UNSUPPORTED_API_VERSION",
      message: `Unsupported apiVersion ${String(apiVersion)}; expected ${PLUGIN_API_VERSION}.`,
      file: "plugin.json"
    });
  }

  const resolvedRoot = resolve(pluginDir);
  const entryPath = resolve(resolvedRoot, entry);
  const relEntry = relative(resolvedRoot, entryPath);
  if (
    relEntry === ".." ||
    relEntry.startsWith("../") ||
    relEntry.startsWith("..\\") ||
    isAbsolute(relEntry)
  ) {
    issues.push({
      severity: "error",
      code: "INVALID_ENTRY_PATH",
      message: `Declared entry file "${entry}" escapes plugin directory.`,
      file: entry
    });
  } else if (!existsSync(entryPath)) {
    issues.push({
      severity: "error",
      code: "MISSING_ENTRY",
      message: `Declared entry file "${entry}" does not exist.`,
      file: entry
    });
  }

  // Hygiene scan across package source files for leaked secrets.
  scanDirectoryForSecrets(pluginDir, "", issues);

  const hasErrors = issues.some((issue) => issue.severity === "error");
  return {
    valid: !hasErrors,
    ...(id ? { pluginId: id } : {}),
    ...(version ? { version } : {}),
    issues
  };
}

function scanDirectoryForSecrets(
  rootDir: string,
  relativeDir: string,
  issues: PluginValidationIssue[]
): void {
  const currentDir = relativeDir ? join(rootDir, relativeDir) : rootDir;
  let entries: string[];
  try {
    entries = readdirSync(currentDir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name === "node_modules" || name === ".git") continue;
    const rel = relativeDir ? `${relativeDir}/${name}` : name;
    const full = join(currentDir, name);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      scanDirectoryForSecrets(rootDir, rel, issues);
      continue;
    }
    if (!SCANNABLE_EXT.test(name) || stat.size > 512_000) continue;
    let content: string;
    try {
      content = readFileSync(full, "utf8");
    } catch {
      continue;
    }
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.regex.test(content)) {
        issues.push({
          severity: "error",
          code: "HYGIENE_SECRET_DETECTED",
          message: `Potential hardcoded ${pattern.name} found in ${rel}.`,
          file: rel
        });
      }
    }
  }
}
