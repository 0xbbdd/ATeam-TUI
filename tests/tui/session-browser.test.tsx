import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import {
  SessionBrowser,
  formatRunTime,
  runStatusPresentation,
  truncateText,
  type TuiRunSummary
} from "../../src/tui/session-browser.js";

afterEach(() => {
  cleanup();
});

function waitFor(assertion: () => void, timeoutMs = 1_000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = (): void => {
      try {
        assertion();
        resolve();
      } catch (error: unknown) {
        if (Date.now() - started >= timeoutMs) {
          reject(error);
          return;
        }
        setTimeout(poll, 10);
      }
    };
    poll();
  });
}

function frame(instance: ReturnType<typeof render>): string {
  return instance.lastFrame() ?? "";
}

function lineContaining(output: string, text: string): string {
  return output.split("\n").find((line) => line.includes(text)) ?? "";
}

function run(
  id: string,
  status: string,
  goal: string,
  createdAt = "2026-12-12T10:00:00.000Z"
): TuiRunSummary {
  return { id, status, goal, createdAt };
}

const runs = [
  run("run-complete", "completed", "Keep the release branch healthy"),
  run("run-active", "running", "Implement the session browser"),
  run(
    "run-failed",
    "failed",
    "Investigate a very long failed session goal that must be truncated"
  )
];

describe("SessionBrowser", () => {
  it("renders a compact explorer with count, active run, status and metadata", async () => {
    const onFocus = vi.fn();
    const app = render(
      <SessionBrowser
        runs={runs}
        activeRunId="run-active"
        focused
        height={12}
        width={54}
        onOpenRun={vi.fn()}
        onFocus={onFocus}
        onClose={vi.fn()}
      />
    );

    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("Sessions");
      expect(output).toContain("Sessions 3");
      expect(output).toContain("completed");
      expect(output).toContain("running");
      expect(output).toContain("failed");
      expect(
        lineContaining(output, "Implement the session")
      ).toContain("›");
      expect(onFocus).toHaveBeenCalledTimes(1);
    });

    expect(truncateText("abcdefgh", 5)).toBe("abcd…");
    expect(truncateText("abcdefgh", 5, "middle")).toBe("ab…gh");
    expect(runStatusPresentation("failed")).toMatchObject({
      icon: "✗",
      color: "red"
    });

    const now = new Date("2026-12-12T12:00:00.000Z");
    expect(formatRunTime("2026-12-12T11:42:00.000Z", now)).toBe("18m");
    expect(formatRunTime("2026-12-11T12:00:00.000Z", now)).toBe("1d");
    expect(formatRunTime("2026-12-01T12:00:00.000Z", now)).toBe("12-01");
  });

  it("moves the selection and handles open, refresh, blur and close shortcuts", async () => {
    const onOpenRun = vi.fn();
    const onRefresh = vi.fn();
    const onClose = vi.fn();
    const onBlur = vi.fn();
    const app = render(
      <SessionBrowser
        runs={runs}
        activeRunId="run-active"
        focused
        height={12}
        width={54}
        onOpenRun={onOpenRun}
        onFocus={vi.fn()}
        onClose={onClose}
        onRefresh={onRefresh}
        onBlur={onBlur}
      />
    );

    await waitFor(() =>
      expect(
        lineContaining(frame(app), "Implement the session")
      ).toContain("›")
    );

    app.stdin.write("\u001B[B");
    await waitFor(() =>
      expect(
        lineContaining(frame(app), "Investigate a very")
      ).toContain("›")
    );

    app.stdin.write("\r");
    await waitFor(() =>
      expect(onOpenRun).toHaveBeenCalledWith(runs[2])
    );

    app.stdin.write("r");
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));

    app.stdin.write("\u001B");
    await waitFor(() => expect(onBlur).toHaveBeenCalledTimes(1));
    expect(onClose).not.toHaveBeenCalled();

    app.stdin.write("c");
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("shows a friendly empty state and does not open a missing run", async () => {
    const onOpenRun = vi.fn();
    const onClose = vi.fn();
    const app = render(
      <SessionBrowser
        runs={[]}
        focused
        height={7}
        width={36}
        onOpenRun={onOpenRun}
        onFocus={vi.fn()}
        onClose={onClose}
      />
    );

    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("No sessions yet.");
      expect(output).toContain("Start a run from Chat.");
    });

    app.stdin.write("\r");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onOpenRun).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("ignores keyboard shortcuts while unfocused", async () => {
    const onOpenRun = vi.fn();
    const onRefresh = vi.fn();
    const onClose = vi.fn();
    const onFocus = vi.fn();
    const app = render(
      <SessionBrowser
        runs={runs}
        activeRunId="run-active"
        focused={false}
        height={12}
        width={54}
        onOpenRun={onOpenRun}
        onFocus={onFocus}
        onClose={onClose}
        onRefresh={onRefresh}
      />
    );

    await waitFor(() => expect(frame(app)).toContain("Sessions"));
    app.stdin.write("\u001B[B");
    app.stdin.write("\r");
    app.stdin.write("r");
    app.stdin.write("c");
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(onOpenRun).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(onFocus).not.toHaveBeenCalled();
  });

  it("supports clicking rows, header actions (+, refresh, close), and wheel scrolling", async () => {
    const onOpenRun = vi.fn();
    const onRefresh = vi.fn();
    const onNewSession = vi.fn();
    const onClose = vi.fn();
    const onFocus = vi.fn();
    const app = render(
      <SessionBrowser
        runs={runs}
        activeRunId="run-complete"
        focused={false}
        height={12}
        width={54}
        onOpenRun={onOpenRun}
        onFocus={onFocus}
        onClose={onClose}
        onRefresh={onRefresh}
        onNewSession={onNewSession}
      />
    );

    const clickMatch = (needle: string): void => {
      const lines = frame(app).split("\n");
      const rowIndex = lines.findIndex((line) => line.includes(needle));
      const colIndex = lines[rowIndex]?.indexOf(needle) ?? -1;
      expect(rowIndex).toBeGreaterThanOrEqual(0);
      expect(colIndex).toBeGreaterThanOrEqual(0);
      const col = colIndex + 1;
      const row = rowIndex + 1;
      app.stdin.write(`\u001B[<0;${col};${row}M\u001B[<0;${col};${row}m`);
    };

    await waitFor(() => expect(frame(app)).toContain("Implement the session"));

    // Click second session row directly -> focuses and opens that session.
    clickMatch("Implement the session");
    await waitFor(() => {
      expect(onFocus).toHaveBeenCalled();
      expect(onOpenRun).toHaveBeenCalledWith(runs[1]);
    });

    // Wheel down over the panel moves selection to the third session.
    app.stdin.write("\u001B[<65;5;5M");
    await waitFor(() =>
      expect(lineContaining(frame(app), "Investigate a very")).toContain("›")
    );
    // Wheel up moves selection back to the second session.
    app.stdin.write("\u001B[<64;5;5M");
    await waitFor(() =>
      expect(lineContaining(frame(app), "Implement the session")).toContain("›")
    );

    // Click header action buttons: +, ↻, ×.
    clickMatch("+");
    await waitFor(() => expect(onNewSession).toHaveBeenCalledTimes(1));

    clickMatch("↻");
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));

    clickMatch("×");
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("renders nested Task Group workers and supports keyboard and mouse selection", async () => {
    const onOpenRun = vi.fn();
    const onSelectWorker = vi.fn();
    const app = render(
      <SessionBrowser
        runs={runs}
        activeRunId="run-active"
        taskGroupWorkers={[
          {
            taskId: "t1",
            title: "Build OAuth middleware",
            role: "coder",
            status: "running",
            kind: "worker",
            busy: false,
            messageCount: 2
          },
          {
            taskId: "btw-1",
            title: "BTW: Check progress",
            role: "researcher",
            status: "completed",
            kind: "observer",
            busy: false,
            messageCount: 2
          }
        ]}
        activeWorkerTaskId={null}
        focused
        height={16}
        width={54}
        onOpenRun={onOpenRun}
        onSelectWorker={onSelectWorker}
        onFocus={vi.fn()}
        onClose={vi.fn()}
      />
    );

    await waitFor(() => {
      const output = frame(app);
      expect(output).toContain("Sessions 3 · 2w");
      expect(output).toContain("├─");
      expect(output).toContain("coder");
      expect(output).toContain("Build OAuth middleware");
      expect(output).toContain("└─");
      expect(output).toContain("◎");
      expect(output).toContain("BTW: Check progress");
    });

    // Active run starts selected; pressing Down moves to worker t1, Enter opens it.
    app.stdin.write("\u001B[B");
    await waitFor(() =>
      expect(lineContaining(frame(app), "Build OAuth middleware")).toContain("›")
    );
    app.stdin.write("\r");
    await waitFor(() => expect(onSelectWorker).toHaveBeenCalledWith("t1"));

    // Clicking the observer child row directly opens btw-1.
    const lines = frame(app).split("\n");
    const btwRow = lines.findIndex((line) => line.includes("BTW: Check progress"));
    const btwCol = lines[btwRow]?.indexOf("BTW:") ?? -1;
    expect(btwRow).toBeGreaterThanOrEqual(0);
    expect(btwCol).toBeGreaterThanOrEqual(0);
    app.stdin.write(
      `\u001B[<0;${btwCol + 1};${btwRow + 1}M\u001B[<0;${btwCol + 1};${btwRow + 1}m`
    );
    await waitFor(() => expect(onSelectWorker).toHaveBeenCalledWith("btw-1"));

    // Clicking the Task Group root row opens the Planner conversation for run-active.
    const rootRow = lines.findIndex((line) => line.includes("Implement the session"));
    const rootCol = lines[rootRow]?.indexOf("Implement") ?? -1;
    expect(rootRow).toBeGreaterThanOrEqual(0);
    expect(rootCol).toBeGreaterThanOrEqual(0);
    app.stdin.write(
      `\u001B[<0;${rootCol + 1};${rootRow + 1}M\u001B[<0;${rootCol + 1};${rootRow + 1}m`
    );
    await waitFor(() => expect(onOpenRun).toHaveBeenCalledWith(runs[1]));
  });
});
