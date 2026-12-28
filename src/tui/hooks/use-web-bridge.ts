import { useEffect, useMemo, useRef } from "react";
import type { TuiFileController } from "../../cli/file-controller.js";
import type { TuiTerminalController } from "../../cli/terminal-controller.js";
import type {
  PanelContribution,
  PluginRegistry,
  TuiWebBridge
} from "../../plugins/index.js";
import type { GoalModeState } from "../goal.js";
import type { TuiManagementController, TuiTab } from "../management.js";
import type { ScheduleManager } from "../scheduler.js";
import type { TuiStore, WorkerSession } from "../store.js";
import type {
  TuiWorkbenchFocus,
  TuiWorkbenchPanel,
  TuiWorkbenchPanelState
} from "../views/primitives.js";

export interface UseWebBridgeOptions {
  store: TuiStore;
  pluginRegistry?: PluginRegistry | undefined;
  managementController?: TuiManagementController | undefined;
  fileController?: TuiFileController | undefined;
  terminalController?: TuiTerminalController | undefined;
  pluginPanels: readonly PanelContribution[];
  activeTabRef: React.RefObject<TuiTab>;
  focusAreaRef: React.RefObject<TuiWorkbenchFocus>;
  openPanelsRef: React.RefObject<TuiWorkbenchPanelState>;
  submitRef: React.RefObject<(raw: string) => void>;
  goalModeRef: React.RefObject<GoalModeState | null>;
  scheduleManager: ScheduleManager;
  triggerSteer: (rawText: string) => void;
  selectWorkerSession: (taskId: string) => void;
  returnToPlanner: () => void;
  sendDirectWorkerMessage: (worker: WorkerSession, message: string) => void;
  runBtwObserver: (rawQuestion: string) => void;
  handleScheduleCommand: (rawArgs: string) => string;
  handleGoalCommand: (rawArgs: string) => string;
  switchTab: (tab: TuiTab) => void;
  setWebPanel: (panel: TuiWorkbenchPanel, open: boolean) => void;
}

export function useWebBridge({
  store,
  pluginRegistry,
  managementController,
  fileController,
  terminalController,
  pluginPanels,
  activeTabRef,
  focusAreaRef,
  openPanelsRef,
  submitRef,
  goalModeRef,
  scheduleManager,
  triggerSteer,
  selectWorkerSession,
  returnToPlanner,
  sendDirectWorkerMessage,
  runBtwObserver,
  handleScheduleCommand,
  handleGoalCommand,
  switchTab,
  setWebPanel
}: UseWebBridgeOptions): TuiWebBridge {
  const webBridge = useMemo<TuiWebBridge>(
    () => ({
      store,
      ...(pluginRegistry ? { pluginRegistry } : {}),
      ...(managementController ? { managementController } : {}),
      ...(fileController ? { fileController } : {}),
      ...(terminalController ? { terminalController } : {}),
      submitGoal: (goal: string) => {
        if (store.getSnapshot().busy) return false;
        submitRef.current(goal);
        return true;
      },
      steer: (text: string) => {
        const cleaned = text.trim();
        if (cleaned.length === 0) return false;
        triggerSteer(cleaned);
        return true;
      },
      queue: (text: string) => {
        const cleaned = text.trim();
        if (cleaned.length === 0) return false;
        if (store.getSnapshot().busy) {
          store.enqueuePrompt(cleaned, "queue");
        } else {
          submitRef.current(cleaned);
        }
        return true;
      },
      clearQueue: () => store.clearQueuedPrompts(),
      selectWorker: (taskId: string) => {
        const exists = store
          .getSnapshot()
          .workerSessions.some((worker) => worker.taskId === taskId);
        if (!exists) return false;
        selectWorkerSession(taskId);
        return true;
      },
      returnToPlanner,
      sendWorkerMessage: (taskId: string, message: string) => {
        const cleaned = message.trim();
        const worker = store
          .getSnapshot()
          .workerSessions.find((item) => item.taskId === taskId);
        if (!worker || cleaned.length === 0) return false;
        sendDirectWorkerMessage(worker, cleaned);
        return true;
      },
      observeBtw: (question = "") => {
        runBtwObserver(question);
        return true;
      },
      dismissBtw: () => {
        store.dismissBtwObserver();
      },
      withdrawBoardClaim: (claimId: string, reason?: string) =>
        store.withdrawBoardClaim(claimId, reason),
      schedules: () => scheduleManager.getSnapshot(),
      runScheduleCommand: (args: string) => {
        const message = handleScheduleCommand(args);
        store.addSystemMessage(message);
        return message;
      },
      goalMode: () => goalModeRef.current,
      runGoalCommand: (args: string) => {
        const message = handleGoalCommand(args);
        store.addSystemMessage(message);
        return message;
      },
      navigate: switchTab,
      setPanel: setWebPanel,
      snapshot: () => ({
        activeTab: activeTabRef.current,
        focusArea: focusAreaRef.current,
        openPanels: { ...openPanelsRef.current },
        pluginPanels: pluginPanels.map((panel) => ({
          id: panel.id,
          title: panel.title,
          location: panel.location
        }))
      }),
      state: () => store.getSnapshot()
    }),
    [
      activeTabRef,
      fileController,
      focusAreaRef,
      goalModeRef,
      handleGoalCommand,
      handleScheduleCommand,
      managementController,
      openPanelsRef,
      pluginPanels,
      pluginRegistry,
      returnToPlanner,
      runBtwObserver,
      scheduleManager,
      selectWorkerSession,
      sendDirectWorkerMessage,
      setWebPanel,
      store,
      submitRef,
      switchTab,
      terminalController,
      triggerSteer
    ]
  );

  const webBridgeRef = useRef<TuiWebBridge>(webBridge);
  webBridgeRef.current = webBridge;

  useEffect(() => {
    if (!pluginRegistry) return;
    const bridge = webBridgeRef.current;
    void pluginRegistry
      .runHooks("tui/ready", bridge)
      .catch((error: unknown) => {
        console.error("[ATeam plugin hook:tui/ready]", error);
      });
    return () => {
      void pluginRegistry
        .runHooks("tui/stopping", webBridgeRef.current)
        .catch((error: unknown) => {
          console.error("[ATeam plugin hook:tui/stopping]", error);
        });
    };
  }, [pluginRegistry]);

  return webBridge;
}
