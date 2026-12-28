import type { TuiThemeMode } from "./theme.js";

export type TuiTab =
  | "dashboard"
  | "chat"
  | "config"
  | "agents"
  | "roles"
  | "runs"
  | "plugins"
  | "memory";

export type TuiPermissionPolicy = "ask" | "allow" | "deny" | "safe";

export interface TuiAgentStatus {
  id: string;
  name: string;
  protocol: string;
  installed: boolean;
  command: string;
  updateAvailable: boolean;
  installable: boolean;
  installCommand?: string;
  updatable: boolean;
  updateCommand?: string;
  error?: string;
}

export interface TuiRunSummary {
  id: string;
  status: string;
  goal: string;
  createdAt: string;
  summary?: string;
  cwd?: string;
}

export interface TuiSessionSummary {
  id: string;
  title: string;
  cwd: string;
  status: string;
  updatedAt: string;
  createdAt: string;
  summary?: string;
  compactedUpToSeq?: number;
  messageCount: number;
}

export interface TuiCompactSessionInput {
  sessionId: string;
  focus?: string;
  keepRecent?: number;
}

export interface TuiCompactSessionResult {
  sessionId: string;
  strategy: "llm" | "fallback" | "noop";
  compactedCount: number;
  retainedCount: number;
  tokensBefore: number;
  tokensAfter: number;
  savedTokens: number;
  summary: string;
  snapshot: TuiManagementSnapshot;
}

export interface TuiSessionMessage {
  id: string;
  kind: "user" | "planner" | "worker" | "system" | "error";
  content: string;
  createdAt: string;
  taskId?: string | null;
}

export interface TuiSessionDetail {
  session: TuiSessionSummary;
  messages: TuiSessionMessage[];
  latestRun?: {
    id: string;
    status: string;
  };
}

export type TuiMemoryScope = "global" | "project" | "session" | "role";
export type TuiMemoryKind = "fact" | "preference" | "decision" | "lesson";

export interface TuiMemoryRecord {
  id: string;
  scope: TuiMemoryScope;
  scopeKey: string;
  kind: TuiMemoryKind;
  memoryKey?: string | null;
  content: string;
  tags: string[];
  confidence: number;
  updatedAt: string;
  lastUsedAt?: string | null;
}

export interface TuiMemoryInput {
  scope: TuiMemoryScope;
  scopeKey?: string;
  kind: TuiMemoryKind;
  memoryKey?: string;
  content: string;
  tags?: string[];
}

export interface TuiPluginAutoUpdateConfig {
  enabled: boolean;
  intervalMinutes: number;
  autoApply: boolean;
  lastCheckedAt?: string;
}

export interface TuiPluginStatus {
  id: string;
  version: string | null;
  path: string;
  builtin: boolean;
  enabled: boolean;
  loaded: boolean;
  contributionCount: number;
  error?: string;
  ateamVersion?: string;
  sourceType?: "local" | "git" | "manifest" | "none";
  pinnedVersion?: string;
  availableVersion?: string;
  previousVersion?: string;
  updatable?: boolean;
  rollbackAvailable?: boolean;
}

export type TuiRoleScope =
  | "builtin"
  | "plugin"
  | "user"
  | "workspace"
  | "ephemeral";

export interface TuiRoleTemplateSummary {
  id: string;
  name: string;
  extends?: string;
  kind: "planner" | "executor" | "reviewer" | "observer";
  description: string;
  whenToUse: string;
  persona: string;
  constraints: string[];
  checklist: string[];
  defaultWorkspace: "readonly" | "shared" | "isolated";
  allowedTools?: string[];
  deniedTools?: string[];
  mcpServers: string[];
  canMessagePeers: boolean;
  harness?: string;
  model?: string;
  scope: TuiRoleScope;
  sourcePath?: string;
}

export interface TuiRoleCreateInput {
  id: string;
  name?: string;
  extends?: string;
  description?: string;
  whenToUse?: string;
  persona: string;
  constraints?: string[];
  checklist?: string[];
  defaultWorkspace?: "readonly" | "shared" | "isolated";
  allowedTools?: string[];
  deniedTools?: string[];
  mcpServers?: string[];
  harness?: string;
  model?: string;
  scope?: "workspace" | "user" | "ephemeral";
}

export interface TuiManagementSnapshot {
  configPath: string;
  plannerHarness: string;
  plannerModel: string;
  workerHarness: string;
  workerModel: string;
  permissionPolicy: TuiPermissionPolicy;
  maxConcurrency: number;
  theme?: TuiThemeMode;
  agents: TuiAgentStatus[];
  roles?: TuiRoleTemplateSummary[];
  configuredMcpServers?: string[];
  runs: TuiRunSummary[];
  sessions?: TuiSessionSummary[];
  memories?: TuiMemoryRecord[];
  pluginRoot?: string;
  plugins?: TuiPluginStatus[];
  pluginAutoUpdate?: TuiPluginAutoUpdateConfig;
}

export type TuiManagementUpdate = Pick<
  TuiManagementSnapshot,
  | "plannerHarness"
  | "plannerModel"
  | "workerHarness"
  | "workerModel"
  | "permissionPolicy"
  | "maxConcurrency"
  | "theme"
>;

/**
 * Integration boundary between the TUI and the host application. The TUI does
 * not read configuration files or probe harnesses directly, which keeps Ink
 * rendering testable and lets the CLI own all filesystem and process access.
 */
export interface TuiManagementController {
  refresh(): Promise<TuiManagementSnapshot>;
  save(update: TuiManagementUpdate): Promise<TuiManagementSnapshot>;
  setTheme?(theme: TuiThemeMode): Promise<TuiManagementSnapshot>;
  installAgent(id: string): Promise<TuiManagementSnapshot>;
  updateAgent(id: string): Promise<TuiManagementSnapshot>;
  installAll(): Promise<TuiManagementSnapshot>;
  setPluginEnabled?(id: string, enabled: boolean): Promise<TuiManagementSnapshot>;
  reloadPlugins?(): Promise<TuiManagementSnapshot>;
  checkPluginUpdates?(): Promise<TuiManagementSnapshot>;
  updatePlugin?(id: string): Promise<TuiManagementSnapshot>;
  updateAllPlugins?(): Promise<TuiManagementSnapshot>;
  rollbackPlugin?(id: string): Promise<TuiManagementSnapshot>;
  togglePluginPin?(id: string): Promise<TuiManagementSnapshot>;
  setPluginAutoUpdate?(
    patch: Partial<
      Pick<TuiPluginAutoUpdateConfig, "enabled" | "intervalMinutes" | "autoApply">
    >
  ): Promise<TuiManagementSnapshot>;
  createSession?(cwd: string, title?: string): Promise<TuiSessionSummary>;
  loadSession?(sessionId: string): Promise<TuiSessionDetail | null>;
  deleteSession?(sessionId: string): Promise<TuiManagementSnapshot>;
  compactSession?(
    input: TuiCompactSessionInput
  ): Promise<TuiCompactSessionResult>;
  addMemory?(input: TuiMemoryInput): Promise<TuiManagementSnapshot>;
  deleteMemory?(id: string): Promise<TuiManagementSnapshot>;
  createRole?(input: TuiRoleCreateInput): Promise<TuiManagementSnapshot>;
  saveRole?(
    id: string,
    scope: "workspace" | "user"
  ): Promise<TuiManagementSnapshot>;
  deleteRole?(
    id: string,
    scope?: "workspace" | "user" | "ephemeral"
  ): Promise<TuiManagementSnapshot>;
}
