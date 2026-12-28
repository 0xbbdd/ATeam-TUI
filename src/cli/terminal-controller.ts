import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";

export type TuiTerminalStatus =
  | "idle"
  | "starting"
  | "running"
  | "exited"
  | "stopped"
  | "error";

export interface TuiTerminalSnapshot {
  readonly output: string;
  readonly status: TuiTerminalStatus;
  readonly cwd: string;
  readonly exitCode: number | null;
  readonly exitSignal: NodeJS.Signals | null;
  readonly error: string | null;
}

export interface TuiTerminalProcess {
  readonly pid?: number | undefined;
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  kill(signal?: NodeJS.Signals): boolean;
  unref?(): void;
  once(event: "error", listener: (error: Error) => void): this;
  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ): this;
  removeListener(event: "error", listener: (error: Error) => void): this;
  removeListener(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void
  ): this;
}

export interface TuiTerminalSpawnOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly stdio: readonly ["pipe", "pipe", "pipe"];
  readonly shell: false;
  readonly detached?: boolean;
}

export type TuiTerminalSpawn = (
  command: string,
  args: readonly string[],
  options: TuiTerminalSpawnOptions
) => TuiTerminalProcess;

export interface TuiTerminalControllerOptions {
  /** Working directory inherited by the interactive shell. */
  cwd?: string;
  /** Alias for cwd, useful when the terminal is rooted to a workspace. */
  root?: string;
  /** Shell executable. Defaults to ComSpec on Windows and /bin/bash elsewhere. */
  shell?: string;
  /** Shell arguments. Defaults to -i for a persistent interactive shell. */
  args?: readonly string[];
  /** Extra environment variables merged over process.env. */
  env?: NodeJS.ProcessEnv;
  /** Maximum number of sanitized output characters retained in the snapshot. */
  maxOutputChars?: number;
  /** Injection point for tests or alternate process hosts. */
  spawn?: TuiTerminalSpawn;
}

export type TuiTerminalListener = () => void;

const DEFAULT_MAX_OUTPUT_CHARS = 100_000;
const RAW_OUTPUT_HEADROOM = 8_192;
const OSC_ESCAPE_PATTERN = /\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g;
const DCS_ESCAPE_PATTERN =
  /\u001B[P^_][^\u001B\u0007]*(?:\u001B\\|\u0007)/g;
const CSI_ESCAPE_PATTERN = /(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/g;
const SHORT_ESCAPE_PATTERN = /\u001B(?:[()][0-2A-Z]|[=>c78])/g;
const UNSAFE_CONTROL_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001A\u001C-\u001F\u007F]/g;
const DETACHED_JOB_CONTROL_PATTERNS = [
  /^bash: cannot set terminal process group \([^)]*\):[^\r\n]*(?:\r?\n)?/gm,
  /^bash: no job control in this shell(?:\r?\n)?/gm
] as const;

/**
 * Remove terminal escape/control sequences while preserving printable text,
 * tabs and newlines. Carriage returns are normalized by the controller.
 */
export function stripAnsiControlSequences(value: string): string {
  return value
    .replace(OSC_ESCAPE_PATTERN, "")
    .replace(DCS_ESCAPE_PATTERN, "")
    .replace(CSI_ESCAPE_PATTERN, "")
    .replace(SHORT_ESCAPE_PATTERN, "")
    .replace(UNSAFE_CONTROL_PATTERN, "");
}

/**
 * Owns a long-lived interactive shell and exposes an immutable, subscribable
 * snapshot to the TUI. stdout and stderr are intentionally merged in arrival
 * order because a terminal presents a single output stream.
 */
export class TuiTerminalController {
  readonly #listeners = new Set<TuiTerminalListener>();
  readonly #spawn: TuiTerminalSpawn;
  readonly #shell: string;
  readonly #args: readonly string[];
  readonly #env: NodeJS.ProcessEnv;
  readonly #maxOutputChars: number;
  #cwd: string;
  #process: TuiTerminalProcess | undefined;
  #detachActiveProcess: (() => void) | undefined;
  #rawOutput = "";
  #snapshot: TuiTerminalSnapshot;

  readonly subscribe = (listener: TuiTerminalListener): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): TuiTerminalSnapshot => this.#snapshot;

  constructor(options: TuiTerminalControllerOptions = {}) {
    const requestedMax = Math.floor(
      options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS
    );
    this.#maxOutputChars = Number.isFinite(requestedMax)
      ? Math.max(1, requestedMax)
      : DEFAULT_MAX_OUTPUT_CHARS;
    this.#cwd = options.root ?? options.cwd ?? process.cwd();
    this.#shell = options.shell ?? defaultShell();
    this.#args =
      options.args ?? (process.platform === "win32" ? [] : ["-i"]);
    this.#env = {
      ...process.env,
      TERM: process.env.TERM ?? "xterm-256color",
      ...options.env
    };
    this.#spawn = options.spawn ?? defaultSpawn;
    this.#snapshot = {
      output: "",
      status: "idle",
      cwd: this.#cwd,
      exitCode: null,
      exitSignal: null,
      error: null
    };
  }

  start(): void {
    if (
      this.#process !== undefined ||
      this.#snapshot.status === "starting" ||
      this.#snapshot.status === "running"
    ) {
      return;
    }

    this.#updateSnapshot({
      ...this.#snapshot,
      status: "starting",
      exitCode: null,
      exitSignal: null,
      error: null
    });

    let child: TuiTerminalProcess;
    try {
      child = this.#spawn(this.#shell, this.#args, {
        cwd: this.#cwd,
        env: this.#env,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        detached: process.platform !== "win32"
      });
    } catch (error: unknown) {
      this.#updateSnapshot({
        ...this.#snapshot,
        status: "error",
        error: errorMessage(error)
      });
      return;
    }

    const onStdout = (chunk: Buffer | string): void => {
      if (this.#process !== child) return;
      this.#appendOutput(chunk.toString());
    };
    const onStderr = (chunk: Buffer | string): void => {
      if (this.#process !== child) return;
      this.#appendOutput(stripDetachedJobControlNoise(chunk.toString()));
    };
    const onStdinError = (error: Error): void => {
      if (this.#process !== child) return;
      this.#handleStreamError(error, true);
    };
    const onStdoutError = (error: Error): void => {
      if (this.#process !== child) return;
      this.#handleStreamError(error, false);
    };
    const onStderrError = (error: Error): void => {
      if (this.#process !== child) return;
      this.#handleStreamError(error, false);
    };
    const onError = (error: Error): void => {
      if (this.#process !== child) return;
      this.#detachActive();
      this.#process = undefined;
      this.#updateSnapshot({
        ...this.#snapshot,
        status: "error",
        error: error.message
      });
    };
    const onExit = (
      code: number | null,
      signal: NodeJS.Signals | null
    ): void => {
      if (this.#process !== child) return;
      this.#detachActive();
      this.#process = undefined;
      this.#updateSnapshot({
        ...this.#snapshot,
        status: "exited",
        exitCode: code,
        exitSignal: signal,
        error: null
      });
    };

    this.#process = child;
    this.#detachActiveProcess = () => {
      child.stdout?.removeListener("data", onStdout);
      child.stderr?.removeListener("data", onStderr);
      child.removeListener("exit", onExit);
      // Keep error listeners attached on both the child and its streams until
      // GC: Node can emit async spawn errors or EPIPE after end()/kill(), and
      // removing the last "error" listener would crash the host TUI. The
      // handlers check `this.#process !== child` so stale errors are ignored.
    };

    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.stdin?.on("error", onStdinError);
    child.stdout?.on("error", onStdoutError);
    child.stderr?.on("error", onStderrError);
    child.once("error", onError);
    child.once("exit", onExit);
    this.#updateSnapshot({ ...this.#snapshot, status: "running" });
  }

  write(data: string): boolean {
    const stdin = this.#process?.stdin;
    if (stdin === null || stdin === undefined || this.#snapshot.status !== "running") {
      return false;
    }

    try {
      stdin.write(data);
      return true;
    } catch (error: unknown) {
      this.#updateSnapshot({
        ...this.#snapshot,
        status: "error",
        error: errorMessage(error)
      });
      return false;
    }
  }

  /**
   * Stop the shell and detach every stream/process listener. The retained output
   * remains visible so the panel can still show the last terminal transcript.
   */
  stop(): void {
    const child = this.#process;

    if (child !== undefined) {
      this.#process = undefined;
      this.#detachActive();
      try {
        child.stdin?.end();
      } catch {
        // The stream may already be closed; killing the shell still matters.
      }
      if (
        process.platform !== "win32" &&
        typeof child.pid === "number" &&
        child.pid > 0
      ) {
        const pid = child.pid;
        try {
          process.kill(-pid, "SIGHUP");
        } catch {
          // Ignore ESRCH/EPERM when the process group already exited.
        }
        try {
          process.kill(-pid, "SIGTERM");
        } catch {
          // Ignore ESRCH/EPERM when the process group already exited.
        }
        const escalate = setTimeout(() => {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // Ignore already exited.
          }
        }, 200);
        escalate.unref?.();
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore ESRCH and other races after a natural shell exit.
      }
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // Ignore stream destruction failures.
      }
      try {
        child.unref?.();
      } catch {
        // Ignore unref failures on mocked/exited child processes.
      }
    }

    if (
      child !== undefined ||
      this.#snapshot.status === "starting" ||
      this.#snapshot.status === "running"
    ) {
      this.#updateSnapshot({
        ...this.#snapshot,
        status: "stopped",
        exitCode: null,
        exitSignal: null,
        error: null
      });
    }
  }

  clear(): void {
    this.#rawOutput = "";
    if (this.#snapshot.output.length === 0) return;
    this.#updateSnapshot({ ...this.#snapshot, output: "" });
  }

  /** Update the root directory; a live shell is restarted in the new cwd. */
  setCwd(cwd: string): void {
    if (cwd === this.#cwd) return;
    const restart = this.#snapshot.status === "running";
    if (restart) this.stop();
    this.#cwd = cwd;
    this.#updateSnapshot({ ...this.#snapshot, cwd });
    if (restart) this.start();
  }

  readonly #handleStreamError = (
    error: Error,
    ignoreBrokenPipe: boolean
  ): void => {
    if (
      this.#process === undefined ||
      (ignoreBrokenPipe && isBrokenPipe(error))
    ) {
      return;
    }
    this.#updateSnapshot({
      ...this.#snapshot,
      status: "error",
      error: error.message
    });
  };

  #appendOutput(text: string): void {
    if (text.length === 0) return;
    const maxRaw = this.#maxOutputChars + RAW_OUTPUT_HEADROOM;
    const raw = `${this.#rawOutput}${text}`;
    this.#rawOutput = raw.length > maxRaw ? raw.slice(-maxRaw) : raw;

    const sanitized = stripAnsiControlSequences(this.#rawOutput)
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n");
    const output =
      sanitized.length > this.#maxOutputChars
        ? sanitized.slice(-this.#maxOutputChars)
        : sanitized;
    if (output === this.#snapshot.output) return;
    this.#updateSnapshot({ ...this.#snapshot, output });
  }

  #detachActive(): void {
    const detach = this.#detachActiveProcess;
    this.#detachActiveProcess = undefined;
    detach?.();
  }

  #updateSnapshot(snapshot: TuiTerminalSnapshot): void {
    this.#snapshot = snapshot;
    for (const listener of [...this.#listeners]) listener();
  }
}

function defaultShell(): string {
  return process.platform === "win32"
    ? (process.env.ComSpec ?? "cmd.exe")
    : "/bin/bash";
}

const defaultSpawn: TuiTerminalSpawn = (command, args, options) =>
  spawn(command, [...args], {
    ...options,
    detached: options.detached ?? process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"]
  }) as unknown as TuiTerminalProcess;

function stripDetachedJobControlNoise(text: string): string {
  let cleaned = text;
  for (const pattern of DETACHED_JOB_CONTROL_PATTERNS) {
    cleaned = cleaned.replace(pattern, "");
  }
  return cleaned;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isBrokenPipe(error: Error): boolean {
  return (
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "EPIPE"
  );
}
