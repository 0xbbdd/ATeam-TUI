import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, type ChildProcess } from "node:child_process";
import { resolve as resolvePath } from "node:path";
import * as acp from "@agentclientprotocol/sdk";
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
import {
  extractCumulativeCostUSD,
  extractUsage,
  mergeUsage,
  overlayUsage
} from "./usage.js";
import {
  deferred,
  errorFrom,
  expandEnvironment,
  killProcessTree,
  killRemainingProcessGroup,
  readableFromChildOutput,
  usageResult,
  waitForAbort,
  writeChunk,
  type Deferred
} from "./harness-utils.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 2_000;
const MAX_STDERR_CHARS = 64 * 1024;

export class AcpHarnessTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AcpHarnessTimeoutError";
  }
}

export interface AcpHarnessPromptOptions extends HarnessPromptOptions {
  /** Receives session/update entries whose sessionUpdate is tool_call or tool_call_update. */
  onToolUpdate?: (update: acp.SessionUpdate) => void;
  /** Per-prompt override for the harness-level permission policy. */
  onPermission?: AcpPermissionHandler;
  /** Overrides the harness default request timeout for this prompt turn. */
  timeoutMs?: number;
}

export interface AcpHarnessOptions extends HarnessLaunchOptions {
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
  runInAsyncContext: <R>(fn: () => R) => R;
}

interface ActivePromptState extends PromptState {
  sessionId: string;
}

function isToolUpdate(update: acp.SessionUpdate): boolean {
  return update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update";
}

export class AcpHarness implements Harness {
  readonly descriptor: HarnessDescriptor;

  readonly #options: AcpHarnessOptions;
  readonly #requestTimeoutMs: number;
  readonly #closeTimeoutMs: number;
  readonly #clientInfo: NonNullable<AcpHarnessOptions["clientInfo"]>;
  readonly #permissionHandler: AcpPermissionHandler | undefined;
  readonly #promptStates = new Map<string, ActivePromptState>();
  readonly #cancelledSessions = new Set<string>();
  readonly #lastCumulativeCostBySession = new Map<string, number>();

  #child: ChildProcess | undefined;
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

  constructor(descriptor: HarnessDescriptor, options: AcpHarnessOptions) {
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
      throw new Error(`ACP harness "${this.descriptor.id}" is closed`);
    }
    if (this.#initialized) return;
    if (this.#initializing) return this.#initializing;

    this.#initializing = this.#initialize().catch(async (error: unknown) => {
      await this.close();
      throw error;
    });

    try {
      await this.#initializing;
    } finally {
      this.#initializing = undefined;
    }
  }

  async prompt(options: AcpHarnessPromptOptions): Promise<HarnessPromptResult>;
  async prompt(options: HarnessPromptOptions): Promise<HarnessPromptResult>;
  async prompt(options: HarnessPromptOptions): Promise<HarnessPromptResult> {
    await this.initialize();
    this.#assertRunning();
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("ACP prompt aborted");
    }

    let sessionId: string;
    try {
      sessionId =
        options.sessionId ??
        this.#lastSessionId ??
        (await this.#newSession(options.cwd, options.mcpServers));
    } catch (error) {
      if (error instanceof AcpHarnessTimeoutError) {
        await this.close();
      }
      throw error;
    }

    const promptOptions = options as AcpHarnessPromptOptions;
    const promptState: ActivePromptState = {
      sessionId,
      text: "",
      runInAsyncContext: AsyncLocalStorage.snapshot()
    };
    if (promptOptions.onText) promptState.onText = promptOptions.onText;
    if (promptOptions.onUpdate) promptState.onUpdate = promptOptions.onUpdate;
    if (promptOptions.onToolUpdate) promptState.onToolUpdate = promptOptions.onToolUpdate;
    if (promptOptions.onPermission) promptState.onPermission = promptOptions.onPermission;

    this.#promptStates.set(sessionId, promptState);
    try {
      const timeoutMs = promptOptions.timeoutMs ?? this.#requestTimeoutMs;
      let timedOut = false;
      const context = this.#requireContext();
      if (options.model !== undefined) {
        await this.#withTimeout(
          (signal) =>
            context.request(
              acp.methods.agent.session.setConfigOption,
              {
                sessionId,
                configId: options.modelConfigId ?? "model",
                value: options.model as string
              },
              {
                cancellationSignal: signal,
                stopWaitingOnCancel: true
              }
            ),
          timeoutMs,
          `session/set_config_option for ${this.descriptor.id}`,
          undefined,
          options.signal
        );
      }
      const request = this.#withTimeout(
        (signal) =>
          context.request(
            acp.methods.agent.session.prompt,
            {
              sessionId,
              prompt: [{ type: "text", text: options.prompt }]
            },
            {
              cancellationSignal: signal,
              stopWaitingOnCancel: true
            }
          ),
        timeoutMs,
        `session/prompt for ${this.descriptor.id}`,
        () => {
          timedOut = true;
          void this.cancel(sessionId).catch(() => undefined);
        },
        options.signal
      );
      const raced = await waitForAbort(request, options.signal);
      if (raced.aborted) {
        await this.cancel(sessionId).catch((error: unknown) => {
          this.#writeStderr(
            `[acp:${this.descriptor.id}] cancel failed: ${errorFrom(error).message}\n`
          );
        });
        // Give the agent a brief window to finish processing session/cancel
        // before the caller's finally block closes stdin / terminates the child.
        const settleWindowMs = Math.min(350, this.#closeTimeoutMs);
        let settleTimer: NodeJS.Timeout | undefined;
        await Promise.race([
          request.catch(() => undefined),
          new Promise<void>((resolvePromise) => {
            settleTimer = setTimeout(resolvePromise, settleWindowMs);
            settleTimer.unref?.();
          })
        ]).finally(() => {
          if (settleTimer) clearTimeout(settleTimer);
        });
        return {
          text: promptState.text,
          sessionId,
          stopReason: "cancelled",
          ...usageResult(promptState.usage)
        };
      }

      if (timedOut) {
        throw new AcpHarnessTimeoutError(
          `ACP harness "${this.descriptor.id}" prompt timed out after ${timeoutMs}ms`
        );
      }

      return {
        text: promptState.text,
        sessionId,
        stopReason: raced.value.stopReason,
        ...usageResult(
          overlayUsage(promptState.usage, extractUsage(raced.value))
        )
      };
    } catch (error) {
      if (error instanceof AcpHarnessTimeoutError) {
        await this.close();
      }
      throw error;
    } finally {
      this.#promptStates.delete(sessionId);
      this.#cancelledSessions.delete(sessionId);
    }
  }

  async cancel(sessionId: string): Promise<void> {
    if (this.#closed) return;
    if (this.#cancelledSessions.has(sessionId)) return;
    if (this.#child && (this.#child.exitCode !== null || this.#child.signalCode !== null)) {
      return;
    }
    const context = this.#context;
    if (!context) return;

    this.#cancelledSessions.add(sessionId);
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

  async #initialize(): Promise<void> {
    this.#spawnChild();
    await this.#connect();

    const response = await this.#withTimeout<acp.InitializeResponse>(
      (signal) =>
        this.#requireContext().request(
          acp.methods.agent.initialize,
          {
            protocolVersion: acp.PROTOCOL_VERSION,
            clientCapabilities: {
              fs: {
                readTextFile: false,
                writeTextFile: false
              }
            },
            clientInfo: this.#clientInfo
          },
          {
            cancellationSignal: signal,
            stopWaitingOnCancel: true
          }
        ),
      this.#requestTimeoutMs,
      `initialize for ${this.descriptor.id}`
    );

    if (response.protocolVersion !== acp.PROTOCOL_VERSION) {
      throw new Error(
        `ACP harness "${this.descriptor.id}" negotiated unsupported protocol version ${response.protocolVersion}`
      );
    }

    this.#initialized = true;
  }

  async #newSession(
    cwd: string,
    mcpServers?: readonly HarnessMcpServer[]
  ): Promise<string> {
    const response = await this.#withTimeout<acp.NewSessionResponse>(
      (signal) =>
        this.#requireContext().request(
          acp.methods.agent.session.new,
          {
            cwd: resolvePath(cwd),
            mcpServers: mcpServers ? [...mcpServers] : []
          },
          {
            cancellationSignal: signal,
            stopWaitingOnCancel: true
          }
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
      ...(this.#options.env ?? {}),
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
      throw new Error(`Failed to open stdio pipes for ACP harness "${this.descriptor.id}"`);
    }

    this.#child = child;
    child.ref?.();
    this.#keepAlive = setInterval(() => undefined, 60_000);
    this.#exit = deferred();

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.#writeStderr(chunk);
    });

    child.once("error", (error) => {
      this.#lastError = error;
      if (!this.#closed) this.#clearKeepAlive();
      this.#ready?.reject(error);
      this.#finishConnection?.reject(error);
      this.#exit?.resolve({ code: null, signal: null });
    });

    child.once("exit", (code, signal) => {
      if (!this.#closed) this.#clearKeepAlive();
      if (!this.#closed) {
        const error = new Error(
          `ACP harness "${this.descriptor.id}" exited unexpectedly (code=${String(code)}, signal=${String(signal)})`
        );
        this.#lastError = error;
        this.#ready?.reject(error);
        this.#finishConnection?.reject(error);
      }
      this.#exit?.resolve({ code, signal });
    });
  }

  async #connect(): Promise<void> {
    const child = this.#child;
    const stdin = child?.stdin;
    if (!child || !stdin || !child.stdout) {
      throw new Error(`ACP harness "${this.descriptor.id}" did not start`);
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

    const app = acp.client({ name: "ateam-cli-acp-client" });
    app.onRequest(
      acp.methods.client.session.requestPermission,
      async ({ params, signal }) => {
        const state = this.#promptStates.get(params.sessionId);
        const request: AcpPermissionRequest = {
          sessionId: params.sessionId,
          toolCall: params.toolCall,
          options: params.options
        };
        if (signal) request.signal = signal;
        const handler = state?.onPermission ?? this.#permissionHandler;
        if (state) {
          return state.runInAsyncContext(() =>
            resolvePermissionRequest(request, handler)
          );
        }
        return resolvePermissionRequest(request, handler);
      }
    );
    app.onNotification(acp.methods.client.session.update, ({ params }) => {
      this.#handleSessionUpdate(params);
    });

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
        if (!this.#closed) {
          this.#lastError = normalized;
        }
        ready.reject(normalized);
        throw normalized;
      })
      .finally(() => {
        this.#context = undefined;
        if (!ready.settled) {
          ready.reject(this.#lastError ?? new Error("ACP connection closed"));
        }
      });

    // Keep the rejection observed; close() awaits and reports it when relevant.
    void this.#connectionTask.catch(() => undefined);
    await ready.promise;
  }

  #handleSessionUpdate(notification: acp.SessionNotification): void {
    const state = this.#promptStates.get(notification.sessionId);
    const update = notification.update;

    if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
      state && (state.text += update.content.text);
      if (state?.onText) {
        try {
          state.onText(update.content.text);
        } catch (error) {
          this.#writeStderr(
            `[acp:${this.descriptor.id}] onText callback failed: ${errorFrom(error).message}\n`
          );
        }
      }
    }

    if (state && update.sessionUpdate === "usage_update") {
      this.#captureUsage(notification.sessionId, state, update);
    }

    if (state?.onUpdate) {
      try {
        state.onUpdate(update);
      } catch (error) {
        this.#writeStderr(
          `[acp:${this.descriptor.id}] onUpdate callback failed: ${errorFrom(error).message}\n`
        );
      }
    }

    if (state && isToolUpdate(update) && state.onToolUpdate) {
      try {
        state.onToolUpdate(update);
      } catch (error) {
        this.#writeStderr(
          `[acp:${this.descriptor.id}] onToolUpdate callback failed: ${errorFrom(error).message}\n`
        );
      }
    }
  }

  #captureUsage(sessionId: string, state: PromptState, update: unknown): void {
    const usage = extractUsage(update);
    if (!usage) return;
    const cumulative = extractCumulativeCostUSD(update);
    if (cumulative !== undefined) {
      const prior = this.#lastCumulativeCostBySession.get(sessionId) ?? 0;
      usage.costUSD = Math.max(0, cumulative - prior);
      this.#lastCumulativeCostBySession.set(sessionId, cumulative);
    }
    const merged = mergeUsage(state.usage, usage);
    if (merged) state.usage = merged;
  }

  async #withTimeout<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    timeoutMs: number,
    label: string,
    onTimeout?: () => void,
    externalSignal?: AbortSignal
  ): Promise<T> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      onTimeout?.();
      controller.abort(
        new AcpHarnessTimeoutError(`ACP ${label} timed out after ${timeoutMs}ms`)
      );
    }, timeoutMs);
    timer.unref?.();

    const onExternalAbort = (): void => {
      clearTimeout(timer);
      controller.abort(externalSignal?.reason);
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        onExternalAbort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    try {
      return await operation(controller.signal);
    } catch (error) {
      if (timedOut) {
        throw new AcpHarnessTimeoutError(`ACP ${label} timed out after ${timeoutMs}ms`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }

  async #closeInternal(): Promise<void> {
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
    if (this.#child?.exitCode !== null || this.#child?.signalCode !== null) {
      return true;
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        exit,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new AcpHarnessTimeoutError("ACP child did not exit")),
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

  #requireContext(): acp.ClientContext {
    if (!this.#context) {
      throw this.#lastError ?? new Error(`ACP harness "${this.descriptor.id}" is not connected`);
    }
    return this.#context;
  }

  #assertRunning(): void {
    if (this.#closed) {
      throw new Error(`ACP harness "${this.descriptor.id}" is closed`);
    }
    if (!this.#initialized) {
      throw new Error(`ACP harness "${this.descriptor.id}" is not initialized`);
    }
    if (this.#lastError) {
      throw this.#lastError;
    }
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

export class AcpHarnessFactory implements HarnessFactory {
  create(descriptor: HarnessDescriptor, options: HarnessLaunchOptions): AcpHarness {
    return new AcpHarness(descriptor, options);
  }
}
