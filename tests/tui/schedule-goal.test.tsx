import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import {
  ATeamApp,
  createTuiStore,
  type GoalVerifyRunner,
  type TuiRunGoal
} from "../../src/tui/index.js";

afterEach(() => {
  cleanup();
});

async function waitFor(
  assertion: () => void,
  timeoutMs = 2_000
): Promise<void> {
  const started = Date.now();
  let lastError: unknown;
  while (Date.now() - started < timeoutMs) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }
  throw lastError;
}

function frame(instance: ReturnType<typeof render>): string {
  return instance.lastFrame() ?? "";
}

function submitLine(
  instance: ReturnType<typeof render>,
  line: string
): void {
  instance.stdin.write(line);
  instance.stdin.write("\r");
}

describe("ATeamApp /schedule and /goal commands", () => {
  it("schedules a one-shot timer with /schedule and executes it automatically when due", async () => {
    const store = createTuiStore({ cwd: "/repo", plannerHarness: "codex" });
    const runGoal = vi.fn<TuiRunGoal>(async (goal) => ({
      status: "completed",
      summary: `Executed: ${goal}`
    }));

    const instance = render(
      <ATeamApp
        store={store}
        cwd="/repo"
        runGoal={runGoal}
        viewport={{ columns: 110, rows: 32 }}
      />
    );

    submitLine(instance, "/schedule in 120ms check build status");

    await waitFor(() => {
      expect(frame(instance)).toContain("Scheduled sch-1");
    });

    await waitFor(() => {
      expect(runGoal).toHaveBeenCalledTimes(1);
      expect(runGoal.mock.calls[0]?.[0]).toBe("check build status");
      expect(frame(instance)).toContain("Schedule sch-1 triggered");
      expect(frame(instance)).toContain("Executed: check build status");
    });
  });

  it("queues a triggered /schedule prompt if a run is already active", async () => {
    const store = createTuiStore({ cwd: "/repo", plannerHarness: "codex" });
    let releaseFirst!: () => void;
    const calls: string[] = [];
    const runGoal = vi.fn<TuiRunGoal>(async (goal) => {
      calls.push(goal);
      if (calls.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return { status: "completed", summary: `Done: ${goal}` };
    });

    const instance = render(
      <ATeamApp
        store={store}
        cwd="/repo"
        runGoal={runGoal}
        viewport={{ columns: 110, rows: 32 }}
      />
    );

    // Schedule first, then immediately start a busy turn before the timer fires.
    submitLine(instance, "/schedule in 120ms follow-up cron task");
    await waitFor(() => {
      expect(frame(instance)).toContain("Scheduled sch-1");
    });

    submitLine(instance, "long primary task");
    await waitFor(() => {
      expect(calls).toEqual(["long primary task"]);
      expect(store.getSnapshot().busy).toBe(true);
    });

    // Wait for timer to fire while primary task is still busy -> must queue, not interrupt.
    await waitFor(() => {
      expect(store.getSnapshot().queuedPrompts.length).toBe(1);
      expect(store.getSnapshot().queuedPrompts[0]?.text).toBe(
        "follow-up cron task"
      );
    });

    releaseFirst();

    await waitFor(() => {
      expect(calls).toEqual(["long primary task", "follow-up cron task"]);
    });
  });

  it("supports /schedule list, pause, resume, and cancel", async () => {
    const store = createTuiStore({ cwd: "/repo", plannerHarness: "codex" });
    const runGoal = vi.fn<TuiRunGoal>(async () => ({
      status: "completed",
      summary: "ok"
    }));

    const instance = render(
      <ATeamApp
        store={store}
        cwd="/repo"
        runGoal={runGoal}
        viewport={{ columns: 110, rows: 32 }}
      />
    );

    submitLine(instance, '/schedule cron "*/5 * * * *" --max 3 patrol CI');
    await waitFor(() => {
      expect(frame(instance)).toContain("Scheduled sch-1");
      expect(frame(instance)).toContain("Schedules (1)");
    });

    submitLine(instance, "/schedule pause sch-1");
    await waitFor(() => {
      expect(frame(instance)).toContain("Paused schedule sch-1");
    });

    submitLine(instance, "/schedule resume sch-1");
    await waitFor(() => {
      expect(frame(instance)).toContain("Resumed schedule sch-1");
    });

    submitLine(instance, "/schedule cancel sch-1");
    await waitFor(() => {
      expect(frame(instance)).toContain("Cancelled schedule sch-1");
      expect(frame(instance)).not.toContain("Schedules (1)");
    });
  });

  it("runs /goal across multiple rounds until --verify passes with exit code 0", async () => {
    const store = createTuiStore({ cwd: "/repo", plannerHarness: "codex" });
    const goalPrompts: string[] = [];
    const runGoal = vi.fn<TuiRunGoal>(async (prompt) => {
      goalPrompts.push(prompt);
      if (goalPrompts.length === 1) {
        return {
          status: "completed",
          summary: "Implemented initial fix.\nGOAL_STATUS: ACHIEVED"
        };
      }
      return {
        status: "completed",
        summary: "Fixed remaining edge case.\nGOAL_STATUS: ACHIEVED\nGOAL_NOTES: All checks green"
      };
    });

    let verifyCalls = 0;
    const runVerifyCommand = vi.fn<GoalVerifyRunner>(async () => {
      verifyCalls += 1;
      if (verifyCalls === 1) {
        return { exitCode: 1, output: "FAIL: expected 42 received 41" };
      }
      return { exitCode: 0, output: "PASS: 193/193 tests" };
    });

    const instance = render(
      <ATeamApp
        store={store}
        cwd="/repo"
        runGoal={runGoal}
        runVerifyCommand={runVerifyCommand}
        viewport={{ columns: 115, rows: 34 }}
      />
    );

    submitLine(instance, '/goal --max 3 --verify "pnpm test" fix calculator bug');

    await waitFor(() => {
      expect(runGoal).toHaveBeenCalledTimes(2);
      expect(runVerifyCommand).toHaveBeenCalledTimes(2);
      expect(goalPrompts[0]).toContain("AUTONOMOUS GOAL MODE — Round 1/3");
      expect(goalPrompts[1]).toContain("Continuation Round 2/3");
      expect(goalPrompts[1]).toContain("expected 42 received 41");
      expect(frame(instance)).toContain("Goal achieved and verification passed");
    });
  });

  it("supports /goal pause after current round and /goal resume to finish", async () => {
    const store = createTuiStore({ cwd: "/repo", plannerHarness: "codex" });
    let releaseRound1!: () => void;
    let calls = 0;
    const runGoal = vi.fn<TuiRunGoal>(async () => {
      calls += 1;
      if (calls === 1) {
        await new Promise<void>((resolve) => {
          releaseRound1 = resolve;
        });
        return {
          status: "completed",
          summary: "Halfway done.\nGOAL_STATUS: CONTINUE"
        };
      }
      return {
        status: "completed",
        summary: "Completed everything.\nGOAL_STATUS: ACHIEVED"
      };
    });

    const instance = render(
      <ATeamApp
        store={store}
        cwd="/repo"
        runGoal={runGoal}
        viewport={{ columns: 115, rows: 34 }}
      />
    );

    submitLine(instance, "/goal --max 4 migrate storage layer");
    await waitFor(() => {
      expect(calls).toBe(1);
      expect(frame(instance)).toContain("Goal [running · 1/4]");
    });

    submitLine(instance, "/goal pause");
    await waitFor(() => {
      expect(frame(instance)).toContain("Goal will pause after round 1/4");
    });

    releaseRound1();

    await waitFor(() => {
      expect(frame(instance)).toContain("Goal [paused · 1/4]");
    });
    expect(calls).toBe(1);

    submitLine(instance, "/goal resume");
    await waitFor(() => {
      expect(calls).toBe(2);
      expect(frame(instance)).toContain("Goal achieved in 2 rounds");
    });
  });
});
