import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore
} from "react";
import type { TuiStore } from "../store.js";
import type { PluginRegistry } from "../../plugins/index.js";
import {
  ScheduleManager,
  formatDurationShort,
  formatScheduleHelpText,
  formatScheduleListText,
  parseScheduleCommand,
  type ScheduleJob,
  type SchedulePersistence,
  type ScheduleSnapshot
} from "../scheduler.js";
import {
  buildGoalRoundPrompt,
  evaluateGoalRoundOutcome,
  formatGoalHelpText,
  formatGoalStatusText,
  parseGoalCommand,
  type GoalModeState,
  type GoalRoundRecord,
  type GoalVerifyResult,
  type GoalVerifyRunner
} from "../goal.js";
import { errorMessage } from "../views/primitives.js";
import type {
  TuiRunGoalOptions,
  TuiRunResult
} from "./use-turn-orchestration.js";

export interface UseGoalSchedulerOptions {
  store: TuiStore;
  displayCwd: string;
  startPlannerTurn: (
    displayGoal: string,
    promptToSend?: string,
    onFinished?: (outcome: TuiRunResult) => void,
    runOptions?: TuiRunGoalOptions
  ) => void;
  runVerifyCommand?: GoalVerifyRunner | undefined;
  schedulePersistence?: SchedulePersistence | undefined;
  pluginRegistry?: PluginRegistry | undefined;
  mountedRef: React.RefObject<boolean>;
  quittingRef: React.RefObject<boolean>;
  manualCancelRef: React.RefObject<boolean>;
}

export interface UseGoalSchedulerResult {
  goalMode: GoalModeState | null;
  goalModeRef: React.RefObject<GoalModeState | null>;
  goalLoopActiveRef: React.RefObject<boolean>;
  scheduleManager: ScheduleManager;
  scheduleSnapshot: ScheduleSnapshot;
  stopGoalMode: (cancelActiveTurn: boolean) => string;
  handleGoalCommand: (rawArgs: string) => string;
  handleScheduleCommand: (rawArgs: string) => string;
  dispose: () => void;
}

export function useGoalScheduler({
  store,
  displayCwd,
  startPlannerTurn,
  runVerifyCommand,
  schedulePersistence,
  pluginRegistry,
  mountedRef,
  quittingRef,
  manualCancelRef
}: UseGoalSchedulerOptions): UseGoalSchedulerResult {
  const [goalMode, setGoalMode] = useState<GoalModeState | null>(null);
  const goalModeRef = useRef<GoalModeState | null>(null);
  const goalLoopActiveRef = useRef(false);
  const goalSequenceRef = useRef(0);
  const goalVerifyAbortRef = useRef<AbortController | null>(null);
  const scheduleTriggerRef = useRef<
    (job: ScheduleJob, iteration: number) => void
  >(() => undefined);
  const scheduleManagerRef = useRef<ScheduleManager | null>(null);
  if (scheduleManagerRef.current === null) {
    scheduleManagerRef.current = new ScheduleManager({
      onTrigger: (job, iteration) => scheduleTriggerRef.current(job, iteration),
      ...(schedulePersistence ? { persistence: schedulePersistence } : {})
    });
  }
  const scheduleManager = scheduleManagerRef.current;
  const scheduleSnapshot = useSyncExternalStore(
    scheduleManager.subscribe,
    scheduleManager.getSnapshot,
    scheduleManager.getSnapshot
  );

  const updateGoalMode = useCallback((next: GoalModeState | null): void => {
    goalModeRef.current = next;
    setGoalMode(next);
  }, []);

  const dispose = useCallback((): void => {
    goalLoopActiveRef.current = false;
    goalVerifyAbortRef.current?.abort();
    goalVerifyAbortRef.current = null;
    scheduleManager.dispose();
  }, [scheduleManager]);

  useEffect(() => dispose, [dispose]);

  const launchGoalRoundRef = useRef<
    (
      baseGoal: GoalModeState,
      round: number,
      previousRound?: GoalRoundRecord
    ) => void
  >(() => undefined);

  const onGoalRoundFinished = useCallback(
    async (
      goalId: string,
      round: number,
      roundStartedAt: number,
      outcome: TuiRunResult
    ): Promise<void> => {
      if (!mountedRef.current || quittingRef.current) {
        goalLoopActiveRef.current = false;
        return;
      }
      const current = goalModeRef.current;
      if (!current || current.id !== goalId) {
        goalLoopActiveRef.current = false;
        return;
      }

      const userStopped =
        manualCancelRef.current ||
        current.status === "stopped" ||
        outcome.status === "cancelled";
      const userPaused = current.status === "pausing";

      let verifyResult: GoalVerifyResult | undefined;
      if (!userStopped && current.verifyCommand) {
        if (runVerifyCommand) {
          store.addSystemMessage(
            `⏳ Goal verification (round ${round}/${current.maxRounds}): ${current.verifyCommand}`
          );
          const verifyController = new AbortController();
          goalVerifyAbortRef.current = verifyController;
          try {
            verifyResult = await runVerifyCommand(
              current.verifyCommand,
              displayCwd,
              verifyController.signal
            );
          } catch (error: unknown) {
            verifyResult = {
              exitCode: 1,
              output: errorMessage(error)
            };
          } finally {
            if (goalVerifyAbortRef.current === verifyController) {
              goalVerifyAbortRef.current = null;
            }
          }
          if (!mountedRef.current || quittingRef.current) {
            goalLoopActiveRef.current = false;
            return;
          }
          store.addSystemMessage(
            verifyResult.exitCode === 0
              ? `✓ Goal verification passed (exit 0).`
              : `✗ Goal verification failed (exit ${verifyResult.exitCode}).`
          );
        } else {
          store.addSystemMessage(
            `⚠ Goal verification command "${current.verifyCommand}" skipped (no verifier attached).`
          );
        }
      }

      const latest = goalModeRef.current;
      if (!latest || latest.id !== goalId) {
        goalLoopActiveRef.current = false;
        return;
      }
      const alreadyStopped = latest.status === "stopped";
      const stoppedNow =
        userStopped || alreadyStopped || manualCancelRef.current;
      const pausedNow = userPaused || latest.status === "pausing";

      const decision = evaluateGoalRoundOutcome({
        round,
        maxRounds: latest.maxRounds,
        runStatus: outcome.status,
        summary: outcome.summary,
        ...(verifyResult !== undefined ? { verifyResult } : {}),
        userStopped: stoppedNow,
        userPaused: pausedNow
      });

      const now = Date.now();
      const roundRecord: GoalRoundRecord = {
        round,
        runStatus: outcome.status,
        summary: outcome.summary,
        marker: decision.marker,
        ...(decision.notes ? { notes: decision.notes } : {}),
        ...(verifyResult !== undefined ? { verifyResult } : {}),
        startedAt: roundStartedAt,
        finishedAt: now
      };

      const updatedGoal: GoalModeState = {
        ...latest,
        status: decision.nextStatus,
        currentRound: round,
        updatedAt: now,
        rounds: [...latest.rounds, roundRecord],
        lastNote: decision.reason
      };
      updateGoalMode(updatedGoal);

      if (decision.shouldContinue) {
        store.addSystemMessage(`🎯 ${decision.reason}`);
        launchGoalRoundRef.current(updatedGoal, round + 1, roundRecord);
        return;
      }

      goalLoopActiveRef.current = false;
      if (!alreadyStopped) {
        store.addSystemMessage(`🎯 ${decision.reason}`);
      }
      if (pluginRegistry) {
        void pluginRegistry
          .runHooks("tui/goal.finished", updatedGoal)
          .catch(() => undefined);
      }
    },
    [
      displayCwd,
      manualCancelRef,
      mountedRef,
      pluginRegistry,
      quittingRef,
      runVerifyCommand,
      store,
      updateGoalMode
    ]
  );

  const launchGoalRound = useCallback(
    (
      baseGoal: GoalModeState,
      round: number,
      previousRound?: GoalRoundRecord
    ): void => {
      const roundStartedAt = Date.now();
      const runningGoal: GoalModeState = {
        ...baseGoal,
        status: "running",
        currentRound: round,
        updatedAt: roundStartedAt
      };
      goalLoopActiveRef.current = true;
      manualCancelRef.current = false;
      updateGoalMode(runningGoal);
      if (store.getSnapshot().activeTarget.kind === "worker") {
        store.setActiveTarget({ kind: "planner" });
      }
      if (pluginRegistry) {
        void pluginRegistry
          .runHooks("tui/goal.round.started", {
            goal: runningGoal,
            round
          })
          .catch(() => undefined);
      }
      const prompt = buildGoalRoundPrompt(runningGoal, round, previousRound);
      const displayLabel = `[Goal ${round}/${runningGoal.maxRounds}${runningGoal.selfManage ? " · self-manage" : ""}] ${runningGoal.objective}`;
      startPlannerTurn(
        displayLabel,
        prompt,
        (outcome) => {
          void onGoalRoundFinished(runningGoal.id, round, roundStartedAt, outcome);
        },
        runningGoal.selfManage ? { selfManage: true } : undefined
      );
    },
    [
      manualCancelRef,
      onGoalRoundFinished,
      pluginRegistry,
      startPlannerTurn,
      store,
      updateGoalMode
    ]
  );
  launchGoalRoundRef.current = launchGoalRound;

  const stopGoalMode = useCallback(
    (cancelActiveTurn: boolean): string => {
      goalLoopActiveRef.current = false;
      goalVerifyAbortRef.current?.abort();
      goalVerifyAbortRef.current = null;
      const current = goalModeRef.current;
      if (
        !current ||
        (current.status !== "running" &&
          current.status !== "pausing" &&
          current.status !== "paused" &&
          current.status !== "blocked" &&
          current.status !== "max_rounds")
      ) {
        return "No active /goal run to stop.";
      }
      const updated: GoalModeState = {
        ...current,
        status: "stopped",
        updatedAt: Date.now(),
        lastNote: "Stopped by user."
      };
      updateGoalMode(updated);
      if (cancelActiveTurn && store.getSnapshot().busy) {
        manualCancelRef.current = true;
        store.cancelActiveRun("Goal stopped by user");
      }
      return `🎯 Stopped goal "${current.objective}" at round ${current.currentRound}/${current.maxRounds}.`;
    },
    [manualCancelRef, store, updateGoalMode]
  );

  const handleGoalCommand = useCallback(
    (rawArgs: string): string => {
      const parsed = parseGoalCommand(rawArgs);
      switch (parsed.kind) {
        case "help":
          return formatGoalHelpText();
        case "error":
          return parsed.message;
        case "status":
          return formatGoalStatusText(goalModeRef.current);
        case "stop":
          return stopGoalMode(true);
        case "pause": {
          const current = goalModeRef.current;
          if (!current || current.status !== "running") {
            return "No running /goal loop to pause.";
          }
          if (store.getSnapshot().busy) {
            updateGoalMode({
              ...current,
              status: "pausing",
              updatedAt: Date.now(),
              lastNote: "Will pause after current round completes."
            });
            return `🎯 Goal will pause after round ${current.currentRound}/${current.maxRounds} completes.`;
          }
          goalLoopActiveRef.current = false;
          updateGoalMode({
            ...current,
            status: "paused",
            updatedAt: Date.now(),
            lastNote: "Paused by user."
          });
          return `🎯 Goal paused at round ${current.currentRound}/${current.maxRounds}.`;
        }
        case "resume": {
          const current = goalModeRef.current;
          if (!current) {
            return "No previous /goal to resume. Start one with: /goal <objective>";
          }
          if (current.status === "running" || current.status === "pausing") {
            return `Goal is already ${current.status} (round ${current.currentRound}/${current.maxRounds}).`;
          }
          if (store.getSnapshot().busy) {
            return "Cannot resume /goal while another run is active.";
          }
          const nextMaxRounds =
            parsed.maxRounds !== undefined
              ? Math.max(current.currentRound + 1, parsed.maxRounds)
              : current.currentRound >= current.maxRounds
                ? Math.min(50, current.maxRounds + 4)
                : current.maxRounds;
          const nextRound = current.currentRound + 1;
          const prevRecord = current.rounds[current.rounds.length - 1];
          const resumed: GoalModeState = {
            ...current,
            maxRounds: nextMaxRounds,
            status: "running",
            updatedAt: Date.now()
          };
          launchGoalRound(resumed, nextRound, prevRecord);
          return `🎯 Resumed goal "${resumed.objective}" (round ${nextRound}/${nextMaxRounds}).`;
        }
        case "start": {
          const current = goalModeRef.current;
          if (
            current &&
            (current.status === "running" || current.status === "pausing")
          ) {
            return `A /goal is already running (round ${current.currentRound}/${current.maxRounds}). Use /goal status, /goal pause, or /goal stop.`;
          }
          if (store.getSnapshot().busy) {
            return "Cannot start /goal while a run is active. Wait for it to finish or cancel with Ctrl+C.";
          }
          const now = Date.now();
          const created: GoalModeState = {
            id: `goal-${++goalSequenceRef.current}`,
            objective: parsed.objective,
            status: "running",
            currentRound: 1,
            maxRounds: parsed.maxRounds,
            ...(parsed.verifyCommand
              ? { verifyCommand: parsed.verifyCommand }
              : {}),
            ...(parsed.selfManage ? { selfManage: true } : {}),
            startedAt: now,
            updatedAt: now,
            rounds: []
          };
          launchGoalRound(created, 1);
          return `🎯 Started autonomous goal mode (max ${created.maxRounds} rounds${
            created.selfManage ? ", self-manage" : ""
          }${
            created.verifyCommand ? `, verify: ${created.verifyCommand}` : ""
          }): ${created.objective}`;
        }
      }
    },
    [launchGoalRound, stopGoalMode, store, updateGoalMode]
  );

  const handleScheduleCommand = useCallback(
    (rawArgs: string): string => {
      const parsed = parseScheduleCommand(rawArgs);
      switch (parsed.kind) {
        case "help":
          return formatScheduleHelpText();
        case "error":
          return parsed.message;
        case "list":
          return formatScheduleListText(scheduleManager.getSnapshot());
        case "cancel": {
          const cancelled = scheduleManager.cancel(parsed.target);
          if (cancelled.length === 0) {
            return parsed.target.toLowerCase() === "all"
              ? "No active or paused schedules to cancel."
              : `Schedule "${parsed.target}" not found or already inactive.`;
          }
          return cancelled.length === 1
            ? `⏰ Cancelled schedule ${cancelled[0]!.id} (${cancelled[0]!.spec}).`
            : `⏰ Cancelled ${cancelled.length} schedules.`;
        }
        case "pause": {
          const paused = scheduleManager.pause(parsed.id);
          return paused
            ? `⏰ Paused schedule ${paused.id} (${paused.spec}).`
            : `Schedule "${parsed.id}" is not active.`;
        }
        case "resume": {
          const resumed = scheduleManager.resume(parsed.id);
          return resumed
            ? `⏰ Resumed schedule ${resumed.id} (${resumed.spec}${
                resumed.nextRunAt !== null
                  ? `, next in ${formatDurationShort(Math.max(0, resumed.nextRunAt - Date.now()))}`
                  : ""
              }).`
            : `Schedule "${parsed.id}" is not paused.`;
        }
        case "run_now": {
          const fired = scheduleManager.triggerNow(parsed.id);
          return fired
            ? `⏰ Triggered schedule ${fired.id} immediately (run #${fired.runCount}).`
            : `Schedule "${parsed.id}" not found or already completed/cancelled.`;
        }
        case "create": {
          const created = scheduleManager.add(parsed.input);
          const nextIn =
            created.nextRunAt !== null
              ? formatDurationShort(Math.max(0, created.nextRunAt - Date.now()))
              : "n/a";
          const flags = [
            ...(created.maxIterations !== null && created.kind !== "timer"
              ? [`max ${created.maxIterations}`]
              : []),
            ...(created.exactTiming && created.kind !== "timer"
              ? ["exact"]
              : []),
            ...(created.isDaemon ? ["daemon"] : [])
          ];
          return `⏰ Scheduled ${created.id} (${created.spec}, next in ${nextIn}${
            flags.length > 0 ? `, ${flags.join(", ")}` : ""
          }): ${created.prompt}`;
        }
      }
    },
    [scheduleManager]
  );

  const handleScheduleTrigger = useCallback(
    (job: ScheduleJob, iteration: number): void => {
      if (!mountedRef.current || quittingRef.current) return;
      const dispatch = (effectivePrompt: string): void => {
        if (!mountedRef.current || quittingRef.current) return;
        store.addSystemMessage(
          `⏰ Schedule ${job.id} triggered (${job.spec}, run #${iteration}): ${effectivePrompt}`
        );
        const currentState = store.getSnapshot();
        if (!currentState.busy) {
          if (currentState.activeTarget.kind === "worker") {
            store.setActiveTarget({ kind: "planner" });
          }
          startPlannerTurn(`[${job.id}] ${effectivePrompt}`, effectivePrompt);
          return;
        }
        const alreadyQueued = currentState.queuedPrompts.some(
          (item) => item.text === effectivePrompt
        );
        if (!alreadyQueued) {
          store.enqueuePrompt(effectivePrompt, "queue");
        }
      };

      if (!pluginRegistry) {
        dispatch(job.prompt);
        return;
      }
      void pluginRegistry
        .runHooks<{
          job: ScheduleJob;
          iteration: number;
          prompt: string;
          cwd: string;
        }>("tui/schedule.triggered", {
          job,
          iteration,
          prompt: job.prompt,
          cwd: displayCwd
        })
        .then((payload) => {
          const nextPrompt =
            typeof payload?.prompt === "string" &&
            payload.prompt.trim().length > 0
              ? payload.prompt.trim()
              : job.prompt;
          dispatch(nextPrompt);
        })
        .catch(() => {
          dispatch(job.prompt);
        });
    },
    [displayCwd, mountedRef, pluginRegistry, quittingRef, startPlannerTurn, store]
  );
  scheduleTriggerRef.current = handleScheduleTrigger;

  return {
    goalMode,
    goalModeRef,
    goalLoopActiveRef,
    scheduleManager,
    scheduleSnapshot,
    stopGoalMode,
    handleGoalCommand,
    handleScheduleCommand,
    dispose
  };
}
