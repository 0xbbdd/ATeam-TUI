import { useCallback } from "react";
import type { AgentRole } from "../../protocol/team.js";
import type { PluginRegistry } from "../../plugins/index.js";
import {
  DEFAULT_CONTEXT_BUDGET_TOKENS,
  compressHistoricalContent,
  estimateMessageTokens,
  estimateTokens
} from "../../session/index.js";
import type { ComposerState } from "../composer.js";
import type {
  TuiManagementSnapshot,
  TuiRunSummary
} from "../management.js";
import type { TuiState, TuiStore, WorkerSession } from "../store.js";
import {
  applyPluginGoalHooks,
  buildBtwSessionSnapshot,
  buildLocalBtwFallback
} from "../commands.js";
import { describeActiveActor, formatElapsed } from "../views/chat.js";
import { errorMessage, oneLine } from "../views/primitives.js";

export interface TuiRunResult {
  status: "completed" | "failed" | "cancelled";
  summary: string;
}

export interface TuiRunGoalOptions {
  readonly selfManage?: boolean;
}

export type TuiRunGoal = (
  goal: string,
  signal: AbortSignal,
  sessionId?: string,
  options?: TuiRunGoalOptions
) => Promise<TuiRunResult>;

export type TuiWorkerMessageHandler = (input: {
  taskId: string;
  role: AgentRole;
  title: string;
  message: string;
  history: ReadonlyArray<{ kind: string; text: string }>;
  signal: AbortSignal;
  onText: (chunk: string) => void;
}) => Promise<string>;

export type TuiBtwObserveHandler = (input: {
  question: string;
  sessionSummary: string;
  signal: AbortSignal;
  onText: (chunk: string) => void;
}) => Promise<string>;

const EMPTY_COMPOSER: ComposerState = { draft: "", cursor: 0 };

export interface UseTurnOrchestrationOptions {
  store: TuiStore;
  displayCwd: string;
  runGoal: TuiRunGoal;
  activeWorkerSession: WorkerSession | null;
  onWorkerMessage?: TuiWorkerMessageHandler | undefined;
  onBtwObserve?: TuiBtwObserveHandler | undefined;
  pluginRegistry?: PluginRegistry | undefined;
  manualCancelRef: React.RefObject<boolean>;
  submitRef: React.RefObject<(raw: string) => void>;
  updateComposer: (updater: (current: ComposerState) => ComposerState) => void;
  setScrollOffset: React.Dispatch<React.SetStateAction<number>>;
}

export function useTurnOrchestration({
  store,
  displayCwd,
  runGoal,
  activeWorkerSession,
  onWorkerMessage,
  onBtwObserve,
  pluginRegistry,
  manualCancelRef,
  submitRef,
  updateComposer,
  setScrollOffset
}: UseTurnOrchestrationOptions) {
  const startPlannerTurn = useCallback(
    (
      displayGoal: string,
      promptToSend?: string,
      onFinished?: (outcome: TuiRunResult) => void,
      runOptions?: TuiRunGoalOptions
    ): void => {
      const activeSessionId = store.getSnapshot().sessionId ?? undefined;
      const controller = store.beginUserTurn(displayGoal);
      const effectiveGoal = promptToSend ?? displayGoal;
      void applyPluginGoalHooks(effectiveGoal, displayCwd, pluginRegistry)
        .then((preparedGoal) =>
          runOptions !== undefined
            ? runGoal(preparedGoal, controller.signal, activeSessionId, runOptions)
            : activeSessionId !== undefined
              ? runGoal(preparedGoal, controller.signal, activeSessionId)
              : runGoal(preparedGoal, controller.signal)
        )
        .then(async (result) => {
          if (store.getSnapshot().activeAbortController !== controller) return;
          if (pluginRegistry) {
            try {
              await pluginRegistry.runHooks("tui/run.finished", result);
            } catch (error: unknown) {
              console.error("[ATeam plugin hook:tui/run.finished]", error);
            }
          }
          if (store.getSnapshot().activeAbortController !== controller) return;
          store.completeRun(result.summary, result.status);
          onFinished?.(result);
        })
        .catch((error: unknown) => {
          if (store.getSnapshot().activeAbortController !== controller) return;
          if (controller.signal.aborted) {
            store.completeRun("Run cancelled.", "cancelled");
            onFinished?.({ status: "cancelled", summary: "Run cancelled." });
            return;
          }
          store.failRun(error);
          onFinished?.({ status: "failed", summary: errorMessage(error) });
        });
    },
    [displayCwd, pluginRegistry, runGoal, store]
  );

  const triggerSteer = useCallback(
    (rawText: string): void => {
      const text = rawText.trim();
      if (text.length === 0) {
        store.addSystemMessage(
          "Usage: /steer <instruction> (or press Enter while busy to steer after the current tool call)."
        );
        return;
      }
      const snapshot = store.getSnapshot();
      if (snapshot.activeTarget.kind === "worker") {
        store.setActiveTarget({ kind: "planner" });
      }
      const dispatch = (effectiveText: string): void => {
        if (!store.getSnapshot().busy) {
          startPlannerTurn(effectiveText);
          return;
        }
        manualCancelRef.current = false;
        store.requestSteer(effectiveText);
      };
      if (!pluginRegistry) {
        dispatch(text);
        return;
      }
      void pluginRegistry
        .runHooks<{ text: string; cwd: string }>("tui/steer.requested", {
          text,
          cwd: displayCwd
        })
        .then((payload) => {
          const nextText =
            typeof payload?.text === "string" && payload.text.trim().length > 0
              ? payload.text.trim()
              : text;
          dispatch(nextText);
        })
        .catch(() => {
          dispatch(text);
        });
    },
    [displayCwd, manualCancelRef, pluginRegistry, startPlannerTurn, store]
  );

  const sendDirectWorkerMessage = useCallback(
    (worker: WorkerSession, message: string): void => {
      const snap = store.getSnapshot();
      const activeTools = snap.activeToolCalls
        .filter((call) => !call.taskId || call.taskId === worker.taskId)
        .map((call) => call.title ?? call.id);
      const liveStatusEntry = {
        kind: "system",
        text: `Live worker state: status=${worker.status}, busy=${worker.busy}${
          activeTools.length > 0
            ? `, activeToolCalls=[${activeTools.join(", ")}]`
            : ""
        }`
      };
      const history = [
        liveStatusEntry,
        ...worker.messages.map((entry) => ({
          kind: entry.kind,
          text: entry.text
        }))
      ];
      const controller = store.beginWorkerMessage(worker.taskId, message);
      if (!onWorkerMessage) {
        const latestWorker = store
          .getSnapshot()
          .workers.find((item) => item.taskId === worker.taskId);
        const reply = [
          `[${worker.role} · ${worker.taskId}] Status: ${worker.status} (${worker.title})`,
          ...(latestWorker?.recentOutput
            ? [
                `Recent output: ${oneLine(latestWorker.recentOutput).slice(0, 240)}`
              ]
            : []),
          `Noted your message: "${message}".`
        ].join("\n");
        store.completeWorkerMessage(worker.taskId, reply, "completed");
        return;
      }

      const runHook = pluginRegistry
        ? pluginRegistry
            .runHooks<{
              taskId: string;
              role: AgentRole;
              title: string;
              message: string;
              cwd: string;
            }>("tui/worker.message", {
              taskId: worker.taskId,
              role: worker.role,
              title: worker.title,
              message,
              cwd: displayCwd
            })
            .then((payload) =>
              typeof payload?.message === "string" &&
              payload.message.trim().length > 0
                ? payload.message.trim()
                : message
            )
            .catch(() => message)
        : Promise.resolve(message);

      void runHook
        .then((effectiveMessage) => {
          if (controller.signal.aborted) {
            throw new Error("Worker request superseded");
          }
          return onWorkerMessage({
            taskId: worker.taskId,
            role: worker.role,
            title: worker.title,
            message: effectiveMessage,
            history,
            signal: controller.signal,
            onText: (chunk) => {
              if (controller.signal.aborted) return;
              store.appendWorkerStreamChunk(worker.taskId, chunk);
            }
          });
        })
        .then((reply) => {
          if (controller.signal.aborted) return;
          store.completeWorkerMessage(worker.taskId, reply, "completed", controller);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) {
            store.completeWorkerMessage(
              worker.taskId,
              "Worker request cancelled.",
              "failed",
              controller
            );
            return;
          }
          store.completeWorkerMessage(
            worker.taskId,
            `Worker reply failed: ${errorMessage(error)}`,
            "failed",
            controller
          );
        });
    },
    [displayCwd, onWorkerMessage, pluginRegistry, store]
  );

  const queueFromComposer = useCallback(
    (rawText: string): void => {
      const text = rawText.trim();
      if (text.length === 0) return;
      updateComposer(() => EMPTY_COMPOSER);
      setScrollOffset(0);
      if (text.startsWith("/")) {
        submitRef.current(text);
        return;
      }
      if (activeWorkerSession) {
        sendDirectWorkerMessage(activeWorkerSession, text);
        return;
      }
      if (store.getSnapshot().busy) {
        if (!pluginRegistry) {
          store.enqueuePrompt(text, "queue");
          return;
        }
        void pluginRegistry
          .runHooks<{ text: string; cwd: string }>("tui/queue.enqueued", {
            text,
            cwd: displayCwd
          })
          .then((payload) => {
            const nextText =
              typeof payload?.text === "string" &&
              payload.text.trim().length > 0
                ? payload.text.trim()
                : text;
            store.enqueuePrompt(nextText, "queue");
          })
          .catch(() => {
            store.enqueuePrompt(text, "queue");
          });
        return;
      }
      startPlannerTurn(text);
    },
    [
      activeWorkerSession,
      displayCwd,
      pluginRegistry,
      sendDirectWorkerMessage,
      setScrollOffset,
      startPlannerTurn,
      store,
      submitRef,
      updateComposer
    ]
  );

  const runBtwObserver = useCallback(
    (rawQuestion: string): void => {
      const question =
        rawQuestion.trim() ||
        "What is the current session status and progress?";
      const current = store.getSnapshot();
      const actor = describeActiveActor(current);
      const elapsed = formatElapsed(
        current.busy && current.runStartedAt !== null
          ? Math.max(0, Date.now() - current.runStartedAt)
          : 0
      );
      const sessionSummary = buildBtwSessionSnapshot(current, actor, elapsed);
      const { id, controller } = store.startBtwObserver(question);

      if (!onBtwObserve) {
        const fallbackAnswer = buildLocalBtwFallback(
          question,
          current,
          actor,
          elapsed
        );
        store.finishBtwObserver(id, fallbackAnswer, "completed");
        return;
      }

      const runHook = pluginRegistry
        ? pluginRegistry
            .runHooks<{
              question: string;
              sessionSummary: string;
              cwd: string;
            }>("tui/btw.observe", {
              question,
              sessionSummary,
              cwd: displayCwd
            })
            .then((payload) => ({
              question:
                typeof payload?.question === "string" &&
                payload.question.trim().length > 0
                  ? payload.question.trim()
                  : question,
              sessionSummary:
                typeof payload?.sessionSummary === "string" &&
                payload.sessionSummary.trim().length > 0
                  ? payload.sessionSummary
                  : sessionSummary
            }))
            .catch(() => ({ question, sessionSummary }))
        : Promise.resolve({ question, sessionSummary });

      void runHook
        .then((prepared) =>
          onBtwObserve({
            question: prepared.question,
            sessionSummary: prepared.sessionSummary,
            signal: controller.signal,
            onText: (chunk) => {
              store.appendBtwOutput(id, chunk);
            }
          })
        )
        .then((answer) => {
          store.finishBtwObserver(id, answer, "completed");
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          store.finishBtwObserver(
            id,
            `Observer failed: ${errorMessage(error)}`,
            "failed"
          );
        });
    },
    [displayCwd, onBtwObserve, pluginRegistry, store]
  );

  return {
    startPlannerTurn,
    triggerSteer,
    sendDirectWorkerMessage,
    queueFromComposer,
    runBtwObserver
  };
}

export function deriveSessionRuns(
  management: TuiManagementSnapshot,
  state: TuiState
): TuiRunSummary[] {
  const persistedSessions = management.sessions;
  if (persistedSessions && persistedSessions.length > 0) {
    const mapped: TuiRunSummary[] = persistedSessions.map((session) => ({
      id: session.id,
      status: session.status,
      goal: session.title,
      createdAt: session.updatedAt,
      ...(session.summary ? { summary: session.summary } : {}),
      cwd: session.cwd
    }));
    if (
      state.sessionId &&
      !mapped.some((item) => item.id === state.sessionId)
    ) {
      const currentGoal =
        state.sessionTitle ??
        [...state.transcript]
          .reverse()
          .find((entry) => entry.kind === "user")?.text ??
        "(current session)";
      return [
        {
          id: state.sessionId,
          status: state.runStatus,
          goal: currentGoal,
          createdAt: new Date().toISOString()
        },
        ...mapped
      ];
    }
    return mapped;
  }
  const currentGroupId = state.sessionId ?? state.runId;
  if (!currentGroupId) {
    if (state.workerSessions.length === 0) return management.runs;
    const synthetic: TuiRunSummary = {
      id: "active-group",
      status: state.runStatus,
      goal: state.sessionTitle ?? "(current task group)",
      createdAt: new Date(0).toISOString()
    };
    return [synthetic, ...management.runs];
  }
  const currentGoal =
    state.sessionTitle ??
    [...state.transcript]
      .reverse()
      .find((entry) => entry.kind === "user")?.text ??
    management.runs.find((run) => run.id === currentGroupId)?.goal;
  const currentCreatedAt =
    [...state.transcript]
      .reverse()
      .find((entry) => entry.kind === "user")?.createdAt ??
    new Date(0).toISOString();
  const current: TuiRunSummary = {
    id: currentGroupId,
    status: state.runStatus,
    goal: currentGoal ?? "(current task group)",
    createdAt: currentCreatedAt
  };
  const existing = management.runs.filter((run) => run.id !== currentGroupId);
  return [current, ...existing];
}

export function computeContextUsage(
  management: TuiManagementSnapshot,
  state: TuiState
): {
  summaryTokens: number;
  recentTokens: number;
  totalTokens: number;
  budgetTokens: number;
  utilizationPct: number;
} {
  const activeSessionMeta = state.sessionId
    ? management.sessions?.find((item) => item.id === state.sessionId)
    : undefined;
  const summaryText = state.contextSummary ?? activeSessionMeta?.summary ?? null;
  const compactedCount = Math.max(
    state.compactedMessages,
    activeSessionMeta?.compactedUpToSeq ?? 0
  );
  const conversational = state.transcript.filter(
    (entry) =>
      entry.kind === "user" ||
      entry.kind === "planner" ||
      entry.kind === "error"
  );
  const uncompacted =
    compactedCount > 0
      ? conversational.slice(Math.min(compactedCount, conversational.length))
      : conversational;
  const summaryTokens = summaryText ? estimateTokens(summaryText) : 0;
  const recentTokens = uncompacted.reduce((sum, entry, index) => {
    const isRecent = index >= uncompacted.length - 2;
    const prepared = compressHistoricalContent(entry.text, {
      maxCodeLines: isRecent ? 20 : 8,
      maxCodeChars: isRecent ? 1_200 : 420,
      maxToolChars: isRecent ? 900 : 360,
      ...(isRecent ? {} : { maxTokens: 240 })
    });
    return (
      sum +
      estimateMessageTokens({
        kind: entry.kind,
        content: prepared,
        ...(entry.taskId ? { taskId: entry.taskId } : {})
      })
    );
  }, 0);
  const totalTokens = summaryTokens + recentTokens;
  const budgetTokens = DEFAULT_CONTEXT_BUDGET_TOKENS;
  const utilizationPct = Math.min(
    100,
    Math.round((totalTokens / Math.max(1, budgetTokens)) * 100)
  );
  return {
    summaryTokens,
    recentTokens,
    totalTokens,
    budgetTokens,
    utilizationPct
  };
}
