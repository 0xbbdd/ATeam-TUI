export type TuiTab =
  | "dashboard"
  | "chat"
  | "config"
  | "agents"
  | "runs"
  | "plugins";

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

export interface TuiPluginStatus {
  id: string;
  version: string | null;
  path: string;
  builtin: boolean;
  enabled: boolean;
  loaded: boolean;
  contributionCount: number;
  error?: string;
}

export interface TuiManagementSnapshot {
  configPath: string;
  plannerHarness: string;
  plannerModel: string;
  workerHarness: string;
  workerModel: string;
  permissionPolicy: TuiPermissionPolicy;
  maxConcurrency: number;
  agents: TuiAgentStatus[];
  runs: TuiRunSummary[];
  pluginRoot?: string;
  plugins?: TuiPluginStatus[];
}

export type TuiManagementUpdate = Pick<
  TuiManagementSnapshot,
  | "plannerHarness"
  | "plannerModel"
  | "workerHarness"
  | "workerModel"
  | "permissionPolicy"
  | "maxConcurrency"
>;

/**
 * Integration boundary between the TUI and the host application. The TUI does
 * not read configuration files or probe harnesses directly, which keeps Ink
 * rendering testable and lets the CLI own all filesystem and process access.
 */
export interface TuiManagementController {
  refresh(): Promise<TuiManagementSnapshot>;
  save(update: TuiManagementUpdate): Promise<TuiManagementSnapshot>;
  installAgent(id: string): Promise<TuiManagementSnapshot>;
  updateAgent(id: string): Promise<TuiManagementSnapshot>;
  installAll(): Promise<TuiManagementSnapshot>;
  setPluginEnabled?(id: string, enabled: boolean): Promise<TuiManagementSnapshot>;
  reloadPlugins?(): Promise<TuiManagementSnapshot>;
}
