import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TuiTerminalController,
  type TuiTerminalProcess,
  type TuiTerminalSpawn
} from "../../src/cli/terminal-controller.js";
import { TerminalPanel } from "../../src/tui/terminal-panel.js";

class FakeTerminalProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn((_signal?: NodeJS.Signals): boolean => true);

  asProcess(): TuiTerminalProcess {
    return this as unknown as TuiTerminalProcess;
  }
}

afterEach(() => {
  cleanup();
});

async function waitFor(assertion: () => void, timeoutMs = 1_000): Promise<void> {
  const started = Date.now();
  let lastError: unknown;
  while (Date.now() - started < timeoutMs) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw lastError;
}

function frame(instance: ReturnType<typeof render>): string {
  return instance.lastFrame() ?? "";
}

function setup() {
  const process = new FakeTerminalProcess();
  const spawn = vi.fn<TuiTerminalSpawn>(() => process.asProcess());
  const controller = new TuiTerminalController({
    cwd: "/work/ateam",
    maxOutputChars: 200,
    spawn
  });
  return { process, spawn, controller };
}

describe("TerminalPanel", () => {
  it("renders shell status/output and submits command input", async () => {
    const { process, spawn, controller } = setup();
    const onFocus = vi.fn();
    const app = render(
      <TerminalPanel
        focused
        height={9}
        width={80}
        controller={controller}
        onFocus={onFocus}
        onClose={() => {}}
      />
    );

    await waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    expect(onFocus).toHaveBeenCalledTimes(1);
    expect(frame(app)).toContain("Terminal");
    expect(frame(app)).toContain("running");
    expect(frame(app)).toContain("/work/ateam");

    process.stdout.write("\u001B[32mready\u001B[0m\n");
    await waitFor(() => expect(frame(app)).toContain("ready"));

    app.stdin.write("echo hi");
    app.stdin.write("\r");
    await waitFor(() => expect(frame(app)).toContain("sent: echo hi"));
    expect(process.stdin.read()?.toString()).toBe("echo hi\n");
  });

  it("bounds very long terminal lines before rendering", async () => {
    const { process, controller } = setup();
    const app = render(
      <TerminalPanel
        focused
        height={9}
        width={60}
        controller={controller}
        onFocus={() => {}}
        onClose={() => {}}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("running"));

    process.stdout.write(`${"x".repeat(4_000)}\n`);
    await waitFor(() => expect(frame(app)).toContain("…"));

    const longestLine = Math.max(
      ...frame(app)
        .split("\n")
        .map((line) => line.length)
    );
    expect(longestLine).toBeLessThanOrEqual(60);
  });

  it("keeps printable c commands as input and closes through Ctrl+W", async () => {
    const { process, controller } = setup();
    const onClose = vi.fn();
    const app = render(
      <TerminalPanel
        focused
        controller={controller}
        onFocus={() => {}}
        onClose={onClose}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("running"));

    process.stdout.write("visible output");
    await waitFor(() => expect(frame(app)).toContain("visible output"));

    app.stdin.write("\u000C");
    await waitFor(() => expect(frame(app)).toContain("Terminal cleared"));
    expect(frame(app)).not.toContain("visible output");

    app.stdin.write("cd src");
    await waitFor(() => expect(frame(app)).toContain("cd src"));
    expect(onClose).not.toHaveBeenCalled();

    app.stdin.write("\u0017");
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("calls onBlur on Escape and stops silently when focus is lost", async () => {
    const { process, controller } = setup();
    const onBlur = vi.fn();
    const app = render(
      <TerminalPanel
        focused
        controller={controller}
        onFocus={() => {}}
        onBlur={onBlur}
        onClose={() => {}}
      />
    );
    await waitFor(() => expect(frame(app)).toContain("running"));

    app.stdin.write("\u001B");
    await waitFor(() => expect(onBlur).toHaveBeenCalledTimes(1));

    app.rerender(
      <TerminalPanel
        focused={false}
        controller={controller}
        onFocus={() => {}}
        onBlur={onBlur}
        onClose={() => {}}
      />
    );
    await waitFor(() => {
      expect(process.kill).toHaveBeenCalledWith("SIGTERM");
      expect(frame(app)).toContain("stopped");
    });
  });

  it("detaches the shell and listeners on unmount", async () => {
    const { process, controller } = setup();
    const app = render(
      <TerminalPanel
        focused
        controller={controller}
        onFocus={() => {}}
        onClose={() => {}}
      />
    );
    await waitFor(() => expect(process.stdout.listenerCount("data")).toBe(1));

    app.unmount();

    expect(process.kill).toHaveBeenCalledWith("SIGTERM");
    expect(process.stdout.listenerCount("data")).toBe(0);
    expect(process.stderr.listenerCount("data")).toBe(0);
  });
});
