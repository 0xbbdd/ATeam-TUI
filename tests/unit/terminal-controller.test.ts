import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  TuiTerminalController,
  stripAnsiControlSequences,
  type TuiTerminalProcess,
  type TuiTerminalSpawn
} from "../../src/cli/terminal-controller.js";

class FakeTerminalProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn((_signal?: NodeJS.Signals): boolean => true);

  asProcess(): TuiTerminalProcess {
    return this as unknown as TuiTerminalProcess;
  }
}

function createFakeSpawn(): {
  process: FakeTerminalProcess;
  spawn: ReturnType<typeof vi.fn<TuiTerminalSpawn>>;
} {
  const process = new FakeTerminalProcess();
  const spawn = vi.fn<TuiTerminalSpawn>(() => process.asProcess());
  return { process, spawn };
}

async function waitFor(assertion: () => void, timeoutMs = 1_000): Promise<void> {
  const started = Date.now();
  let lastError: unknown;
  while (Date.now() - started < timeoutMs) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  throw lastError;
}

describe("TuiTerminalController", () => {
  it("starts the default shell rooted at cwd and merges stdout/stderr", () => {
    const { process, spawn } = createFakeSpawn();
    const controller = new TuiTerminalController({
      root: "/work/ateam",
      spawn
    });
    const listener = vi.fn();
    controller.subscribe(listener);

    controller.start();

    expect(spawn).toHaveBeenCalledWith(
      process.platform === "win32" ? (process.env.ComSpec ?? "cmd.exe") : "/bin/bash",
      process.platform === "win32" ? [] : ["-i"],
      expect.objectContaining({
        cwd: "/work/ateam",
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        detached: process.platform !== "win32"
      })
    );
    expect(controller.getSnapshot()).toMatchObject({
      status: "running",
      cwd: "/work/ateam",
      output: ""
    });

    process.stdout.write("\u001B[32mgreen\u001B[0m");
    process.stderr.write(" stderr\n");

    expect(controller.getSnapshot().output).toBe("green stderr\n");
    expect(listener).toHaveBeenCalled();
  });

  it("writes commands to shell stdin and retains only the configured output tail", () => {
    const { process, spawn } = createFakeSpawn();
    const controller = new TuiTerminalController({
      cwd: "/tmp/project",
      maxOutputChars: 10,
      spawn
    });
    controller.start();

    expect(controller.write("printf hello\n")).toBe(true);
    process.stdin.emit("data", "printf hello\n");

    process.stdout.write("abcdefghijklm");
    expect(controller.getSnapshot().output).toBe("defghijklm");

    controller.clear();
    expect(controller.getSnapshot().output).toBe("");
  });

  it("reports exit code and signal from a terminated shell", () => {
    const { process, spawn } = createFakeSpawn();
    const controller = new TuiTerminalController({ spawn });
    controller.start();

    process.emit("exit", 7, null);

    expect(controller.getSnapshot()).toMatchObject({
      status: "exited",
      exitCode: 7,
      exitSignal: null
    });
  });

  it("stops the process and detaches output listeners", () => {
    const { process, spawn } = createFakeSpawn();
    const controller = new TuiTerminalController({ spawn });
    controller.start();
    process.stdout.write("before");

    controller.stop();

    expect(process.kill).toHaveBeenCalledWith("SIGTERM");
    expect(controller.getSnapshot()).toMatchObject({
      status: "stopped",
      output: "before"
    });
    expect(process.stdout.listenerCount("data")).toBe(0);
    expect(process.stderr.listenerCount("data")).toBe(0);

    process.stdout.write("after");
    expect(controller.getSnapshot().output).toBe("before");
  });

  it("contains stream errors instead of leaking them into the host process", () => {
    const { process, spawn } = createFakeSpawn();
    const controller = new TuiTerminalController({ spawn });
    controller.start();

    const brokenPipe = Object.assign(new Error("write EPIPE"), {
      code: "EPIPE"
    });
    expect(() => process.stdin.emit("error", brokenPipe)).not.toThrow();
    expect(controller.getSnapshot().status).toBe("running");

    controller.stop();
    expect(() => process.stdin.emit("error", brokenPipe)).not.toThrow();

    const streamError = new Error("stdout failed");
    const second = createFakeSpawn();
    const secondController = new TuiTerminalController({
      spawn: second.spawn
    });
    secondController.start();
    expect(() => second.process.stdout.emit("error", streamError)).not.toThrow();
    expect(secondController.getSnapshot()).toMatchObject({
      status: "error",
      error: "stdout failed"
    });
  });

  it("cleans CSI, OSC and unsafe terminal control sequences", () => {
    expect(
      stripAnsiControlSequences(
        "\u001B[31mred\u001B[0m \u001B]8;;https://example.com\u0007link\u001B]8;;\u0007\u0007"
      )
    ).toBe("red link");
  });

  it("ignores late child error/exit events after stop and across restarts", () => {
    const first = new FakeTerminalProcess();
    const second = new FakeTerminalProcess();
    let count = 0;
    const spawn = vi.fn<TuiTerminalSpawn>(() =>
      (count++ === 0 ? first : second).asProcess()
    );
    const controller = new TuiTerminalController({ spawn });

    controller.start();
    controller.stop();

    // A late spawn error emitted after stop() must not crash Node as an
    // unhandled 'error' event or overwrite the stopped state.
    expect(() =>
      first.emit("error", new Error("spawn ENOENT"))
    ).not.toThrow();
    expect(controller.getSnapshot().status).toBe("stopped");

    // Restart with a fresh process; stale events from the first process must
    // not corrupt the active second process.
    controller.start();
    expect(controller.getSnapshot().status).toBe("running");

    expect(() => first.emit("exit", 1, null)).not.toThrow();
    expect(() => first.stdout.emit("error", new Error("stale stdout"))).not.toThrow();
    expect(controller.getSnapshot().status).toBe("running");

    second.stderr.write(
      "bash: cannot set terminal process group (-1): Inappropriate ioctl for device\n" +
        "bash: no job control in this shell\n" +
        "real stderr\n"
    );
    expect(controller.getSnapshot().output).toBe("real stderr\n");
  });
});
