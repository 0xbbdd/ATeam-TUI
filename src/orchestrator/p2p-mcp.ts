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

export interface TeamP2pMcpEndpoint {
  url: string;
  token: string;
}

export interface TeamP2pMcpStartResult extends TeamP2pMcpEndpoint {
  port: number;
}

export interface TeamP2pMcpServerOptions {
  runId: string;
  messageBus: WorkerMessageBus;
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
    this.#endpoint = { url, token: this.#token };
    return { url, token: this.#token, port };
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
      default:
        return toolError(`Unknown tool: ${name}`);
    }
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
    this.#dispatchJsonRpc(parsed, callerTaskId, res);
  }

  #dispatchJsonRpc(
    request: JsonRpcRequest,
    callerTaskId: string | undefined,
    res: ServerResponse
  ): void {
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
          tools: TEAM_P2P_MCP_TOOLS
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

      const result = this.handleToolCall(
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
