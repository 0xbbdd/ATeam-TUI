import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from "node:http";
import type {
  WorkerMessageBus,
  WorkerMessageKind
} from "./message-bus.js";
import type {
  BoardClaimStatus,
  BoardNoteKind,
  SharedBoard
} from "./shared-board.js";
import type { CustomRoleSpec, TaskResult, WorkspaceMode } from "../protocol/team.js";
import { customRoleSpecSchema } from "../protocol/team.js";

export const TEAM_P2P_MCP_PROTOCOL_VERSION = "2025-03-26";
export const TEAM_P2P_MCP_SERVER_NAME = "ateam-p2p";
export const TEAM_P2P_MCP_SERVER_VERSION = "0.6.0";

const LOOPBACK_HOST = "127.0.0.1";
const DEFAULT_MCP_PATH = "/mcp";
const MAX_BODY_BYTES = 1024 * 1024;
const VALID_MESSAGE_KINDS: ReadonlySet<WorkerMessageKind> = new Set([
  "info",
  "question",
  "answer",
  "handoff"
]);
const VALID_NOTE_KINDS: ReadonlySet<BoardNoteKind> = new Set([
  "discovery",
  "convention",
  "test_result",
  "plan",
  "warning"
]);
const VALID_CLAIM_STATUSES: ReadonlySet<BoardClaimStatus> = new Set([
  "active",
  "completed",
  "withdrawn"
]);

export interface RecruitRequest {
  readonly callerTaskId: string;
  readonly role: string;
  readonly title: string;
  readonly instruction: string;
  readonly workspace?: WorkspaceMode;
  readonly acceptance?: readonly string[];
  readonly customRole?: CustomRoleSpec;
}

export interface RecruitResponse {
  readonly ok: boolean;
  readonly taskId?: string;
  readonly status?: "recruited" | "queued" | "rejected";
  readonly role?: string;
  readonly depth?: number;
  readonly activeWorkers?: number;
  readonly reason?: string;
}

export interface AwaitRecruitResponse {
  readonly found: boolean;
  readonly taskId: string;
  readonly status:
    | "queued"
    | "running"
    | "done"
    | "failed"
    | "blocked"
    | "cancelled"
    | "retired";
  readonly result?: TaskResult;
}

export interface RetireResponse {
  readonly ok: boolean;
  readonly taskId: string;
  readonly withdrawnClaims: number;
  readonly summary: string;
}

export interface TeamRecruiter {
  recruit(request: RecruitRequest): Promise<RecruitResponse>;
  awaitTask(taskId: string, waitMs?: number): Promise<AwaitRecruitResponse>;
  retire(
    taskId: string,
    summary: string,
    withdrawClaims?: boolean
  ): Promise<RetireResponse>;
  listRoles(): Array<{
    id: string;
    scope: string;
    defaultWorkspace: string;
    whenToUse: string;
  }>;
}

export interface TeamP2pMcpEndpoint {
  url: string;
  token: string;
  hasSharedBoard?: boolean;
  hasRecruitment?: boolean;
}

export interface TeamP2pMcpStartResult extends TeamP2pMcpEndpoint {
  port: number;
}

export interface TeamP2pMcpServerOptions {
  runId: string;
  messageBus: WorkerMessageBus;
  sharedBoard?: SharedBoard;
  recruiter?: TeamRecruiter;
  token?: string;
  port?: number;
  path?: string;
  now?: () => Date;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

export interface McpToolTextContent {
  type: "text";
  text: string;
}

export interface McpToolCallResult {
  content: McpToolTextContent[];
  isError?: boolean;
}

export const TEAM_P2P_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "team_list_peers",
    description:
      "List active and completed sibling workers in the current orchestration run (taskId, role, title, status).",
    inputSchema: {
      type: "object",
      properties: {
        excludeSelf: {
          type: "boolean",
          description:
            "When true (default), exclude the calling worker from the returned peer list."
        },
        fromTaskId: {
          type: "string",
          description:
            "Optional calling worker task ID (defaults to the X-ATeam-Task-Id request header)."
        },
        taskId: {
          type: "string",
          description:
            "Alias for fromTaskId when specifying the calling worker task ID."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "team_send_message",
    description:
      "Send a real-time peer message to a sibling worker by taskId or broadcast to all peers using \"*\". Enforces WorkerMessageBus anti-loop limits and emits a persisted worker.message event.",
    inputSchema: {
      type: "object",
      properties: {
        toTaskId: {
          type: "string",
          description:
            "Recipient sibling task ID, or \"*\" to broadcast to all sibling workers."
        },
        body: {
          type: "string",
          description: "Non-empty message body to deliver to the recipient peer(s)."
        },
        kind: {
          type: "string",
          enum: ["info", "question", "answer", "handoff"],
          description: "Message intent classification (default: \"info\")."
        },
        fromTaskId: {
          type: "string",
          description:
            "Optional sender task ID (defaults to the X-ATeam-Task-Id request header)."
        }
      },
      required: ["toTaskId", "body"],
      additionalProperties: false
    }
  },
  {
    name: "team_read_inbox",
    description:
      "Pull peer messages addressed to the calling worker mid-turn (direct or broadcast), marking returned messages as read.",
    inputSchema: {
      type: "object",
      properties: {
        unreadOnly: {
          type: "boolean",
          description:
            "When true (default), return only unread messages. Set to false to return all messages addressed to this worker."
        },
        taskId: {
          type: "string",
          description:
            "Optional calling worker task ID (defaults to the X-ATeam-Task-Id request header)."
        },
        fromTaskId: {
          type: "string",
          description:
            "Alias for taskId when specifying the calling worker task ID."
        }
      },
      additionalProperties: false
    }
  }
];

export const SHARED_BOARD_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "board_claim",
    description:
      "Claim ownership of a task scope and optional file list on the mutable shared board. Returns any overlapping active claims so peers avoid conflicting edits.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Optional explicit claim ID." },
        scope: { type: "string", description: "Short scope/module being claimed." },
        summary: { type: "string", description: "What you plan to do in this scope." },
        files: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of target file paths."
        },
        fromTaskId: { type: "string" }
      },
      required: ["scope", "summary"],
      additionalProperties: false
    }
  },
  {
    name: "board_update_claim",
    description:
      "Narrow, revise, or hand off an active claim in place so teammates always see current ownership.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Claim ID to update." },
        scope: { type: "string" },
        summary: { type: "string" },
        files: { type: "array", items: { type: "string" } },
        ownerTaskId: {
          type: "string",
          description: "Optional new owner task ID for handoff."
        },
        status: {
          type: "string",
          enum: ["active", "completed", "withdrawn"]
        },
        fromTaskId: { type: "string" }
      },
      required: ["id"],
      additionalProperties: false
    }
  },
  {
    name: "board_withdraw_claim",
    description:
      "Withdraw or mark completed a claim so later queries never retrieve stale assignments.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Claim ID to withdraw or complete." },
        status: {
          type: "string",
          enum: ["withdrawn", "completed"],
          description: "Default: withdrawn."
        },
        reason: { type: "string" },
        fromTaskId: { type: "string" }
      },
      required: ["id"],
      additionalProperties: false
    }
  },
  {
    name: "board_post_note",
    description:
      "Post a curated discovery, architecture convention, test result, plan, or warning to the shared board. Optionally supersede an older note ID.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        kind: {
          type: "string",
          enum: ["discovery", "convention", "test_result", "plan", "warning"]
        },
        topic: { type: "string" },
        content: { type: "string" },
        supersedesId: {
          type: "string",
          description: "Optional older note ID to mark superseded."
        },
        fromTaskId: { type: "string" }
      },
      required: ["kind", "topic", "content"],
      additionalProperties: false
    }
  },
  {
    name: "board_delete_note",
    description: "Remove an outdated or erroneous note from the shared board.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" }
      },
      required: ["id"],
      additionalProperties: false
    }
  },
  {
    name: "board_query",
    description:
      "Selectively pull active claims and curated notes from the shared board into your private context (excludes withdrawn claims and superseded notes by default).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional keyword filter." },
        kinds: {
          type: "array",
          items: {
            type: "string",
            enum: [
              "claim",
              "discovery",
              "convention",
              "test_result",
              "plan",
              "warning"
            ]
          }
        },
        includeWithdrawn: { type: "boolean" },
        maxChars: { type: "number" }
      },
      additionalProperties: false
    }
  }
];

export const TEAM_RECRUIT_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "team_list_roles",
    description:
      "List available Agent Role Templates in RoleRegistry that can be recruited via team_recruit.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: "team_recruit",
    description:
      "Recruit a new teammate bounded by maxConcurrency, maxNestedDepth, and runBudgetUSD. Can reuse any role in RoleRegistry or synthesize an ephemeral customRole.",
    inputSchema: {
      type: "object",
      properties: {
        role: { type: "string", description: "Role ID to assign to the recruited worker." },
        title: { type: "string", description: "Short title for the recruited task." },
        instruction: {
          type: "string",
          description: "Bounded, self-contained instruction for the recruited teammate."
        },
        workspace: {
          type: "string",
          enum: ["readonly", "shared", "isolated"]
        },
        acceptance: {
          type: "array",
          items: { type: "string" }
        },
        customRole: {
          type: "object",
          description:
            "Optional ephemeral CustomRoleSpec (id, extends, persona, constraints, checklist, allowedTools, deniedTools, mcpServers)."
        },
        fromTaskId: { type: "string" }
      },
      required: ["role", "title", "instruction"],
      additionalProperties: false
    }
  },
  {
    name: "team_await",
    description:
      "Check status of (or briefly wait for) a recruited teammate's TaskResult.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        waitMs: {
          type: "number",
          description: "Optional max milliseconds to wait (0 = immediate status check, max 30000)."
        }
      },
      required: ["taskId"],
      additionalProperties: false
    }
  },
  {
    name: "team_retire",
    description:
      "Retire cleanly once your sub-problem is finished, withdrawing your active claims while leaving your posted notes/test results on the shared board for teammates.",
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string" },
        withdrawClaims: { type: "boolean" },
        fromTaskId: { type: "string" }
      },
      required: ["summary"],
      additionalProperties: false
    }
  }
];

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
}

class BodyTooLargeError extends Error {
  constructor() {
    super("Request body exceeds maximum allowed size");
    this.name = "BodyTooLargeError";
  }
}

/**
 * Lightweight loopback-only MCP Streamable-HTTP JSON-RPC 2.0 server backed by
 * an existing WorkerMessageBus for real-time mid-turn worker-to-worker P2P
 * messaging.
 */
export class TeamP2pMcpServer {
  readonly #runId: string;
  readonly #messageBus: WorkerMessageBus;
  readonly #sharedBoard: SharedBoard | undefined;
  readonly #recruiter: TeamRecruiter | undefined;
  readonly #token: string;
  readonly #requestedPort: number;
  readonly #path: string;
  readonly #now: (() => Date) | undefined;

  #server: Server | null = null;
  #endpoint: TeamP2pMcpEndpoint | null = null;
  #port: number | null = null;

  constructor(options: TeamP2pMcpServerOptions) {
    this.#runId = options.runId;
    this.#messageBus = options.messageBus;
    this.#sharedBoard = options.sharedBoard;
    this.#recruiter = options.recruiter;
    this.#token =
      options.token !== undefined && options.token.trim().length > 0
        ? options.token.trim()
        : randomBytes(24).toString("hex");
    this.#requestedPort = options.port ?? 0;
    this.#path = normalizePath(options.path ?? DEFAULT_MCP_PATH);
    this.#now = options.now;
  }

  async start(): Promise<TeamP2pMcpStartResult> {
    if (this.#server && this.#endpoint && this.#port !== null) {
      return { ...this.#endpoint, port: this.#port };
    }

    const server = createServer((req, res) => {
      void this.#handleHttpRequest(req, res).catch(() => {
        if (!res.headersSent) {
          sendJson(res, 500, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32603, message: "Internal error" }
          });
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.#requestedPort, LOOPBACK_HOST);
    });

    server.unref();

    const address = server.address();
    if (!address || typeof address === "string") {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw new Error("Failed to determine bound port for TeamP2pMcpServer");
    }

    const port = address.port;
    const url = `http://${LOOPBACK_HOST}:${port}${this.#path}`;
    this.#server = server;
    this.#port = port;
    this.#endpoint = {
      url,
      token: this.#token,
      ...(this.#sharedBoard ? { hasSharedBoard: true } : {}),
      ...(this.#recruiter ? { hasRecruitment: true } : {})
    };
    return { ...this.#endpoint, port };
  }

  async close(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    this.#endpoint = null;
    this.#port = null;
    if (!server) return;

    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  getEndpoint(): TeamP2pMcpEndpoint | null {
    return this.#endpoint ? { ...this.#endpoint } : null;
  }

  listTools(): McpToolDefinition[] {
    return [
      ...TEAM_P2P_MCP_TOOLS,
      ...(this.#sharedBoard ? SHARED_BOARD_MCP_TOOLS : []),
      ...(this.#recruiter ? TEAM_RECRUIT_MCP_TOOLS : [])
    ];
  }

  async handleToolCallAsync(
    name: string,
    args: Record<string, unknown>,
    callerTaskId?: string
  ): Promise<McpToolCallResult> {
    switch (name) {
      case "team_list_peers":
        return this.#handleListPeers(args, callerTaskId);
      case "team_send_message":
        return this.#handleSendMessage(args, callerTaskId);
      case "team_read_inbox":
        return this.#handleReadInbox(args, callerTaskId);
      case "board_claim":
        return this.#handleBoardClaim(args, callerTaskId);
      case "board_update_claim":
        return this.#handleBoardUpdateClaim(args, callerTaskId);
      case "board_withdraw_claim":
        return this.#handleBoardWithdrawClaim(args, callerTaskId);
      case "board_post_note":
        return this.#handleBoardPostNote(args, callerTaskId);
      case "board_delete_note":
        return this.#handleBoardDeleteNote(args);
      case "board_query":
        return this.#handleBoardQuery(args);
      case "team_list_roles":
        return this.#handleListRoles();
      case "team_recruit":
        return this.#handleRecruit(args, callerTaskId);
      case "team_await":
        return this.#handleAwaitTask(args);
      case "team_retire":
        return this.#handleRetire(args, callerTaskId);
      default:
        return toolError(`Unknown tool: ${name}`);
    }
  }

  handleToolCall(
    name: string,
    args: Record<string, unknown>,
    callerTaskId?: string
  ): McpToolCallResult {
    switch (name) {
      case "team_list_peers":
        return this.#handleListPeers(args, callerTaskId);
      case "team_send_message":
        return this.#handleSendMessage(args, callerTaskId);
      case "team_read_inbox":
        return this.#handleReadInbox(args, callerTaskId);
      case "board_claim":
        return this.#handleBoardClaim(args, callerTaskId);
      case "board_update_claim":
        return this.#handleBoardUpdateClaim(args, callerTaskId);
      case "board_withdraw_claim":
        return this.#handleBoardWithdrawClaim(args, callerTaskId);
      case "board_post_note":
        return this.#handleBoardPostNote(args, callerTaskId);
      case "board_delete_note":
        return this.#handleBoardDeleteNote(args);
      case "board_query":
        return this.#handleBoardQuery(args);
      case "team_list_roles":
        return this.#handleListRoles();
      default:
        return toolError(`Unknown tool: ${name}`);
    }
  }

  #handleBoardClaim(
    args: Record<string, unknown>,
    callerTaskId?: string
  ): McpToolCallResult {
    if (!this.#sharedBoard) return toolError("Shared board is not enabled.");
    const ownerTaskId =
      readOptionalNonEmptyString(args.fromTaskId) ??
      readOptionalNonEmptyString(callerTaskId);
    const scope = readOptionalNonEmptyString(args.scope);
    const summary = readOptionalNonEmptyString(args.summary);
    if (!ownerTaskId || !scope || !summary) {
      return toolError("board_claim requires ownerTaskId (or X-ATeam-Task-Id), scope, and summary.");
    }
    const id = readOptionalNonEmptyString(args.id);
    const files = Array.isArray(args.files)
      ? args.files.filter((v): v is string => typeof v === "string")
      : undefined;
    try {
      const result = this.#sharedBoard.claim({
        ...(id ? { id } : {}),
        ownerTaskId,
        scope,
        summary,
        ...(files ? { files } : {})
      });
      return toolOk({ ok: true, ...result });
    } catch (error) {
      return toolError(error instanceof Error ? error.message : String(error));
    }
  }

  #handleBoardUpdateClaim(
    args: Record<string, unknown>,
    callerTaskId?: string
  ): McpToolCallResult {
    if (!this.#sharedBoard) return toolError("Shared board is not enabled.");
    const id = readOptionalNonEmptyString(args.id);
    const caller =
      readOptionalNonEmptyString(args.fromTaskId) ??
      readOptionalNonEmptyString(callerTaskId) ??
      "unknown";
    if (!id) return toolError("board_update_claim requires id.");
    const scope = readOptionalNonEmptyString(args.scope);
    const summary = readOptionalNonEmptyString(args.summary);
    const ownerTaskId = readOptionalNonEmptyString(args.ownerTaskId);
    const files = Array.isArray(args.files)
      ? args.files.filter((v): v is string => typeof v === "string")
      : undefined;
    let status: BoardClaimStatus | undefined;
    if (args.status !== undefined) {
      if (
        typeof args.status !== "string" ||
        !VALID_CLAIM_STATUSES.has(args.status as BoardClaimStatus)
      ) {
        return toolError("status must be one of: active, completed, withdrawn");
      }
      status = args.status as BoardClaimStatus;
    }
    try {
      const claim = this.#sharedBoard.updateClaim({
        id,
        callerTaskId: caller,
        ...(scope ? { scope } : {}),
        ...(summary ? { summary } : {}),
        ...(files ? { files } : {}),
        ...(ownerTaskId ? { ownerTaskId } : {}),
        ...(status ? { status } : {})
      });
      return toolOk({ ok: true, claim });
    } catch (error) {
      return toolError(error instanceof Error ? error.message : String(error));
    }
  }

  #handleBoardWithdrawClaim(
    args: Record<string, unknown>,
    callerTaskId?: string
  ): McpToolCallResult {
    if (!this.#sharedBoard) return toolError("Shared board is not enabled.");
    const id = readOptionalNonEmptyString(args.id);
    const caller =
      readOptionalNonEmptyString(args.fromTaskId) ??
      readOptionalNonEmptyString(callerTaskId) ??
      "unknown";
    if (!id) return toolError("board_withdraw_claim requires id.");
    const reason = readOptionalNonEmptyString(args.reason);
    const status = args.status === "completed" ? "completed" : "withdrawn";
    try {
      const claim = this.#sharedBoard.withdrawClaim({
        id,
        callerTaskId: caller,
        status,
        ...(reason ? { reason } : {})
      });
      return toolOk({ ok: true, claim });
    } catch (error) {
      return toolError(error instanceof Error ? error.message : String(error));
    }
  }

  #handleBoardPostNote(
    args: Record<string, unknown>,
    callerTaskId?: string
  ): McpToolCallResult {
    if (!this.#sharedBoard) return toolError("Shared board is not enabled.");
    const authorTaskId =
      readOptionalNonEmptyString(args.fromTaskId) ??
      readOptionalNonEmptyString(callerTaskId);
    const topic = readOptionalNonEmptyString(args.topic);
    const content = readOptionalNonEmptyString(args.content);
    const kind = args.kind;
    if (
      !authorTaskId ||
      !topic ||
      !content ||
      typeof kind !== "string" ||
      !VALID_NOTE_KINDS.has(kind as BoardNoteKind)
    ) {
      return toolError(
        "board_post_note requires authorTaskId (or X-ATeam-Task-Id), valid kind, topic, and content."
      );
    }
    const id = readOptionalNonEmptyString(args.id);
    const supersedesId = readOptionalNonEmptyString(args.supersedesId);
    try {
      const note = this.#sharedBoard.postNote({
        ...(id ? { id } : {}),
        authorTaskId,
        kind: kind as BoardNoteKind,
        topic,
        content,
        ...(supersedesId ? { supersedesId } : {})
      });
      return toolOk({ ok: true, note });
    } catch (error) {
      return toolError(error instanceof Error ? error.message : String(error));
    }
  }

  #handleBoardDeleteNote(args: Record<string, unknown>): McpToolCallResult {
    if (!this.#sharedBoard) return toolError("Shared board is not enabled.");
    const id = readOptionalNonEmptyString(args.id);
    if (!id) return toolError("board_delete_note requires id.");
    const deleted = this.#sharedBoard.deleteNote(id);
    return toolOk({ ok: deleted, id });
  }

  #handleBoardQuery(args: Record<string, unknown>): McpToolCallResult {
    if (!this.#sharedBoard) return toolError("Shared board is not enabled.");
    const query = readOptionalNonEmptyString(args.query);
    const includeWithdrawn =
      typeof args.includeWithdrawn === "boolean" ? args.includeWithdrawn : false;
    const maxChars =
      typeof args.maxChars === "number" && Number.isFinite(args.maxChars)
        ? args.maxChars
        : undefined;
    const kinds = Array.isArray(args.kinds)
      ? args.kinds.filter(
          (k): k is "claim" | BoardNoteKind =>
            typeof k === "string" &&
            (k === "claim" || VALID_NOTE_KINDS.has(k as BoardNoteKind))
        )
      : undefined;
    const result = this.#sharedBoard.query({
      ...(query ? { query } : {}),
      ...(kinds && kinds.length > 0 ? { kinds } : {}),
      includeWithdrawn,
      ...(maxChars !== undefined ? { maxChars } : {})
    });
    return toolOk({ runId: this.#runId, ...result });
  }

  #handleListRoles(): McpToolCallResult {
    if (!this.#recruiter) {
      return toolError("Dynamic recruitment is not enabled in this run.");
    }
    return toolOk({
      runId: this.#runId,
      roles: this.#recruiter.listRoles()
    });
  }

  async #handleRecruit(
    args: Record<string, unknown>,
    callerTaskId?: string
  ): Promise<McpToolCallResult> {
    if (!this.#recruiter) {
      return toolError("Dynamic recruitment is not enabled in this run.");
    }
    const caller =
      readOptionalNonEmptyString(args.fromTaskId) ??
      readOptionalNonEmptyString(callerTaskId);
    const role = readOptionalNonEmptyString(args.role);
    const title = readOptionalNonEmptyString(args.title);
    const instruction = readOptionalNonEmptyString(args.instruction);
    if (!caller || !role || !title || !instruction) {
      return toolError(
        "team_recruit requires callerTaskId (or X-ATeam-Task-Id), role, title, and instruction."
      );
    }
    const workspace =
      args.workspace === "readonly" ||
      args.workspace === "shared" ||
      args.workspace === "isolated"
        ? args.workspace
        : undefined;
    const acceptance = Array.isArray(args.acceptance)
      ? args.acceptance.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : undefined;
    let customRole: CustomRoleSpec | undefined;
    if (args.customRole !== undefined) {
      const parsed = customRoleSpecSchema.safeParse(args.customRole);
      if (!parsed.success) {
        return toolError(`Invalid customRole: ${parsed.error.message}`);
      }
      customRole = parsed.data;
    }
    const res = await this.#recruiter.recruit({
      callerTaskId: caller,
      role,
      title,
      instruction,
      ...(workspace ? { workspace } : {}),
      ...(acceptance && acceptance.length > 0 ? { acceptance } : {}),
      ...(customRole ? { customRole } : {})
    });
    return res.ok ? toolOk(res) : toolError(res.reason ?? "Recruitment rejected.");
  }

  async #handleAwaitTask(args: Record<string, unknown>): Promise<McpToolCallResult> {
    if (!this.#recruiter) {
      return toolError("Dynamic recruitment is not enabled in this run.");
    }
    const taskId = readOptionalNonEmptyString(args.taskId);
    if (!taskId) return toolError("team_await requires taskId.");
    const waitMs =
      typeof args.waitMs === "number" && Number.isFinite(args.waitMs)
        ? Math.max(0, Math.min(30_000, Math.floor(args.waitMs)))
        : 0;
    const res = await this.#recruiter.awaitTask(taskId, waitMs);
    return toolOk(res);
  }

  async #handleRetire(
    args: Record<string, unknown>,
    callerTaskId?: string
  ): Promise<McpToolCallResult> {
    if (!this.#recruiter) {
      return toolError("Dynamic recruitment is not enabled in this run.");
    }
    const caller =
      readOptionalNonEmptyString(args.fromTaskId) ??
      readOptionalNonEmptyString(callerTaskId);
    const summary = readOptionalNonEmptyString(args.summary);
    if (!caller || !summary) {
      return toolError("team_retire requires callerTaskId (or X-ATeam-Task-Id) and summary.");
    }
    const withdrawClaims =
      typeof args.withdrawClaims === "boolean" ? args.withdrawClaims : true;
    const res = await this.#recruiter.retire(caller, summary, withdrawClaims);
    return toolOk(res);
  }

  #handleListPeers(
    args: Record<string, unknown>,
    callerTaskId?: string
  ): McpToolCallResult {
    if (args.excludeSelf !== undefined && typeof args.excludeSelf !== "boolean") {
      return toolError("excludeSelf must be a boolean");
    }
    const excludeSelf = args.excludeSelf ?? true;
    const selfTaskId =
      readOptionalNonEmptyString(args.fromTaskId) ??
      readOptionalNonEmptyString(args.taskId) ??
      readOptionalNonEmptyString(callerTaskId);
    const peers = this.#messageBus.listPeers(excludeSelf ? selfTaskId : undefined);
    return toolOk({
      runId: this.#runId,
      peers
    });
  }

  #handleSendMessage(
    args: Record<string, unknown>,
    callerTaskId?: string
  ): McpToolCallResult {
    const fromTaskId =
      readOptionalNonEmptyString(args.fromTaskId) ??
      readOptionalNonEmptyString(callerTaskId);
    if (!fromTaskId) {
      return toolError(
        "Missing sender task ID: pass fromTaskId or set the X-ATeam-Task-Id header"
      );
    }

    const toTaskId = readOptionalNonEmptyString(args.toTaskId);
    if (!toTaskId) {
      return toolError("toTaskId must be a non-empty string");
    }

    const body = readOptionalNonEmptyString(args.body);
    if (!body) {
      return toolError("body must be a non-empty string");
    }

    let kind: WorkerMessageKind = "info";
    if (args.kind !== undefined) {
      if (
        typeof args.kind !== "string" ||
        !VALID_MESSAGE_KINDS.has(args.kind as WorkerMessageKind)
      ) {
        return toolError(
          "kind must be one of: info, question, answer, handoff"
        );
      }
      kind = args.kind as WorkerMessageKind;
    }

    const message = this.#messageBus.send({
      runId: this.#runId,
      fromTaskId,
      toTaskId,
      body,
      kind,
      ...(this.#now ? { createdAt: this.#now() } : {})
    });

    if (!message) {
      if (toTaskId === fromTaskId) {
        return toolError("Cannot send a peer message to self");
      }
      if (
        toTaskId !== "*" &&
        !this.#messageBus.listPeers().some((peer) => peer.taskId === toTaskId)
      ) {
        return toolError(`Unknown target peer taskId: ${toTaskId}`);
      }
      return toolError(
        `Anti-loop message limit reached (maxMessagesPerTask=${this.#messageBus.maxMessagesPerTask}, maxTotalMessages=${this.#messageBus.maxTotalMessages})`
      );
    }

    return toolOk({
      ok: true,
      message
    });
  }

  #handleReadInbox(
    args: Record<string, unknown>,
    callerTaskId?: string
  ): McpToolCallResult {
    const taskId =
      readOptionalNonEmptyString(args.taskId) ??
      readOptionalNonEmptyString(args.fromTaskId) ??
      readOptionalNonEmptyString(callerTaskId);
    if (!taskId) {
      return toolError(
        "Missing reader task ID: pass taskId, fromTaskId, or set the X-ATeam-Task-Id header"
      );
    }

    if (args.unreadOnly !== undefined && typeof args.unreadOnly !== "boolean") {
      return toolError("unreadOnly must be a boolean");
    }
    const unreadOnly = args.unreadOnly ?? true;
    const messages = this.#messageBus.readInbox(taskId, { unreadOnly });
    return toolOk({
      runId: this.#runId,
      taskId,
      unreadOnly,
      count: messages.length,
      messages
    });
  }

  async #handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    if (!this.#isAuthorized(req)) {
      sendJson(
        res,
        401,
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32001, message: "Unauthorized" }
        },
        { "WWW-Authenticate": 'Bearer realm="ateam-p2p"' }
      );
      return;
    }

    const pathname = parsePathname(req.url);
    if (pathname !== this.#path) {
      sendJson(res, 404, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32004, message: "Not found" }
      });
      return;
    }

    if (req.method !== "POST") {
      sendJson(
        res,
        405,
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Method not allowed" }
        },
        { Allow: "POST" }
      );
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readRequestBody(req, MAX_BODY_BYTES);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        sendJson(res, 413, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: error.message }
        });
        return;
      }
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" }
      });
      return;
    }

    if (!isJsonRpcRequest(parsed)) {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" }
      });
      return;
    }

    const callerTaskId = extractHeaderTaskId(req);
    await this.#dispatchJsonRpc(parsed, callerTaskId, res);
  }

  async #dispatchJsonRpc(
    request: JsonRpcRequest,
    callerTaskId: string | undefined,
    res: ServerResponse
  ): Promise<void> {
    const { method, params } = request;
    const isNotification = request.id === undefined;
    const responseId = request.id ?? null;

    if (method === "notifications/initialized" || method.startsWith("notifications/")) {
      if (isNotification) {
        res.writeHead(202);
        res.end();
      } else {
        sendJson(res, 200, { jsonrpc: "2.0", id: responseId, result: {} });
      }
      return;
    }

    if (method === "initialize") {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: responseId,
        result: {
          protocolVersion: TEAM_P2P_MCP_PROTOCOL_VERSION,
          serverInfo: {
            name: TEAM_P2P_MCP_SERVER_NAME,
            version: TEAM_P2P_MCP_SERVER_VERSION
          },
          capabilities: {
            tools: {}
          }
        }
      });
      return;
    }

    if (method === "ping") {
      sendJson(res, 200, { jsonrpc: "2.0", id: responseId, result: {} });
      return;
    }

    if (method === "tools/list") {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: responseId,
        result: {
          tools: this.listTools()
        }
      });
      return;
    }

    if (method === "tools/call") {
      if (!isPlainObject(params) || typeof params.name !== "string" || params.name.trim().length === 0) {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: responseId,
          error: {
            code: -32602,
            message: "Invalid params: tools/call requires a non-empty string name"
          }
        });
        return;
      }

      if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: responseId,
          error: {
            code: -32602,
            message: "Invalid params: tools/call arguments must be an object"
          }
        });
        return;
      }

      const result = await this.handleToolCallAsync(
        params.name.trim(),
        (params.arguments ?? {}) as Record<string, unknown>,
        callerTaskId
      );
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: responseId,
        result
      });
      return;
    }

    if (isNotification) {
      res.writeHead(202);
      res.end();
      return;
    }

    sendJson(res, 200, {
      jsonrpc: "2.0",
      id: responseId,
      error: {
        code: -32601,
        message: `Method not found: ${method}`
      }
    });
  }

  #isAuthorized(req: IncomingMessage): boolean {
    const header = req.headers.authorization;
    if (typeof header !== "string") return false;
    const match = header.trim().match(/^Bearer\s+(.+)$/i);
    const provided = match?.[1]?.trim();
    if (!provided) return false;
    const expectedBuffer = Buffer.from(this.#token, "utf8");
    const providedBuffer = Buffer.from(provided, "utf8");
    if (expectedBuffer.length !== providedBuffer.length) return false;
    return timingSafeEqual(expectedBuffer, providedBuffer);
  }
}

function toolOk(payload: unknown): McpToolCallResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }]
  };
}

function toolError(message: string): McpToolCallResult {
  return {
    content: [{ type: "text", text: JSON.stringify({ error: message }) }],
    isError: true
  };
}

function normalizePath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return DEFAULT_MCP_PATH;
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function parsePathname(rawUrl: string | undefined): string {
  try {
    return new URL(rawUrl ?? "/", `http://${LOOPBACK_HOST}`).pathname;
  } catch {
    return "/";
  }
}

function extractHeaderTaskId(req: IncomingMessage): string | undefined {
  const raw = req.headers["x-ateam-task-id"];
  if (typeof raw === "string") {
    return readOptionalNonEmptyString(raw);
  }
  if (Array.isArray(raw) && raw.length > 0) {
    return readOptionalNonEmptyString(raw[0]);
  }
  return undefined;
}

function readOptionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  if (!isPlainObject(value)) return false;
  if (value.jsonrpc !== "2.0") return false;
  if (typeof value.method !== "string" || value.method.trim().length === 0) {
    return false;
  }
  if (
    value.id !== undefined &&
    value.id !== null &&
    typeof value.id !== "string" &&
    typeof value.id !== "number"
  ) {
    return false;
  }
  return true;
}

function readRequestBody(
  req: IncomingMessage,
  maxBytes: number
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        req.resume();
        fail(new BodyTooLargeError());
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });

    req.on("error", (error) => fail(error));
  });
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
    ...extraHeaders
  });
  res.end(payload);
}
