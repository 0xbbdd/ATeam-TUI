import type { AcpPermissionHandler } from "../acp/permission.js";
import type { AgentRole } from "../protocol/team.js";

export interface HarnessDescriptor {
  id: string;
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string> | undefined;
  roles: AgentRole[];
  protocol: "acp-v1" | "acp-v2";
  description?: string | undefined;
  requiresLogin?: boolean | undefined;
  install?: {
    command: string;
    args: string[];
    description: string;
  } | undefined;
  update?: {
    command: string;
    args: string[];
    description: string;
  } | undefined;
  capabilities?: {
    sessionLoad?: boolean | undefined;
    fsRead?: boolean | undefined;
    fsWrite?: boolean | undefined;
    terminal?: boolean | undefined;
    subagents?: boolean | undefined;
  } | undefined;
}

export interface HarnessLaunchOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  descriptor: HarnessDescriptor;
}

export interface HarnessMcpHttpServer {
  type: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export interface HarnessMcpSseServer {
  type: "sse";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export interface HarnessMcpStdioServer {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

export type HarnessMcpServer =
  | HarnessMcpHttpServer
  | HarnessMcpSseServer
  | HarnessMcpStdioServer;

export interface HarnessPromptOptions {
  cwd: string;
  prompt: string;
  model?: string;
  modelConfigId?: string;
  sessionId?: string;
  mcpServers?: readonly HarnessMcpServer[];
  signal?: AbortSignal;
  onText?: (text: string) => void;
  onUpdate?: (update: unknown) => void;
  onPermission?: AcpPermissionHandler;
}

export interface HarnessUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  costUSD?: number;
}

export interface HarnessPromptResult {
  text: string;
  sessionId: string;
  stopReason: string;
  usage?: HarnessUsage;
}

export interface Harness {
  readonly descriptor: HarnessDescriptor;
  initialize(): Promise<void>;
  prompt(options: HarnessPromptOptions): Promise<HarnessPromptResult>;
  cancel(sessionId: string): Promise<void>;
  close(): Promise<void>;
}

export interface HarnessFactory {
  create(descriptor: HarnessDescriptor, options: HarnessLaunchOptions): Harness;
}
