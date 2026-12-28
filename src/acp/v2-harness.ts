import {
  spawn,
  spawnSync,
  type ChildProcess
} from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve as resolvePath } from "node:path";
import type { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk/experimental/v2";
import type {
  Harness,
  HarnessDescriptor,
  HarnessFactory,
  HarnessLaunchOptions,
  HarnessMcpServer,
  HarnessPromptOptions,
  HarnessPromptResult,
  HarnessUsage
} from "../adapters/types.js";
import {
  resolvePermissionRequest,
  type AcpPermissionHandler,
  type AcpPermissionRequest
} from "./permission.js";
import { extractUsage, mergeUsage, overlayUsage } from "./usage.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 2_000;
const MAX_STDERR_CHARS = 64 * 1024;

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly settled: boolean;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (error: unknown) => void;
  let isSettled = false;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });

  return {
    promise,
    get settled() {
      return isSettled;
    },
    resolve(value: T) {
      if (isSettled) return;
      isSettled = true;
      resolvePromise(value);
    },
    reject(error: unknown) {
      if (isSettled) return;
      isSettled = true;
      rejectPromise(error);
    }
  };
}

export class AcpV2HarnessTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AcpV2HarnessTimeoutError";
  }
}

export interface AcpV2HarnessPromptOptions extends HarnessPromptOptions {
  /** Receives session/update entries whose sessionUpdate is tool_call_update. */
  onToolUpdate?: (update: acp.SessionUpdate) => void;
  /** Per-prompt override for the harness-level permission policy. */
  onPermission?: AcpPermissionHandler;
  /** Overrides the harness default request timeout for this prompt turn. */
  timeoutMs?: number;
  /** Stable key for retries of the same logical prompt. */
  idempotencyKey?: string;
}

export interface AcpV2HarnessOptions extends HarnessLaunchOptions {
  /** Receives decoded stderr from the harness process. Defaults to process.stderr. */
  onStderr?: (chunk: string) => void;
  /** Permission policy. The safe default rejects writes and command execution. */
  onPermission?: AcpPermissionHandler;
  /** Timeout for initialize, session/new and prompt turns. */
  requestTimeoutMs?: number;
  /** Maximum grace period when closing the child process. */
  closeTimeoutMs?: number;
  clientInfo?: {
    name: string;
    title?: string;
    version: string;
  };
}

interface PromptState {
  text: string;
  usage?: HarnessUsage;
  onText?: (text: string) => void;
  onUpdate?: (update: unknown) => void;
  onToolUpdate?: (update: acp.SessionUpdate) => void;
  onPermission?: AcpPermissionHandler;
  idle: Deferred<string>;
}

interface ActivePromptState extends PromptState {
  sessionId: string;
}

function usageResult(
  usage: HarnessUsage | undefined
): { usage?: HarnessUsage } {
  return usage === undefined ? {} : { usage };
}

function errorFrom(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function isToolUpdate(update: acp.SessionUpdate): boolean {
  return update.sessionUpdate === "tool_call_update";
}

function writeChunk(stream: Writable, chunk: Uint8Array): Promise<void> {
  if (stream.destroyed || !stream.writable) {
    return Promise.reject(new Error("ACP v2 harness stdin is closed"));
  }

  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      stream.off("drain", onDrain);
      reject(error);
    };
    const onDrain = (): void => {
      stream.off("error", onError);
      resolve();
    };

    stream.once("error", onError);
    if (stream.write(chunk)) {
      stream.off("error", onError);
      resolve();
    } else {
      stream.once("drain", onDrain);
    }
  });
}

function readableFromChildOutput(output: Readable): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const onData = (chunk: Buffer | string): void => {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        controller.enqueue(new Uint8Array(bytes));
      };
      const onEnd = (): void => {
        output.off("data", onData);
        output.off("error", onError);
        try {
          controller.close();
        } catch {
          // The SDK may already have cancelled the stream.
        }
      };
      const onError = (error: Error): void => {
        output.off("data", onData);
        output.off("end", onEnd);
        controller.error(error);
      };

      output.on("data", onData);
      output.once("end", onEnd);
      output.once("error", onError);
    },
    cancel() {
      output.destroy();
    }
  });
}

function permissionRequestFromV2(
  params: acp.RequestPermissionRequest,
  signal?: AbortSignal
): AcpPermissionRequest {
  const subject = params.subject;
  let toolCall: AcpPermissionRequest["toolCall"];

  if (subject?.type === "tool_call") {
    toolCall = subject.toolCall as unknown as AcpPermissionRequest["toolCall"];
  } else if (subject?.type === "command") {
    toolCall = {
      toolCallId: subject.toolCallId ?? "v2-command",
      title: params.title,
      kind: "execute",
      status: "pending",
      content: [{ type: "content", content: { type: "text", text: subject.command } }]
    } as unknown as AcpPermissionRequest["toolCall"];
  } else {
    toolCall = {
      toolCallId: "v2-permission",
      title: params.title,
      kind: "other",
      status: "pending"
    } as unknown as AcpPermissionRequest["toolCall"];
  }

  const request: AcpPermissionRequest = {
    sessionId: params.sessionId,
    toolCall,
    options: params.options as unknown as AcpPermissionRequest["options"]
  };
  if (signal) request.signal = signal;
  return request;
}

export class AcpV2Harness implements Harness {
  readonly descriptor: HarnessDescriptor;

  readonly #options: AcpV2HarnessOptions;
  readonly #requestTimeoutMs: number;
  readonly #closeTimeoutMs: number;
  readonly #clientInfo: NonNullable<AcpV2HarnessOptions["clientInfo"]>;
  readonly #permissionHandler: AcpPermissionHandler | undefined;
  readonly #promptStates = new Map<string, ActivePromptState>();

  #child: ChildProcess | undefined;
  #clientApp?: acp.ClientApp;
  #context: acp.ClientContext | undefined;
  #connectionTask?: Promise<void>;
  #ready?: Deferred<void>;
  #finishConnection?: Deferred<void>;
  #exit?: Deferred<{ code: number | null; signal: NodeJS.Signals | null }>;
  #initializing: Promise<void> | undefined;
  #closing: Promise<void> | undefined;
  #initialized = false;
  #closed = false;
  #lastError?: Error;
  #stderrText = "";
  #keepAlive: NodeJS.Timeout | undefined;
  #lastSessionId?: string;

  constructor(descriptor: HarnessDescriptor, options: AcpV2HarnessOptions) {
    this.descriptor = descriptor;
    this.#options = options;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
    this.#permissionHandler = options.onPermission;
    this.#clientInfo = options.clientInfo ?? {
      name: "ateam-cli",
      title: "ATeam CLI",
      version: "0.6.0"
    };
  }

  get pid(): number | undefined {
    return this.#child?.pid;
  }

  get stderr(): string {
    return this.#stderrText;
  }

  get sessionId(): string | undefined {
    return this.#lastSessionId;
  }

  async initialize(): Promise<void> {
    if (this.#closed) {
      throw new Error(`ACP v2 harness "${this.descriptor.id}" is closed`);
    }
    if (this.#initialized) return;
    if (this.#initializing) return this.#initializing;

    this.#initializing = this.#initializeInternal().catch(async (error: unknown) => {
      await this.close();
      throw error;
    });
    try {
      await this.#initializing;
    } finally {
      this.#initializing = undefined;
    }
  }

  async prompt(options: AcpV2HarnessPromptOptions): Promise<HarnessPromptResult>;
  async prompt(options: HarnessPromptOptions): Promise<HarnessPromptResult>;
  async prompt(options: HarnessPromptOptions): Promise<HarnessPromptResult> {
    await this.initialize();
    this.#assertRunning();
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("ACP v2 prompt aborted");
    }

    let sessionId: string;
    try {
      sessionId =
        options.sessionId ??
        this.#lastSessionId ??
        (await this.#newSession(options.cwd, options.mcpServers));
    } catch (error) {
      if (error instanceof AcpV2HarnessTimeoutError) await this.close();
      throw error;
    }

    const promptOptions = options as AcpV2HarnessPromptOptions;
    const state: ActivePromptState = {
      sessionId,
      text: "",
      idle: deferred<string>()
    };
    if (promptOptions.onText) state.onText = promptOptions.onText;
    if (promptOptions.onUpdate) state.onUpdate = promptOptions.onUpdate;
    if (promptOptions.onToolUpdate) state.onToolUpdate = promptOptions.onToolUpdate;
    if (promptOptions.onPermission) state.onPermission = promptOptions.onPermission;
    this.#promptStates.set(sessionId, state);

    const controller = new AbortController();
    let timedOut = false;
    const timeoutMs = promptOptions.timeoutMs ?? this.#requestTimeoutMs;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(
        new AcpV2HarnessTimeoutError(
          `ACP v2 harness "${this.descriptor.id}" prompt timed out after ${timeoutMs}ms`
        )
      );
      void this.cancel(sessionId).catch(() => undefined);
    }, timeoutMs);
    timer.unref?.();

    const onExternalAbort = (): void => {
      controller.abort(options.signal?.reason);
      void this.cancel(sessionId).catch((error: unknown) => {
        this.#writeStderr(
          `[acp-v2:${this.descriptor.id}] cancel failed: ${errorFrom(error).message}\n`
        );
      });
    };
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      const context = this.#requireContext();
      if (options.model !== undefined) {
        await context.request(
          acp.methods.agent.session.setConfigOption,
          {
            sessionId,
            configId: options.modelConfigId ?? "model",
            type: "id",
            value: options.model
          },
          {
            cancellationSignal: controller.signal,
            stopWaitingOnCancel: true
          }
        );
      }
      const promptRequest = context.request(
        acp.methods.agent.session.prompt,
        {
          sessionId,
          prompt: [{ type: "text", text: options.prompt }],
          idempotencyKey: promptOptions.idempotencyKey ?? randomUUID()
        },
        {
          cancellationSignal: controller.signal,
          stopWaitingOnCancel: true
        }
      );
      const accepted = await waitForAbort(promptRequest, controller.signal);
      if (accepted.aborted) {
        if (timedOut) {
          throw new AcpV2HarnessTimeoutError(
            `ACP v2 harness "${this.descriptor.id}" prompt timed out after ${timeoutMs}ms`
          );
        }
        return { text: state.text, sessionId, stopReason: "cancelled", ...usageResult(state.usage) };
      }

      const idle = await waitForAbort(state.idle.promise, controller.signal);
      if (idle.aborted) {
        if (timedOut) {
          throw new AcpV2HarnessTimeoutError(
            `ACP v2 harness "${this.descriptor.id}" prompt timed out after ${timeoutMs}ms`
          );
        }
        return { text: state.text, sessionId, stopReason: "cancelled", ...usageResult(state.usage) };
      }

      return {
        text: state.text,
        sessionId,
        stopReason: idle.value,
        ...usageResult(overlayUsage(state.usage, extractUsage(accepted.value)))
      };
    } catch (error) {
      if (timedOut) {
        await this.close();
        throw new AcpV2HarnessTimeoutError(
          `ACP v2 harness "${this.descriptor.id}" prompt timed out after ${timeoutMs}ms`
        );
      }
      if (controller.signal.aborted) {
        return { text: state.text, sessionId, stopReason: "cancelled", ...usageResult(state.usage) };
      }
      throw error;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onExternalAbort);
      this.#promptStates.delete(sessionId);
    }
  }

  async cancel(sessionId: string): Promise<void> {
    if (this.#closed) return;
    const context = this.#context;
    if (!context) return;
    await context.notify(acp.methods.agent.session.cancel, { sessionId });
  }

  async close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    this.#closing = this.#closeInternal();
    try {
      await this.#closing;
    } finally {
      this.#closing = undefined;
    }
  }

  async #initializeInternal(): Promise<void> {
    this.#spawnChild();
    await this.#connect();

    const response = await this.#requestWithTimeout(
      (signal) =>
        this.#requireContext().request(
          acp.methods.agent.initialize,
          {
            protocolVersion: acp.PROTOCOL_VERSION,
            info: this.#clientInfo,
            capabilities: {}
          },
          { cancellationSignal: signal, stopWaitingOnCancel: true }
        ),
      this.#requestTimeoutMs,
      `initialize for ${this.descriptor.id}`
    );

    if (response.protocolVersion !== acp.PROTOCOL_VERSION) {
      throw new Error(
        `ACP v2 harness "${this.descriptor.id}" negotiated unsupported protocol version ${response.protocolVersion}`
      );
    }
    this.#initialized = true;
  }

  async #newSession(
    cwd: string,
    mcpServers?: readonly HarnessMcpServer[]
  ): Promise<string> {
    const v2McpServers: acp.McpServer[] = mcpServers
      ? mcpServers.map((server): acp.McpServer => {
          if ("type" in server) {
            return {
              type: "http",
              name: server.name,
              url: server.url,
              headers: server.headers
            };
          }
          return {
            type: "stdio",
            name: server.name,
            command: server.command,
            args: server.args,
            env: server.env
          };
        })
      : [];
    const response = await this.#requestWithTimeout(
      (signal) =>
        this.#requireContext().request(
          acp.methods.agent.session.new,
          {
            cwd: resolvePath(cwd),
            mcpServers: v2McpServers
          },
          { cancellationSignal: signal, stopWaitingOnCancel: true }
        ),
      this.#requestTimeoutMs,
      `session/new for ${this.descriptor.id}`
    );

    this.#lastSessionId = response.sessionId;
    return response.sessionId;
  }

  #spawnChild(): void {
    if (this.#child) return;

    const childEnv = {
      ...process.env,
      ...expandEnvironment(this.#options.env, this.descriptor.id),
      ...expandEnvironment(this.descriptor.env, this.descriptor.id)
    };
    const child = spawn(this.descriptor.command, this.descriptor.args, {
      cwd: this.#options.cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32"
    });

    if (!child.stdin || !child.stdout || !child.stderr) {
      child.kill();
      throw new Error(`Failed to open stdio pipes for ACP v2 harness "${this.descriptor.id}"`);
    }

    this.#child = child;
    child.ref?.();
    this.#keepAlive = setInterval(() => undefined, 60_000);
    this.#exit = deferred();

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => this.#writeStderr(chunk));

    child.once("error", (error) => {
      this.#lastError = error;
      if (!this.#closed) this.#clearKeepAlive();
      this.#ready?.reject(error);
      this.#finishConnection?.reject(error);
      this.#rejectPromptStates(error);
      this.#exit?.resolve({ code: null, signal: null });
    });

    child.once("exit", (code, signal) => {
      if (!this.#closed) this.#clearKeepAlive();
      if (!this.#closed) {
        const error = new Error(
          `ACP v2 harness "${this.descriptor.id}" exited unexpectedly (code=${String(code)}, signal=${String(signal)})`
        );
        this.#lastError = error;
        this.#ready?.reject(error);
        this.#finishConnection?.reject(error);
        this.#rejectPromptStates(error);
      }
      this.#exit?.resolve({ code, signal });
    });
  }

  async #connect(): Promise<void> {
    const child = this.#child;
    const stdin = child?.stdin;
    if (!child || !stdin || !child.stdout) {
      throw new Error(`ACP v2 harness "${this.descriptor.id}" did not start`);
    }

    const stream = acp.ndJsonStream(
      new WritableStream<Uint8Array>({
        write(chunk) {
          return writeChunk(stdin, chunk);
        },
        close() {
          stdin.end();
        },
        abort() {
          stdin.destroy();
        }
      }),
      readableFromChildOutput(child.stdout)
    );

    const app = acp.client({ name: "ateam-cli-acp-v2-client" });
    app.onRequest(acp.methods.client.session.requestPermission, async ({ params, signal }) => {
      const state = this.#promptStates.get(params.sessionId);
      return (await resolvePermissionRequest(
        permissionRequestFromV2(params, signal),
        state?.onPermission ?? this.#permissionHandler
      )) as unknown as acp.RequestPermissionResponse;
    });
    app.onNotification(acp.methods.client.session.update, ({ params }) => {
      this.#handleSessionUpdate(params);
    });

    this.#clientApp = app;
    const ready = deferred<void>();
    const finishConnection = deferred<void>();
    this.#ready = ready;
    this.#finishConnection = finishConnection;

    this.#connectionTask = app
      .connectWith(stream, async (context) => {
        this.#context = context;
        ready.resolve(undefined);
        await finishConnection.promise;
      })
      .catch((error: unknown) => {
        const normalized = errorFrom(error);
        if (!this.#closed) this.#lastError = normalized;
        ready.reject(normalized);
        throw normalized;
      })
      .finally(() => {
        this.#context = undefined;
        if (!ready.settled) {
          ready.reject(this.#lastError ?? new Error("ACP v2 connection closed"));
        }
      });

    void this.#connectionTask.catch(() => undefined);
    await ready.promise;
  }

  #handleSessionUpdate(notification: acp.UpdateSessionNotification): void {
    const state = this.#promptStates.get(notification.sessionId);
    const update = notification.update;

    if (update.sessionUpdate === "agent_message_chunk") {
      const content = update.content as acp.ContentBlock;
      if (content.type === "text" && state) {
        state.text += content.text;
        if (state.onText) {
          try {
            state.onText(String(content.text));
          } catch (error) {
            this.#writeStderr(
              `[acp-v2:${this.descriptor.id}] onText callback failed: ${errorFrom(error).message}\n`
            );
          }
        }
      }
    } else if (update.sessionUpdate === "agent_message" && state) {
      const blocks = Array.isArray(update.content) ? update.content : [];
      const text = blocks
        .filter(
          (block): block is acp.TextContent & { type: "text" } =>
            block.type === "text"
        )
        .map((block) => block.text)
        .join("");
      if (text.length > 0) {
        state.text += text;
        if (state.onText) {
          try {
            state.onText(text);
          } catch (error) {
            this.#writeStderr(
              `[acp-v2:${this.descriptor.id}] onText callback failed: ${errorFrom(error).message}\n`
            );
          }
        }
      }
    }

    if (update.sessionUpdate === "state_update" && update.state === "idle" && state) {
      const stopReason = update.stopReason;
      state.idle.resolve(typeof stopReason === "string" ? stopReason : "end_turn");
    }

    if (state) {
      const merged = mergeUsage(state.usage, extractUsage(update));
      if (merged) state.usage = merged;
    }

    if (state?.onUpdate) {
      try {
        state.onUpdate(update);
      } catch (error) {
        this.#writeStderr(
          `[acp-v2:${this.descriptor.id}] onUpdate callback failed: ${errorFrom(error).message}\n`
        );
      }
    }

    if (state && isToolUpdate(update) && state.onToolUpdate) {
      try {
        state.onToolUpdate(update);
      } catch (error) {
        this.#writeStderr(
          `[acp-v2:${this.descriptor.id}] onToolUpdate callback failed: ${errorFrom(error).message}\n`
        );
      }
    }
  }

  #requestWithTimeout<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    timeoutMs: number,
    label: string
  ): Promise<T> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(
        new AcpV2HarnessTimeoutError(`ACP v2 ${label} timed out after ${timeoutMs}ms`)
      );
    }, timeoutMs);
    timer.unref?.();

    return operation(controller.signal).catch((error: unknown) => {
      if (timedOut) {
        throw new AcpV2HarnessTimeoutError(
          `ACP v2 ${label} timed out after ${timeoutMs}ms`
        );
      }
      throw error;
    }).finally(() => {
      clearTimeout(timer);
    });
  }

  async #closeInternal(): Promise<void> {
    if (this.#context && this.#lastSessionId) {
      await this.#requestWithTimeout(
        (signal) =>
          this.#requireContext().request(
            acp.methods.agent.session.close,
            { sessionId: this.#lastSessionId as string },
            { cancellationSignal: signal, stopWaitingOnCancel: true }
          ),
        Math.min(this.#closeTimeoutMs, 250),
        "session/close"
      ).catch(() => undefined);
    }

    this.#finishConnection?.resolve(undefined);
    const child = this.#child;

    if (!child) {
      await this.#waitForConnectionClose(this.#closeTimeoutMs);
      this.#clearKeepAlive();
      return;
    }

    if (child.exitCode === null && child.signalCode === null) {
      child.stdin?.end();
    }
    await this.#waitForConnectionClose(this.#closeTimeoutMs);

    if (child.exitCode === null && child.signalCode === null) {
      const exitedGracefully = await this.#waitForExit(this.#closeTimeoutMs);
      if (!exitedGracefully) {
        killProcessTree(child, "SIGTERM");
        const terminated = await this.#waitForExit(this.#closeTimeoutMs);
        if (!terminated) {
          killProcessTree(child, "SIGKILL");
          await this.#waitForExit(this.#closeTimeoutMs);
        }
      }
    }

    await killRemainingProcessGroup(child);
    this.#clearKeepAlive();
    this.#child = undefined;
  }

  async #waitForConnectionClose(timeoutMs: number): Promise<void> {
    if (!this.#connectionTask) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.#connectionTask.catch(() => undefined),
        new Promise<void>((resolvePromise) => {
          timer = setTimeout(resolvePromise, timeoutMs);
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async #waitForExit(timeoutMs: number): Promise<boolean> {
    const exit = this.#exit?.promise;
    if (!exit) return true;
    if (this.#child?.exitCode !== null || this.#child?.signalCode !== null) return true;

    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        exit,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new AcpV2HarnessTimeoutError("ACP v2 child did not exit")),
            timeoutMs
          );
          timer.unref?.();
        })
      ]);
      return true;
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  #rejectPromptStates(error: Error): void {
    for (const state of this.#promptStates.values()) {
      state.idle.reject(error);
    }
  }

  #requireContext(): acp.ClientContext {
    if (!this.#context) {
      throw this.#lastError ?? new Error(`ACP v2 harness "${this.descriptor.id}" is not connected`);
    }
    return this.#context;
  }

  #assertRunning(): void {
    if (this.#closed) {
      throw new Error(`ACP v2 harness "${this.descriptor.id}" is closed`);
    }
    if (!this.#initialized) {
      throw new Error(`ACP v2 harness "${this.descriptor.id}" is not initialized`);
    }
    if (this.#lastError) throw this.#lastError;
  }

  #clearKeepAlive(): void {
    if (this.#keepAlive) {
      clearInterval(this.#keepAlive);
      this.#keepAlive = undefined;
    }
  }

  #writeStderr(chunk: string): void {
    this.#stderrText = `${this.#stderrText}${chunk}`.slice(-MAX_STDERR_CHARS);
    if (this.#options.onStderr) {
      this.#options.onStderr(chunk);
    } else if (!this.#closed) {
      process.stderr.write(chunk);
    }
  }
}

export class AcpV2HarnessFactory implements HarnessFactory {
  create(descriptor: HarnessDescriptor, options: HarnessLaunchOptions): AcpV2Harness {
    return new AcpV2Harness(descriptor, options);
  }
}

function expandEnvironment(
  env: NodeJS.ProcessEnv | Record<string, string> | undefined,
  harnessId: string
): Record<string, string> {
  if (!env) return {};
  const expanded: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    expanded[key] = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
      const resolved = process.env[name];
      if (resolved === undefined) {
        throw new Error(
          `Environment variable ${name} referenced by ACP v2 harness ${harnessId} is not set`
        );
      }
      return resolved;
    });
  }
  return expanded;
}

function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined) return;

  if (process.platform === "win32") {
    if (signal === "SIGKILL") {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore"
      });
    } else {
      child.kill(signal);
    }
    return;
  }

  try {
    process.kill(-pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // The process group may already be gone.
    }
  }
}

async function killRemainingProcessGroup(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore"
    });
    return;
  }

  killProcessTree(child, "SIGTERM");
  await new Promise<void>((resolvePromise) => {
    const timer = setTimeout(resolvePromise, 50);
    timer.unref?.();
  });
  killProcessTree(child, "SIGKILL");
}

type AbortableResult<T> =
  | { aborted: false; value: T }
  | { aborted: true };

function waitForAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal
): Promise<AbortableResult<T>> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.resolve({ aborted: true });
  }

  return new Promise<AbortableResult<T>>((resolvePromise, rejectPromise) => {
    let settled = false;
    const cleanup = (): void => signal.removeEventListener("abort", onAbort);
    const finish = (result: AbortableResult<T>): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(result);
    };
    const onAbort = (): void => finish({ aborted: true });
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => finish({ aborted: false, value }),
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (signal.aborted) resolvePromise({ aborted: true });
        else rejectPromise(error);
      }
    );
  });
}
