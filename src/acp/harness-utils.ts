import { spawnSync, type ChildProcess } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type { HarnessUsage } from "../adapters/types.js";

export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly settled: boolean;
  resolve(value: T): void;
  reject(error: unknown): void;
}

export function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (error: unknown) => void;
  let isSettled = false;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });

  return {
    promise,
    get settled(): boolean {
      return isSettled;
    },
    resolve(value: T): void {
      if (isSettled) return;
      isSettled = true;
      resolvePromise(value);
    },
    reject(error: unknown): void {
      if (isSettled) return;
      isSettled = true;
      rejectPromise(error);
    }
  };
}

export function usageResult(
  usage: HarnessUsage | undefined
): { usage?: HarnessUsage } {
  return usage === undefined ? {} : { usage };
}

export function errorFrom(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

export function writeChunk(stream: Writable, chunk: Uint8Array): Promise<void> {
  if (stream.destroyed || !stream.writable) {
    return Promise.reject(new Error("ACP harness stdin is closed"));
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

export function readableFromChildOutput(
  output: Readable
): ReadableStream<Uint8Array> {
  let closed = false;
  let onData: ((chunk: Buffer | string) => void) | undefined;
  let onEnd: (() => void) | undefined;
  let onError: ((error: Error) => void) | undefined;

  const detach = (): void => {
    if (onData) output.off("data", onData);
    if (onEnd) output.off("end", onEnd);
    if (onError) output.off("error", onError);
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      onData = (chunk: Buffer | string): void => {
        if (closed) return;
        const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        try {
          controller.enqueue(new Uint8Array(bytes));
        } catch {
          closed = true;
          detach();
        }
      };
      onEnd = (): void => {
        if (closed) return;
        closed = true;
        detach();
        try {
          controller.close();
        } catch {
          // The stream may already have been cancelled by the SDK.
        }
      };
      onError = (error: Error): void => {
        if (closed) return;
        closed = true;
        detach();
        try {
          controller.error(error);
        } catch {
          // The stream may already have been cancelled by the SDK.
        }
      };

      output.on("data", onData);
      output.once("end", onEnd);
      output.once("error", onError);
    },
    cancel() {
      closed = true;
      detach();
      output.destroy();
    }
  });
}

export function expandEnvironment(
  env: Record<string, string> | undefined,
  harnessId: string
): Record<string, string> {
  if (!env) return {};
  const expanded: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    expanded[key] = value.replace(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g,
      (_match, name: string) => {
        const resolved = process.env[name];
        if (resolved === undefined) {
          throw new Error(
            `Environment variable ${name} referenced by harness ${harnessId} is not set`
          );
        }
        return resolved;
      }
    );
  }
  return expanded;
}

export function killProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals
): void {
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

export async function killRemainingProcessGroup(
  child: ChildProcess
): Promise<void> {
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

export type AbortableResult<T> =
  | { aborted: false; value: T }
  | { aborted: true };

export function waitForAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined
): Promise<AbortableResult<T>> {
  if (!signal) return promise.then((value) => ({ aborted: false, value }));
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.resolve({ aborted: true });
  }

  return new Promise<AbortableResult<T>>((resolvePromise, rejectPromise) => {
    let settled = false;
    const cleanup = (): void => {
      signal.removeEventListener("abort", onAbort);
    };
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
        if (signal.aborted) {
          resolvePromise({ aborted: true });
        } else {
          rejectPromise(error);
        }
      }
    );
  });
}
