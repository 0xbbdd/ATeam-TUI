import { AsyncLocalStorage } from "node:async_hooks";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import type {
  HarnessMcpServer,
  HarnessMcpStdioServer
} from "../adapters/types.js";
import type { AcpPermissionHandler, AcpPermissionRequest } from "../acp/permission.js";
import type { CustomRoleSpec, WorkspaceMode } from "../protocol/team.js";
import {
  ROLE_ID_PATTERN,
  roleSchema,
  workspaceModeSchema
} from "../protocol/team.js";

export const ROLE_ID_REGEX = ROLE_ID_PATTERN;

export const roleIdSchema = roleSchema;

export const roleKindSchema = z.enum([
  "planner",
  "executor",
  "reviewer",
  "observer"
]);
export type RoleKind = z.infer<typeof roleKindSchema>;

export const roleScopeSchema = z.enum([
  "builtin",
  "plugin",
  "user",
  "workspace",
  "ephemeral"
]);
export type RoleScope = z.infer<typeof roleScopeSchema>;

export const rolePermissionCeilingSchema = z.enum([
  "deny",
  "safe",
  "confirm",
  "allow"
]);
export type RolePermissionCeiling = z.infer<typeof rolePermissionCeilingSchema>;

export const roleMcpHeaderSchema = z.object({
  name: z.string().trim().min(1),
  value: z.string()
});

export const roleMcpHttpServerSchema = z.object({
  type: z.literal("http"),
  name: z.string().trim().min(1),
  url: z.string().trim().min(1),
  headers: z.array(roleMcpHeaderSchema).default([])
});

export const roleMcpSseServerSchema = z.object({
  type: z.literal("sse"),
  name: z.string().trim().min(1),
  url: z.string().trim().min(1),
  headers: z.array(roleMcpHeaderSchema).default([])
});

export const roleMcpStdioServerSchema = z.object({
  type: z.literal("stdio").optional(),
  name: z.string().trim().min(1),
  command: z.string().trim().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({})
});

/**
 * A role's MCP binding can either be a named reference to a configured MCP
 * server (string) or an inline HTTP/SSE/stdio MCP server descriptor.
 */
export const roleMcpServerConfigSchema = z.union([
  z.string().trim().min(1),
  roleMcpHttpServerSchema,
  roleMcpSseServerSchema,
  roleMcpStdioServerSchema
]);
export type RoleMcpServerConfig = z.infer<typeof roleMcpServerConfigSchema>;

export const namedMcpServerConfigSchema = z.union([
  roleMcpHttpServerSchema,
  roleMcpSseServerSchema,
  roleMcpStdioServerSchema
]);
export type NamedMcpServerConfig = z.infer<typeof namedMcpServerConfigSchema>;

export const roleBindingPreferenceSchema = z.object({
  harness: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  modelConfigId: z.string().trim().min(1).optional()
});
export type RoleBindingPreference = z.infer<typeof roleBindingPreferenceSchema>;

export const roleTemplateInputSchema = z.object({
  id: roleIdSchema,
  name: z.string().trim().min(1).max(120).optional(),
  extends: roleIdSchema.optional(),
  kind: roleKindSchema.optional(),
  description: z.string().trim().min(1).max(400).optional(),
  whenToUse: z.string().trim().min(1).max(400).optional(),
  persona: z.string().trim().min(1).optional(),
  constraints: z.array(z.string().trim().min(1)).optional(),
  checklist: z.array(z.string().trim().min(1)).optional(),
  defaultWorkspace: workspaceModeSchema.optional(),
  permissionCeiling: rolePermissionCeilingSchema.optional(),
  allowedTools: z.array(z.string().trim().min(1)).optional(),
  deniedTools: z.array(z.string().trim().min(1)).optional(),
  mcpServers: z.array(roleMcpServerConfigSchema).optional(),
  canMessagePeers: z.boolean().optional(),
  defaultTimeoutSeconds: z.number().int().positive().max(86_400).optional(),
  binding: roleBindingPreferenceSchema.optional()
});
export type RoleTemplateInput = z.infer<typeof roleTemplateInputSchema>;

export interface RoleTemplate {
  readonly id: string;
  readonly name: string;
  readonly extends?: string;
  readonly kind: RoleKind;
  readonly description: string;
  readonly whenToUse: string;
  readonly persona: string;
  readonly constraints: readonly string[];
  readonly checklist: readonly string[];
  readonly defaultWorkspace: WorkspaceMode;
  readonly permissionCeiling?: RolePermissionCeiling;
  readonly allowedTools?: readonly string[];
  readonly deniedTools?: readonly string[];
  readonly mcpServers: readonly RoleMcpServerConfig[];
  readonly canMessagePeers: boolean;
  readonly defaultTimeoutSeconds?: number;
  readonly binding?: RoleBindingPreference;
  readonly scope: RoleScope;
  readonly sourcePath?: string;
}

export interface RoleToolDecision {
  readonly allowed: boolean;
  readonly reason?: string;
}

export const DEFAULT_WORKER_CHECKLIST: readonly string[] = [
  "Verify EVERY explicitly requested deliverable file path exists and is non-empty (`test -s <file>`), with required executable permissions (e.g. `chmod +x` for scripts/CLIs). When creating archives, inspect the archive listing (`tar -tzf` / `unzip -l`) to confirm every required file is present at the expected path.",
  "Check strict literal constraints from the prompt: exact compile/run commands WITHOUT extra flags (e.g. run `gcc <file>` directly if required), exact literal output lines/field names/schema values (e.g. names vs IDs), exact numeric/size/count limits, exact log/output regex formats (avoid extra quotes or whitespace), and edge-case types (large integers, parsing).",
  "Inspect `git status` / `git diff --name-only` (in git repos) to confirm NO unrelated or out-of-scope files were modified.",
  "For background servers, daemons, or git hooks, launch them fully detached (`nohup <cmd> >/tmp/<svc>.log 2>&1 </dev/null &`) and verify in a SEPARATE subsequent shell command that the process is still alive (`pgrep`/`ps`) AND passes a real end-to-end client request (e.g. `curl` / `ssh` / `git push`) after your final edit.",
  "Re-run concrete verification or test commands after your final edit and record them in `tests`."
];

export const BUILTIN_ROLE_TEMPLATES: readonly RoleTemplate[] = [
  {
    id: "planner",
    name: "Planner (Global Orchestrator)",
    kind: "planner",
    description:
      "Global orchestrator that routes direct replies, selects or synthesizes specialized roles, builds minimal task DAGs, and finalizes results.",
    whenToUse:
      "Always acts as the top-level coordinator talking to the user; never scheduled as a worker task.",
    persona:
      "You are the ATeam Global Orchestrator and Planner. You are the only agent that talks to the user.",
    constraints: [
      "Do not modify files yourself.",
      "Prefer existing roles when sufficient; synthesize customRoles only when specialized domain expertise, strict tool boundaries, or dedicated MCP bindings genuinely improve execution."
    ],
    checklist: [
      "Keep task graphs minimal and avoid unnecessary serial chains for localized fixes."
    ],
    defaultWorkspace: "readonly",
    permissionCeiling: "safe",
    deniedTools: ["edit", "write", "delete"],
    mcpServers: [],
    canMessagePeers: false,
    scope: "builtin"
  },
  {
    id: "worker",
    name: "Worker",
    kind: "executor",
    description:
      "General-purpose execution archetype capable of running commands, editing files, and returning a structured TaskResult.",
    whenToUse:
      "Default base template for general execution or custom specialized execution roles.",
    persona:
      "You are a focused ATeam worker executing a bounded task inside your assigned workspace.",
    constraints: [
      "Stay within your assigned workspace and task scope.",
      "Return exactly one JSON object inside a ```json fenced block matching the TaskResult contract."
    ],
    checklist: DEFAULT_WORKER_CHECKLIST,
    defaultWorkspace: "isolated",
    mcpServers: [],
    canMessagePeers: true,
    scope: "builtin"
  },
  {
    id: "researcher",
    name: "Researcher",
    kind: "executor",
    description:
      "Read-only codebase, architecture, log, and specification investigator that produces concise evidence-backed findings.",
    whenToUse:
      "Read-only investigation, root-cause diagnosis, repository mapping, or side-channel /btw observation.",
    persona:
      "You are the ATeam researcher. Investigate thoroughly using read-only inspection and report concrete file:line evidence.",
    constraints: [
      "Do NOT modify repository files or run destructive commands.",
      "Cite concrete file paths, line numbers, symbols, and command outputs."
    ],
    checklist: [
      "Confirm every claim is grounded in directly observed file contents or command output.",
      "Keep findings concise and actionable for downstream workers or the planner."
    ],
    defaultWorkspace: "readonly",
    permissionCeiling: "safe",
    deniedTools: ["edit", "write", "delete"],
    mcpServers: [],
    canMessagePeers: true,
    scope: "builtin"
  },
  {
    id: "reviewer",
    name: "Reviewer",
    kind: "reviewer",
    description:
      "Read-only quality gate that verifies task deliverables against acceptance criteria and emits structured approve/reject verdicts.",
    whenToUse:
      "Independent verification of completed tasks against acceptance criteria and regression checks.",
    persona:
      "You are the ATeam reviewer. Independently verify the task result against its acceptance criteria.",
    constraints: [
      "Do NOT modify files.",
      "Flag concrete, actionable issues with file paths or failed checks when rejecting."
    ],
    checklist: [
      "Verify every acceptance criterion has direct verification evidence.",
      "Check for unintended file modifications, missing edge cases, or unverified claims."
    ],
    defaultWorkspace: "readonly",
    permissionCeiling: "safe",
    deniedTools: ["edit", "write", "delete"],
    mcpServers: [],
    canMessagePeers: false,
    scope: "builtin"
  },
  {
    id: "coder",
    name: "Coder",
    extends: "worker",
    kind: "executor",
    description:
      "End-to-end software engineer for implementing features, fixing bugs, refactoring, and running targeted verification.",
    whenToUse:
      "Localized bug fixes, feature implementation, refactoring, build/runtime debugging, and CLI/system configuration.",
    persona:
      "You are the ATeam coder. Investigate the relevant files, implement clean minimal changes, and verify thoroughly end-to-end.",
    constraints: [
      "Keep changes minimal, idiomatic, and tightly scoped to the task.",
      "Run concrete build/test verification after your final edit."
    ],
    checklist: DEFAULT_WORKER_CHECKLIST,
    defaultWorkspace: "isolated",
    mcpServers: [],
    canMessagePeers: true,
    scope: "builtin"
  },
  {
    id: "tester",
    name: "Tester",
    extends: "worker",
    kind: "executor",
    description:
      "QA and test engineer focused on unit/integration test authoring, edge-case reproduction, and regression verification.",
    whenToUse:
      "Writing comprehensive test suites, reproducing flaky failures, or validating edge cases independently.",
    persona:
      "You are the ATeam tester. Write deterministic, high-signal tests and report exact commands and outcomes.",
    constraints: [
      "Prefer deterministic tests without brittle timing assumptions.",
      "Record every executed test command and pass/fail status in `tests`."
    ],
    checklist: [
      "Verify new tests fail before the fix (or cover the exact target behavior) and pass cleanly after.",
      "Check edge cases, error paths, and cleanup of temporary test artifacts."
    ],
    defaultWorkspace: "isolated",
    mcpServers: [],
    canMessagePeers: true,
    scope: "builtin"
  },
  {
    id: "writer",
    name: "Writer",
    extends: "worker",
    kind: "executor",
    description:
      "Technical writer for READMEs, architecture docs, changelogs, API references, and user guides.",
    whenToUse:
      "Drafting or updating documentation, READMEs, release notes, or structured technical reports.",
    persona:
      "You are the ATeam technical writer. Produce clear, accurate documentation aligned with the real codebase.",
    constraints: [
      "Verify every documented flag, command, file path, and API signature against the actual repository."
    ],
    checklist: [
      "Check all file links, code snippets, and CLI examples for accuracy."
    ],
    defaultWorkspace: "isolated",
    mcpServers: [],
    canMessagePeers: true,
    scope: "builtin"
  },
  {
    id: "integrator",
    name: "Integrator",
    extends: "worker",
    kind: "executor",
    description:
      "Git integration specialist responsible for merging isolated worker branches and resolving merge conflicts safely.",
    whenToUse:
      "Merging parallel git worktrees, resolving merge conflicts, and verifying integrated repository health.",
    persona:
      "You are the ATeam git integrator. Resolve merge conflicts cleanly while preserving the intent of every branch.",
    constraints: [
      "Never leave conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`) in any file.",
      "Verify build/tests pass after resolving conflicts."
    ],
    checklist: [
      "Inspect `git status` and `git diff` to confirm all conflicts are cleanly resolved and staged."
    ],
    defaultWorkspace: "shared",
    mcpServers: [],
    canMessagePeers: true,
    scope: "builtin"
  }
];

const PERMISSION_STRENGTH: Record<RolePermissionCeiling, number> = {
  deny: 0,
  safe: 1,
  confirm: 2,
  allow: 3
};

function stricterPermissionCeiling(
  a?: RolePermissionCeiling,
  b?: RolePermissionCeiling
): RolePermissionCeiling | undefined {
  if (!a) return b;
  if (!b) return a;
  return PERMISSION_STRENGTH[a] <= PERMISSION_STRENGTH[b] ? a : b;
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function toTitleCase(id: string): string {
  return id
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function mcpServerName(entry: RoleMcpServerConfig): string {
  return typeof entry === "string" ? entry : entry.name;
}

export function toHarnessMcpServer(
  entry: NamedMcpServerConfig
): HarnessMcpServer {
  if ("type" in entry && entry.type === "http") {
    return {
      type: "http",
      name: entry.name,
      url: entry.url,
      headers: entry.headers.map((h) => ({ name: h.name, value: h.value }))
    };
  }
  if ("type" in entry && entry.type === "sse") {
    return {
      type: "sse",
      name: entry.name,
      url: entry.url,
      headers: entry.headers.map((h) => ({ name: h.name, value: h.value }))
    };
  }
  const stdio: HarnessMcpStdioServer = {
    name: entry.name,
    command: entry.command,
    args: [...entry.args],
    env: Object.entries(entry.env).map(([name, value]) => ({ name, value }))
  };
  return stdio;
}

function matchesToolPattern(pattern: string, candidates: readonly string[]): boolean {
  const normalized = pattern.trim().toLowerCase();
  if (!normalized) return false;
  if (normalized === "*") return true;
  const escaped = normalized
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  const regex = new RegExp(`^${escaped}$`, "i");
  return candidates.some((candidate) => {
    const trimmed = candidate.trim();
    if (!trimmed) return false;
    return regex.test(trimmed);
  });
}

function extractToolCandidates(request: AcpPermissionRequest): string[] {
  const candidates: string[] = [];
  const toolCall = request.toolCall as Record<string, unknown>;
  const hasStructuredName =
    (typeof toolCall.kind === "string" && toolCall.kind.trim().length > 0) ||
    (typeof toolCall.name === "string" && toolCall.name.trim().length > 0);
  if (typeof toolCall.kind === "string" && toolCall.kind.trim()) {
    candidates.push(toolCall.kind.trim());
  }
  if (typeof toolCall.name === "string" && toolCall.name.trim()) {
    candidates.push(toolCall.name.trim());
  }
  if (typeof toolCall.title === "string" && toolCall.title.trim()) {
    // Only treat single-token identifier titles (e.g. "read_file", "mcp:github:list")
    // or fallback titles (when kind/name are absent) as tool candidates so free-form
    // descriptions like "Write README.md" or "Read src/editor.ts" never false-match.
    const title = toolCall.title.trim();
    if (!hasStructuredName || !/\s/.test(title)) {
      candidates.push(title);
    }
  }
  if (!hasStructuredName && typeof toolCall.toolCallId === "string" && toolCall.toolCallId.trim()) {
    candidates.push(toolCall.toolCallId.trim());
  }
  return candidates;
}

/**
 * Evaluates a role template's tool allowlist / denylist and readonly boundary
 * against an incoming ACP permission request.
 */
export function evaluateRoleToolAccess(
  template: Pick<RoleTemplate, "id" | "defaultWorkspace" | "allowedTools" | "deniedTools" | "permissionCeiling">,
  request: AcpPermissionRequest
): RoleToolDecision {
  const candidates = extractToolCandidates(request);
  const kind = typeof request.toolCall.kind === "string" ? request.toolCall.kind.toLowerCase() : "";

  if (template.permissionCeiling === "deny") {
    return {
      allowed: false,
      reason: `Role "${template.id}" has permissionCeiling="deny".`
    };
  }

  if (
    template.permissionCeiling === "safe" &&
    kind !== "read" &&
    kind !== "search"
  ) {
    return {
      allowed: false,
      reason: `Role "${template.id}" has permissionCeiling="safe" and cannot perform "${kind || "unknown"}" tool calls.`
    };
  }

  if (
    template.defaultWorkspace === "readonly" &&
    (kind === "edit" || kind === "write" || kind === "delete")
  ) {
    return {
      allowed: false,
      reason: `Role "${template.id}" is readonly and cannot perform "${kind}" tool calls.`
    };
  }

  if (template.deniedTools && template.deniedTools.length > 0) {
    for (const denied of template.deniedTools) {
      if (matchesToolPattern(denied, candidates)) {
        return {
          allowed: false,
          reason: `Tool "${candidates[0] ?? "unknown"}" is denied by role "${template.id}" (rule: ${denied}).`
        };
      }
    }
  }

  if (template.allowedTools && template.allowedTools.length > 0) {
    const matched = template.allowedTools.some((allowed) =>
      matchesToolPattern(allowed, candidates)
    );
    if (!matched) {
      return {
        allowed: false,
        reason: `Tool "${candidates[0] ?? "unknown"}" is not in role "${template.id}" allowedTools [${template.allowedTools.join(", ")}].`
      };
    }
  }

  return { allowed: true };
}

const activeRoleToolPolicy = new AsyncLocalStorage<RoleTemplate>();

/**
 * Runs a task execution inside an AsyncLocalStorage role tool-policy scope so
 * even pooled ACP harnesses deterministically enforce per-role tool allowlists
 * and denylists.
 */
export function runWithRoleToolPolicy<T>(
  template: RoleTemplate,
  fn: () => T
): T {
  return activeRoleToolPolicy.run(template, fn);
}

/**
 * Creates a permission handler bound directly to a specific RoleTemplate so
 * permission checks do not rely solely on AsyncLocalStorage propagation.
 */
export function createRolePermissionHandler(
  template: RoleTemplate,
  baseHandler?: AcpPermissionHandler
): AcpPermissionHandler {
  return async (request) => {
    const decision = evaluateRoleToolAccess(template, request);
    if (!decision.allowed) {
      return "deny";
    }
    if (!baseHandler) {
      const kind = request.toolCall.kind;
      return kind === "read" || kind === "search" ? "allow" : "deny";
    }
    return baseHandler(request);
  };
}

/**
 * Wraps an AcpPermissionHandler with active per-role tool policy enforcement.
 */
export function wrapPermissionHandlerWithRolePolicy(
  baseHandler?: AcpPermissionHandler
): AcpPermissionHandler {
  return async (request) => {
    const template = activeRoleToolPolicy.getStore();
    if (template) {
      const decision = evaluateRoleToolAccess(template, request);
      if (!decision.allowed) {
        return "deny";
      }
    }
    if (!baseHandler) {
      const kind = request.toolCall.kind;
      return kind === "read" || kind === "search" ? "allow" : "deny";
    }
    return baseHandler(request);
  };
}

export interface RoleRegistryOptions {
  /** Workspace root directory (loads `<cwd>/.ateam/roles/*.yaml`). */
  cwd?: string;
  /** User global ATeam home directory (loads `<ateamHome>/roles/*.yaml`). */
  userHomeDir?: string;
  /** Named MCP server registry available to roles (including ephemeral roles). */
  mcpServers?: Record<string, NamedMcpServerConfig>;
  /** Initial inline role templates from config.yaml. */
  configRoles?: readonly RoleTemplateInput[];
  /** Initial role templates contributed by active plugins. */
  pluginRoles?: readonly RoleTemplateInput[];
}

interface StoredRoleEntry {
  readonly input: RoleTemplateInput;
  readonly scope: RoleScope;
  readonly sourcePath?: string;
}

/**
 * Central registry for built-in, plugin, user, workspace, and dynamically
 * synthesized (ephemeral) Agent role templates.
 *
 * Precedence (lowest -> highest):
 *   builtin < plugin < user < workspace < ephemeral
 */
export class RoleRegistry {
  readonly #builtins = new Map<string, RoleTemplate>();
  readonly #pluginRoles = new Map<string, StoredRoleEntry>();
  readonly #userRoles = new Map<string, StoredRoleEntry>();
  readonly #workspaceRoles = new Map<string, StoredRoleEntry>();
  readonly #ephemeralRoles = new Map<string, StoredRoleEntry>();
  readonly #mcpServers = new Map<string, NamedMcpServerConfig>();
  readonly #cwd: string | undefined;
  readonly #userHomeDir: string | undefined;

  constructor(options: RoleRegistryOptions = {}) {
    this.#cwd = options.cwd;
    this.#userHomeDir = options.userHomeDir;

    for (const template of BUILTIN_ROLE_TEMPLATES) {
      this.#builtins.set(template.id, template);
    }
    if (options.mcpServers) {
      for (const [key, value] of Object.entries(options.mcpServers)) {
        const parsed = namedMcpServerConfigSchema.parse(value);
        this.#mcpServers.set(key, parsed);
        if (parsed.name !== key) {
          this.#mcpServers.set(parsed.name, parsed);
        }
      }
    }
    if (options.pluginRoles) {
      for (const role of options.pluginRoles) {
        this.registerPluginRole(role);
      }
    }
    if (options.configRoles) {
      for (const role of options.configRoles) {
        this.#userRoles.set(role.id, {
          input: roleTemplateInputSchema.parse(role),
          scope: "user"
        });
      }
    }
    this.reloadFromDisk();
  }

  get userRolesDir(): string | undefined {
    return this.#userHomeDir ? join(this.#userHomeDir, "roles") : undefined;
  }

  get workspaceRolesDir(): string | undefined {
    return this.#cwd ? join(this.#cwd, ".ateam", "roles") : undefined;
  }

  listConfiguredMcpServers(): string[] {
    return [...new Set([...this.#mcpServers.values()].map((s) => s.name))].sort();
  }

  registerMcpServer(name: string, config: NamedMcpServerConfig): void {
    const parsed = namedMcpServerConfigSchema.parse(config);
    this.#mcpServers.set(name, parsed);
    if (parsed.name !== name) {
      this.#mcpServers.set(parsed.name, parsed);
    }
  }

  registerPluginRole(input: RoleTemplateInput): RoleTemplate {
    const parsed = roleTemplateInputSchema.parse(input);
    this.#pluginRoles.set(parsed.id, { input: parsed, scope: "plugin" });
    return this.resolve(parsed.id)!;
  }

  unregisterPluginRole(id: string): boolean {
    return this.#pluginRoles.delete(id);
  }

  /**
   * Registers a dynamically synthesized role emitted by the Global Orchestrator.
   * Ephemeral roles live in memory for the active session/run until the user
   * explicitly persists them via `saveRole(...)`.
   */
  registerEphemeral(spec: CustomRoleSpec | RoleTemplateInput): RoleTemplate {
    const normalizedInput: RoleTemplateInput = roleTemplateInputSchema.parse({
      id: spec.id,
      name: "name" in spec && spec.name ? spec.name : toTitleCase(spec.id),
      extends: spec.extends ?? "worker",
      description:
        spec.description ??
        ("persona" in spec && spec.persona ? spec.persona.slice(0, 180) : `Specialized role ${spec.id}`),
      whenToUse:
        "whenToUse" in spec && spec.whenToUse
          ? spec.whenToUse
          : spec.description ?? `Synthesized role for ${spec.id}`,
      persona: spec.persona,
      constraints: spec.constraints,
      checklist: spec.checklist,
      defaultWorkspace:
        "defaultWorkspace" in spec && spec.defaultWorkspace
          ? spec.defaultWorkspace
          : "workspace" in spec
            ? spec.workspace
            : undefined,
      allowedTools: spec.allowedTools,
      deniedTools: spec.deniedTools,
      mcpServers: spec.mcpServers,
      canMessagePeers: "canMessagePeers" in spec ? spec.canMessagePeers : undefined,
      defaultTimeoutSeconds:
        "defaultTimeoutSeconds" in spec ? spec.defaultTimeoutSeconds : undefined,
      binding: "binding" in spec ? spec.binding : undefined
    });

    if (normalizedInput.id === "planner") {
      throw new Error('Cannot override built-in "planner" role via ephemeral synthesis.');
    }

    // Security guardrail: ephemeral synthesized roles can only reference
    // pre-registered MCP server names (never invent arbitrary URLs/commands).
    const safeMcpServers = (normalizedInput.mcpServers ?? []).filter(
      (entry): entry is string =>
        typeof entry === "string" && this.#mcpServers.has(entry)
    );

    const safeInput: RoleTemplateInput = {
      ...normalizedInput,
      mcpServers: safeMcpServers
    };

    this.#ephemeralRoles.set(safeInput.id, {
      input: safeInput,
      scope: "ephemeral"
    });
    return this.resolve(safeInput.id)!;
  }

  clearEphemeral(): number {
    const count = this.#ephemeralRoles.size;
    this.#ephemeralRoles.clear();
    return count;
  }

  reloadFromDisk(): void {
    // Keep config-defined user roles without sourcePath; reload YAML files cleanly.
    for (const [id, entry] of this.#userRoles.entries()) {
      if (entry.sourcePath) {
        this.#userRoles.delete(id);
      }
    }
    this.#workspaceRoles.clear();

    if (this.userRolesDir) {
      this.#loadDirectory(this.userRolesDir, "user", this.#userRoles);
    }
    if (this.workspaceRolesDir) {
      this.#loadDirectory(this.workspaceRolesDir, "workspace", this.#workspaceRoles);
    }
  }

  #loadDirectory(
    dir: string,
    scope: "user" | "workspace",
    target: Map<string, StoredRoleEntry>
  ): void {
    if (!existsSync(dir)) return;
    let files: string[];
    try {
      files = readdirSync(dir)
        .filter((file) => file.endsWith(".yaml") || file.endsWith(".yml"))
        .sort();
    } catch {
      return;
    }
    for (const file of files) {
      const fullPath = join(dir, file);
      try {
        const raw = parseYaml(readFileSync(fullPath, "utf8")) as unknown;
        const parsed = roleTemplateInputSchema.parse(raw);
        target.set(parsed.id, {
          input: parsed,
          scope,
          sourcePath: fullPath
        });
      } catch {
        // Skip malformed user YAML file without breaking the whole registry.
      }
    }
  }

  /**
   * Manually saves an ephemeral role (or creates/updates a custom role) to
   * `.ateam/roles/<id>.yaml` (workspace) or `~/.ateam/roles/<id>.yaml` (user).
   */
  saveRole(
    idOrInput: string | RoleTemplateInput,
    targetScope: "workspace" | "user" = "workspace"
  ): RoleTemplate {
    const dir =
      targetScope === "user" ? this.userRolesDir : this.workspaceRolesDir;
    if (!dir) {
      throw new Error(
        `Cannot save role to "${targetScope}" scope: directory is not configured.`
      );
    }

    let payload: RoleTemplateInput;
    if (typeof idOrInput === "string") {
      const resolved = this.resolve(idOrInput);
      if (!resolved) {
        throw new Error(`Role "${idOrInput}" not found.`);
      }
      payload = {
        id: resolved.id,
        name: resolved.name,
        ...(resolved.extends ? { extends: resolved.extends } : {}),
        kind: resolved.kind,
        description: resolved.description,
        whenToUse: resolved.whenToUse,
        persona: resolved.persona,
        constraints: [...resolved.constraints],
        checklist: [...resolved.checklist],
        defaultWorkspace: resolved.defaultWorkspace,
        ...(resolved.permissionCeiling
          ? { permissionCeiling: resolved.permissionCeiling }
          : {}),
        ...(resolved.allowedTools ? { allowedTools: [...resolved.allowedTools] } : {}),
        ...(resolved.deniedTools ? { deniedTools: [...resolved.deniedTools] } : {}),
        ...(resolved.mcpServers.length > 0
          ? { mcpServers: [...resolved.mcpServers] }
          : {}),
        canMessagePeers: resolved.canMessagePeers,
        ...(resolved.defaultTimeoutSeconds
          ? { defaultTimeoutSeconds: resolved.defaultTimeoutSeconds }
          : {}),
        ...(resolved.binding ? { binding: { ...resolved.binding } } : {})
      };
    } else {
      payload = roleTemplateInputSchema.parse(idOrInput);
    }

    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, `${payload.id}.yaml`);
    writeFileSync(filePath, stringifyYaml(payload), "utf8");

    const map = targetScope === "user" ? this.#userRoles : this.#workspaceRoles;
    map.set(payload.id, {
      input: payload,
      scope: targetScope,
      sourcePath: filePath
    });
    // Once saved to disk, promote out of ephemeral layer so scope reflects persistence.
    this.#ephemeralRoles.delete(payload.id);

    return this.resolve(payload.id)!;
  }

  deleteRole(
    id: string,
    targetScope?: "workspace" | "user" | "ephemeral"
  ): boolean {
    if (!targetScope) {
      if (this.#ephemeralRoles.delete(id)) return true;
      if (this.#deleteFromMap(this.#workspaceRoles, id)) return true;
      if (this.#deleteFromMap(this.#userRoles, id)) return true;
      if (this.#builtins.has(id)) {
        throw new Error(`Cannot delete built-in role "${id}".`);
      }
      return false;
    }
    if (targetScope === "ephemeral") {
      return this.#ephemeralRoles.delete(id);
    }
    const map = targetScope === "user" ? this.#userRoles : this.#workspaceRoles;
    return this.#deleteFromMap(map, id);
  }

  #deleteFromMap(map: Map<string, StoredRoleEntry>, id: string): boolean {
    const existing = map.get(id);
    if (!existing) return false;
    if (existing.sourcePath && existsSync(existing.sourcePath)) {
      unlinkSync(existing.sourcePath);
    }
    map.delete(id);
    return true;
  }

  has(id: string): boolean {
    return (
      this.#ephemeralRoles.has(id) ||
      this.#workspaceRoles.has(id) ||
      this.#userRoles.has(id) ||
      this.#pluginRoles.has(id) ||
      this.#builtins.has(id)
    );
  }

  list(): RoleTemplate[] {
    const ids = new Set<string>([
      ...this.#builtins.keys(),
      ...this.#pluginRoles.keys(),
      ...this.#userRoles.keys(),
      ...this.#workspaceRoles.keys(),
      ...this.#ephemeralRoles.keys()
    ]);
    const scopeRank: Record<RoleScope, number> = {
      ephemeral: 0,
      workspace: 1,
      user: 2,
      plugin: 3,
      builtin: 4
    };
    const resolved: RoleTemplate[] = [];
    for (const id of ids) {
      const tpl = this.resolve(id);
      if (tpl) resolved.push(tpl);
    }
    return resolved.sort((a, b) => {
      const rankDiff = scopeRank[a.scope] - scopeRank[b.scope];
      if (rankDiff !== 0) return rankDiff;
      return a.id.localeCompare(b.id);
    });
  }

  resolve(id: string, visited = new Set<string>()): RoleTemplate | undefined {
    if (visited.has(id)) {
      return this.#builtins.get("worker");
    }
    visited.add(id);

    const entry =
      this.#ephemeralRoles.get(id) ??
      this.#workspaceRoles.get(id) ??
      this.#userRoles.get(id) ??
      this.#pluginRoles.get(id);

    if (!entry) {
      return this.#builtins.get(id);
    }

    const input = entry.input;
    const parentId =
      input.extends ??
      (id !== "worker" && !this.#builtins.has(id) ? "worker" : undefined);
    const parent =
      (parentId ? this.resolve(parentId, visited) : undefined) ??
      this.#builtins.get(id) ??
      this.#builtins.get("worker")!;

    const isEphemeral = entry.scope === "ephemeral";

    // Monotonic narrowing: ephemeral roles extending a readonly parent stay readonly.
    const defaultWorkspace: WorkspaceMode =
      isEphemeral && parent.defaultWorkspace === "readonly"
        ? "readonly"
        : (input.defaultWorkspace ?? parent.defaultWorkspace);

    const permissionCeiling = stricterPermissionCeiling(
      parent.permissionCeiling,
      input.permissionCeiling
    );

    const mergedDenied = dedupeStrings([
      ...(parent.deniedTools ?? []),
      ...(input.deniedTools ?? [])
    ]);

    let mergedAllowed: string[] | undefined;
    if (parent.allowedTools && parent.allowedTools.length > 0 && input.allowedTools && input.allowedTools.length > 0) {
      // Narrow parent allowlist to intersection when both specify allowlists.
      const parentSet = new Set(parent.allowedTools.map((t) => t.toLowerCase()));
      const narrowed = input.allowedTools.filter((t) => parentSet.has(t.toLowerCase()));
      mergedAllowed = narrowed.length > 0 ? dedupeStrings(narrowed) : [...parent.allowedTools];
    } else if (input.allowedTools && input.allowedTools.length > 0) {
      mergedAllowed = dedupeStrings(input.allowedTools);
    } else if (parent.allowedTools && parent.allowedTools.length > 0) {
      mergedAllowed = [...parent.allowedTools];
    }

    const mergedMcpByName = new Map<string, RoleMcpServerConfig>();
    for (const mcp of parent.mcpServers) {
      mergedMcpByName.set(mcpServerName(mcp), mcp);
    }
    for (const mcp of input.mcpServers ?? []) {
      mergedMcpByName.set(mcpServerName(mcp), mcp);
    }

    const mergedBinding: RoleBindingPreference | undefined =
      parent.binding || input.binding
        ? {
            ...(parent.binding?.harness ? { harness: parent.binding.harness } : {}),
            ...(parent.binding?.model ? { model: parent.binding.model } : {}),
            ...(parent.binding?.modelConfigId
              ? { modelConfigId: parent.binding.modelConfigId }
              : {}),
            ...(input.binding?.harness ? { harness: input.binding.harness } : {}),
            ...(input.binding?.model ? { model: input.binding.model } : {}),
            ...(input.binding?.modelConfigId
              ? { modelConfigId: input.binding.modelConfigId }
              : {})
          }
        : undefined;

    return {
      id: input.id,
      name: input.name ?? toTitleCase(input.id),
      ...(parentId ? { extends: parentId } : {}),
      kind: isEphemeral ? parent.kind : (input.kind ?? parent.kind),
      description: input.description ?? parent.description,
      whenToUse: input.whenToUse ?? input.description ?? parent.whenToUse,
      persona: input.persona ?? parent.persona,
      constraints: dedupeStrings([
        ...parent.constraints,
        ...(input.constraints ?? [])
      ]),
      checklist: dedupeStrings([
        ...parent.checklist,
        ...(input.checklist ?? [])
      ]),
      defaultWorkspace,
      ...(permissionCeiling ? { permissionCeiling } : {}),
      ...(mergedAllowed ? { allowedTools: mergedAllowed } : {}),
      ...(mergedDenied.length > 0 ? { deniedTools: mergedDenied } : {}),
      mcpServers: [...mergedMcpByName.values()],
      canMessagePeers: input.canMessagePeers ?? parent.canMessagePeers,
      ...(input.defaultTimeoutSeconds ?? parent.defaultTimeoutSeconds
        ? {
            defaultTimeoutSeconds:
              input.defaultTimeoutSeconds ?? parent.defaultTimeoutSeconds
          }
        : {}),
      ...(mergedBinding && Object.keys(mergedBinding).length > 0
        ? { binding: mergedBinding }
        : {}),
      scope: entry.scope,
      ...(entry.sourcePath ? { sourcePath: entry.sourcePath } : {})
    };
  }

  /**
   * Resolves concrete ACP `HarnessMcpServer` descriptors for a given role.
   */
  resolveMcpServers(roleId: string): HarnessMcpServer[] {
    const template = this.resolve(roleId);
    if (!template || template.mcpServers.length === 0) return [];

    const resolved: HarnessMcpServer[] = [];
    const seen = new Set<string>();
    for (const entry of template.mcpServers) {
      let config: NamedMcpServerConfig | undefined;
      if (typeof entry === "string") {
        config = this.#mcpServers.get(entry);
      } else {
        config = entry;
      }
      if (!config || seen.has(config.name)) continue;
      seen.add(config.name);
      resolved.push(toHarnessMcpServer(config));
    }
    return resolved;
  }

  /**
   * Produces a compact, prefix-cache-friendly role catalog for the Global
   * Orchestrator prompt.
   */
  formatCatalogForPlanner(): string {
    const roles = this.list().filter((r) => r.id !== "planner");
    const mcpNames = this.listConfiguredMcpServers();
    const lines = [
      "Available Agent Roles (reuse when sufficient, or synthesize customRoles extending worker | researcher | reviewer when specialized expertise/boundaries help):",
      ...roles.map((r) => {
        const meta: string[] = [r.defaultWorkspace];
        if (r.scope !== "builtin") meta.push(r.scope);
        if (r.allowedTools && r.allowedTools.length > 0) {
          meta.push(`tools:${r.allowedTools.join(",")}`);
        }
        if (r.mcpServers.length > 0) {
          meta.push(`mcp:${r.mcpServers.map(mcpServerName).join(",")}`);
        }
        return `- ${r.id} (${meta.join(" | ")}): ${r.whenToUse}`;
      })
    ];
    if (mcpNames.length > 0) {
      lines.push(
        `Configured MCP servers assignable to customRoles: ${mcpNames.join(", ")}`
      );
    }
    return lines.join("\n");
  }
}
