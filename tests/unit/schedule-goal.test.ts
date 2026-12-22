import { describe, expect, it, vi } from "vitest";
import {
  ScheduleManager,
  buildGoalRoundPrompt,
  evaluateGoalRoundOutcome,
  extractGoalMarkers,
  formatDurationShort,
  nextCronTime,
  parseCronExpression,
  parseDurationMs,
  parseGoalCommand,
  parseScheduleCommand,
  type GoalModeState,
  type PersistedScheduleJob,
  type ScheduleJob
} from "../../src/tui/index.js";

describe("schedule parser & cron engine", () => {
  it("parses human durations and formats them concisely", () => {
    expect(parseDurationMs("500ms")).toBe(500);
    expect(parseDurationMs("30s")).toBe(30_000);
    expect(parseDurationMs("45")).toBe(45_000);
    expect(parseDurationMs("5m")).toBe(300_000);
    expect(parseDurationMs("1h30m")).toBe(5_400_000);
    expect(parseDurationMs("2d")).toBe(172_800_000);
    expect(parseDurationMs("0s")).toBeNull();
    expect(parseDurationMs("-5m")).toBeNull();
    expect(parseDurationMs("soon")).toBeNull();

    expect(formatDurationShort(450)).toBe("450ms");
    expect(formatDurationShort(30_000)).toBe("30s");
    expect(formatDurationShort(150_000)).toBe("2m 30s");
    expect(formatDurationShort(5_400_000)).toBe("1h 30m");
  });

  it("parses 5-field cron expressions and computes exact next run times", () => {
    const everyFive = parseCronExpression("*/5 * * * *");
    const base = new Date(2026, 11, 22, 10, 12, 30, 0).getTime();
    const next = new Date(nextCronTime(everyFive, base));
    expect(next.getHours()).toBe(10);
    expect(next.getMinutes()).toBe(15);
    expect(next.getSeconds()).toBe(0);

    const hourly = parseCronExpression("@hourly");
    const nextHour = new Date(nextCronTime(hourly, base));
    expect(nextHour.getHours()).toBe(11);
    expect(nextHour.getMinutes()).toBe(0);

    // Day-of-week 7 normalizes to Sunday (0).
    const sunday = parseCronExpression("0 9 * * 7");
    expect(sunday.daysOfWeek.has(0)).toBe(true);

    expect(() => parseCronExpression("*/5 * * *")).toThrow(/5 fields/);
    expect(() => parseCronExpression("60 * * * *")).toThrow(/out of range/);
    expect(() => parseCronExpression("*/0 * * * *")).toThrow(/step/);
  });

  it("parses all /schedule command variants cleanly", () => {
    expect(parseScheduleCommand("")).toEqual({ kind: "list" });
    expect(parseScheduleCommand("list")).toEqual({ kind: "list" });
    expect(parseScheduleCommand("help")).toEqual({ kind: "help" });
    expect(parseScheduleCommand("cancel sch-2")).toEqual({
      kind: "cancel",
      target: "sch-2"
    });
    expect(parseScheduleCommand("clear")).toEqual({
      kind: "cancel",
      target: "all"
    });
    expect(parseScheduleCommand("pause sch-1")).toEqual({
      kind: "pause",
      id: "sch-1"
    });
    expect(parseScheduleCommand("resume sch-1")).toEqual({
      kind: "resume",
      id: "sch-1"
    });
    expect(parseScheduleCommand("run sch-1")).toEqual({
      kind: "run_now",
      id: "sch-1"
    });

    const oneShot = parseScheduleCommand("in 5m check test suite");
    expect(oneShot.kind).toBe("create");
    if (oneShot.kind === "create") {
      expect(oneShot.input.kind).toBe("timer");
      expect(oneShot.input.durationMs).toBe(300_000);
      expect(oneShot.input.prompt).toBe("check test suite");
    }

    const recurring = parseScheduleCommand(
      "every 10m --max 3 --exact --daemon inspect logs"
    );
    expect(recurring.kind).toBe("create");
    if (recurring.kind === "create") {
      expect(recurring.input.kind).toBe("interval");
      expect(recurring.input.durationMs).toBe(600_000);
      expect(recurring.input.maxIterations).toBe(3);
      expect(recurring.input.exactTiming).toBe(true);
      expect(recurring.input.isDaemon).toBe(true);
      expect(recurring.input.prompt).toBe("inspect logs");
    }

    const cronQuoted = parseScheduleCommand(
      'cron "*/5 * * * *" --max 4 check benchmark'
    );
    expect(cronQuoted.kind).toBe("create");
    if (cronQuoted.kind === "create") {
      expect(cronQuoted.input.kind).toBe("cron");
      expect(cronQuoted.input.cronExpression).toBe("*/5 * * * *");
      expect(cronQuoted.input.maxIterations).toBe(4);
      expect(cronQuoted.input.prompt).toBe("check benchmark");
    }

    const cronBare = parseScheduleCommand("*/15 * * * * run nightly health check");
    expect(cronBare.kind).toBe("create");
    if (cronBare.kind === "create") {
      expect(cronBare.input.kind).toBe("cron");
      expect(cronBare.input.cronExpression).toBe("*/15 * * * *");
      expect(cronBare.input.prompt).toBe("run nightly health check");
    }

    const atClock = parseScheduleCommand(
      "at 14:30 review PRs",
      new Date(2026, 11, 22, 12, 0, 0, 0).getTime()
    );
    expect(atClock.kind).toBe("create");
    if (atClock.kind === "create") {
      expect(atClock.input.kind).toBe("timer");
      expect(atClock.input.spec).toBe("at 14:30");
      expect(atClock.input.prompt).toBe("review PRs");
    }
  });

  it("fires timers, respects maxIterations, pause/resume, cancel, and daemon persistence", () => {
    vi.useFakeTimers();
    try {
      let nowMs = 1_700_000_000_000;
      const triggered: Array<{ id: string; iteration: number; prompt: string }> = [];
      let persisted: PersistedScheduleJob[] = [];

      const manager = new ScheduleManager({
        now: () => nowMs,
        random: () => 0,
        persistence: {
          load: () => persisted,
          save: (jobs) => {
            persisted = [...jobs];
          }
        },
        onTrigger: (job: ScheduleJob, iteration: number) => {
          triggered.push({ id: job.id, iteration, prompt: job.prompt });
        }
      });

      const timerJob = manager.add({
        kind: "timer",
        spec: "in 5s",
        prompt: "ping once",
        durationMs: 5_000
      });
      const daemonJob = manager.add({
        kind: "interval",
        spec: "every 10s",
        prompt: "poll build",
        durationMs: 10_000,
        exactTiming: true,
        isDaemon: true,
        maxIterations: 2
      });

      expect(manager.getSnapshot().activeCount).toBe(2);
      expect(persisted).toHaveLength(1);
      expect(persisted[0]?.id).toBe(daemonJob.id);

      // Advance 5s -> timer fires once and completes.
      nowMs += 5_000;
      vi.advanceTimersByTime(5_000);
      expect(triggered).toEqual([
        { id: timerJob.id, iteration: 1, prompt: "ping once" }
      ]);
      expect(manager.getSnapshot().activeCount).toBe(1);

      // Pause daemon job -> advancing time does not trigger it.
      expect(manager.pause(daemonJob.id)?.status).toBe("paused");
      nowMs += 10_000;
      vi.advanceTimersByTime(10_000);
      expect(triggered).toHaveLength(1);

      // Resume daemon job -> fires twice then auto-completes at maxIterations=2.
      expect(manager.resume(daemonJob.id)?.status).toBe("active");
      nowMs += 10_000;
      vi.advanceTimersByTime(10_000);
      expect(triggered).toHaveLength(2);
      expect(triggered[1]).toEqual({
        id: daemonJob.id,
        iteration: 1,
        prompt: "poll build"
      });

      nowMs += 10_000;
      vi.advanceTimersByTime(10_000);
      expect(triggered).toHaveLength(3);
      expect(manager.getSnapshot().activeCount).toBe(0);
      expect(persisted).toHaveLength(0);

      // Restore test for daemon schedules.
      const daemon2 = manager.add({
        kind: "interval",
        spec: "every 1m",
        prompt: "stay alive",
        durationMs: 60_000,
        exactTiming: true,
        isDaemon: true
      });
      expect(persisted).toHaveLength(1);
      manager.dispose();

      const restoredManager = new ScheduleManager({
        now: () => nowMs,
        random: () => 0,
        persistence: {
          load: () => persisted,
          save: (jobs) => {
            persisted = [...jobs];
          }
        },
        onTrigger: () => undefined
      });
      expect(restoredManager.getSnapshot().activeCount).toBe(1);
      expect(restoredManager.getSnapshot().jobs[0]?.id).toBe(daemon2.id);
      restoredManager.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("goal mode parser, prompt builder & verifier", () => {
  it("parses /goal commands and flags", () => {
    expect(parseGoalCommand("")).toEqual({ kind: "status" });
    expect(parseGoalCommand("status")).toEqual({ kind: "status" });
    expect(parseGoalCommand("help")).toEqual({ kind: "help" });
    expect(parseGoalCommand("stop")).toEqual({ kind: "stop" });
    expect(parseGoalCommand("pause")).toEqual({ kind: "pause" });
    expect(parseGoalCommand("resume --max 12")).toEqual({
      kind: "resume",
      maxRounds: 12
    });

    const parsed = parseGoalCommand(
      '--max 5 --verify "pnpm test" fix all failing tests'
    );
    expect(parsed).toEqual({
      kind: "start",
      objective: "fix all failing tests",
      maxRounds: 5,
      verifyCommand: "pnpm test"
    });

    const invalid = parseGoalCommand("--max 0 do something");
    expect(invalid.kind).toBe("error");
  });

  it("extracts GOAL_STATUS and GOAL_NOTES markers accurately", () => {
    const out = extractGoalMarkers(
      "Investigated issue.\nGOAL_STATUS: CONTINUE\nRe-ran checks.\nGOAL_STATUS: ACHIEVED\nGOAL_NOTES: All 193 tests green."
    );
    expect(out.marker).toBe("ACHIEVED");
    expect(out.notes).toBe("All 193 tests green.");
  });

  it("enforces verification command gate over optimistic agent claims", () => {
    const failedVerify = evaluateGoalRoundOutcome({
      round: 1,
      maxRounds: 4,
      runStatus: "completed",
      summary: "Done!\nGOAL_STATUS: ACHIEVED\nGOAL_NOTES: Looks good",
      verifyResult: { exitCode: 1, output: "FAIL tests/foo.test.ts" }
    });
    expect(failedVerify.shouldContinue).toBe(true);
    expect(failedVerify.nextStatus).toBe("running");

    const passedVerify = evaluateGoalRoundOutcome({
      round: 2,
      maxRounds: 4,
      runStatus: "completed",
      summary: "Fixed foo.test.ts.\nGOAL_STATUS: ACHIEVED",
      verifyResult: { exitCode: 0, output: "All tests passed" }
    });
    expect(passedVerify.shouldContinue).toBe(false);
    expect(passedVerify.nextStatus).toBe("achieved");
  });

  it("handles blocked, paused, stopped, and max_rounds transitions cleanly", () => {
    expect(
      evaluateGoalRoundOutcome({
        round: 1,
        maxRounds: 5,
        runStatus: "completed",
        summary: "GOAL_STATUS: BLOCKED\nGOAL_NOTES: Missing API token"
      }).nextStatus
    ).toBe("blocked");

    expect(
      evaluateGoalRoundOutcome({
        round: 1,
        maxRounds: 5,
        runStatus: "completed",
        summary: "Working on it.\nGOAL_STATUS: CONTINUE",
        userPaused: true
      }).nextStatus
    ).toBe("paused");

    expect(
      evaluateGoalRoundOutcome({
        round: 3,
        maxRounds: 3,
        runStatus: "completed",
        summary: "Still working.\nGOAL_STATUS: CONTINUE"
      }).nextStatus
    ).toBe("max_rounds");

    expect(
      evaluateGoalRoundOutcome({
        round: 1,
        maxRounds: 5,
        runStatus: "cancelled",
        summary: "Cancelled",
        userStopped: true
      }).nextStatus
    ).toBe("stopped");
  });

  it("builds detailed continuation prompts carrying prior verification failure output", () => {
    const goal: GoalModeState = {
      id: "goal-1",
      objective: "Make test suite pass",
      status: "running",
      currentRound: 2,
      maxRounds: 5,
      verifyCommand: "pnpm test",
      startedAt: 1000,
      updatedAt: 2000,
      rounds: []
    };
    const r1 = buildGoalRoundPrompt(goal, 1);
    expect(r1).toContain("AUTONOMOUS GOAL MODE — Round 1/5");
    expect(r1).toContain("pnpm test");
    expect(r1).toContain("GOAL_STATUS: ACHIEVED");

    const r2 = buildGoalRoundPrompt(goal, 2, {
      round: 1,
      runStatus: "completed",
      summary: "Updated parser",
      marker: "CONTINUE",
      verifyResult: { exitCode: 1, output: "AssertionError: expected 2 to be 3" },
      startedAt: 1000,
      finishedAt: 1500
    });
    expect(r2).toContain("Continuation Round 2/5");
    expect(r2).toContain("exited with code 1");
    expect(r2).toContain("AssertionError: expected 2 to be 3");
  });
});
