import {
  Box,
  render,
  useApp,
  useCursor,
  useInput,
  usePaste,
  useStdin,
  useWindowSize
} from "ink";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from "react";
import {
  DARK_THEME,
  LIGHT_THEME,
  createThemeState,
  type SystemThemeDetector,
  type TuiThemeMode,
  type TuiThemeState
} from "./theme.js";
import type {
  TuiManagementController,
  TuiManagementSnapshot,
  TuiRunSummary,
  TuiTab
} from "./management.js";
import type { TuiState, TuiStore, WorkerSession } from "./store.js";
import {
  SessionBrowser,
  type SessionBrowserWorker
} from "./session-browser.js";
import { FileViewer } from "./file-viewer.js";
import { TerminalPanel } from "./terminal-panel.js";
import {
  type ComposerState,
  deleteComposerGrapheme,
  insertComposerText,
  killComposerNextWord,
  killComposerPreviousWord,
  killComposerToLineEnd,
  killComposerToLineStart,
  layoutComposerLines,
  moveComposerLeft,
  moveComposerLineEnd,
  moveComposerLineStart,
  moveComposerRight,
  moveComposerVertical,
  moveComposerWordLeft,
  moveComposerWordRight
} from "./composer.js";
import { getElementBounds } from "./workbench-chrome.js";
import type { TuiFileController } from "../cli/file-controller.js";
import type { TuiTerminalController } from "../cli/terminal-controller.js";
import type {
  PluginRegistry,
  RendererContribution,
  ThemeContribution
} from "../plugins/index.js";
import type { SchedulePersistence } from "./scheduler.js";
import type { GoalVerifyRunner } from "./goal.js";
import { executeSlashCommand } from "./commands.js";
import {
  EMPTY_MEMORY_ACTION_STATE,
  EMPTY_SAVE_STATE,
  TooSmallScreen,
  errorMessage,
  isTuiViewportTooSmall,
  runStatusColor,
  wrapIndex,
  type TuiViewport,
  type TuiWorkbenchPanelState
} from "./views/primitives.js";
import {
  ChatPage,
  SPINNER_FRAMES,
  buildTranscriptLines,
  describeActiveActor,
  formatElapsed,
  getVisibleLines
} from "./views/chat.js";
import {
  AgentsPage,
  CONFIG_FIELDS,
  ConfigPage,
  DashboardPage,
  MemoryPage,
  PluginsPage,
  RolesPage,
  RunsPage,
  SettingsHeader,
  cycleSettingsTab,
  fallbackManagementSnapshot,
  type SettingsTab
} from "./views/settings.js";
import {
  ChatHeader,
  DockErrorBoundary,
  Footer,
  PermissionModal,
  PluginDockPanel,
  UnavailableDock
} from "./views/chrome.js";
import { useMouseInteraction } from "./hooks/use-mouse-interaction.js";
import { useManagementActions } from "./hooks/use-management-actions.js";
import { useGoalScheduler } from "./hooks/use-goal-scheduler.js";
import { useWorkbenchPanels } from "./hooks/use-workbench-panels.js";
import { useWebBridge } from "./hooks/use-web-bridge.js";
import {
  computeContextUsage,
  deriveSessionRuns,
  useTurnOrchestration,
  type TuiBtwObserveHandler,
  type TuiRunGoal,
  type TuiRunResult,
  type TuiWorkerMessageHandler
} from "./hooks/use-turn-orchestration.js";

// Re-export all public symbols for 100% backward compatibility.
export type {
  TuiRunResult,
  TuiRunGoal,
  TuiWorkerMessageHandler,
  TuiBtwObserveHandler
} from "./hooks/use-turn-orchestration.js";
export type {
  TuiWorkbenchPanel,
  TuiWorkbenchFocus,
  TuiWorkbenchPanelState,
  TuiViewport,
  AgentIconPresentation
} from "./views/primitives.js";
export {
  MIN_TUI_COLUMNS,
  MIN_TUI_ROWS,
  isTuiViewportTooSmall,
  TooSmallScreen,
  agentIconPresentation
} from "./views/primitives.js";
export type {
  MouseEvent,
  TranscriptPoint,
  TranscriptSelection
} from "./mouse.js";
export {
  computeScrollbarGeometry,
  charIndexAtDisplayColumn,
  normalizeTranscriptSelection,
  extractSelectedTranscriptText,
  parseMouseEvents,
  parseMouseClicks
} from "./mouse.js";
export type { ActiveActorInfo } from "./views/chat.js";
export {
  SPINNER_FRAMES,
  computeComposerCaretOffset,
  formatElapsed,
  describeActiveActor
} from "./views/chat.js";

export interface ATeamAppProps {
  store: TuiStore;
  runGoal: TuiRunGoal;
  cwd?: string;
  onExit?: () => void;
  onWorkerMessage?: TuiWorkerMessageHandler;
  onBtwObserve?: TuiBtwObserveHandler;
  runVerifyCommand?: GoalVerifyRunner;
  schedulePersistence?: SchedulePersistence;
  managementController?: TuiManagementController;
  fileController?: TuiFileController;
  terminalController?: TuiTerminalController;
  initialPanels?: Partial<TuiWorkbenchPanelState>;
  viewport?: TuiViewport;
  pluginRegistry?: PluginRegistry;
  detectSystemTheme?: SystemThemeDetector;
  copyToClipboard?: (text: string) => void;
}

export interface RunTuiOptions {
  store: TuiStore;
  cwd: string;
  runGoal: TuiRunGoal;
  onWorkerMessage?: TuiWorkerMessageHandler;
  onBtwObserve?: TuiBtwObserveHandler;
  runVerifyCommand?: GoalVerifyRunner;
  schedulePersistence?: SchedulePersistence;
  close?: () => void | Promise<void>;
  managementController?: TuiManagementController;
  fileController?: TuiFileController;
  terminalController?: TuiTerminalController;
  initialPanels?: Partial<TuiWorkbenchPanelState>;
  pluginRegistry?: PluginRegistry;
}

const EMPTY_COMPOSER: ComposerState = { draft: "", cursor: 0 };

export function ATeamApp({
  store,
  runGoal,
  cwd,
  onExit,
  onWorkerMessage,
  onBtwObserve,
  runVerifyCommand,
  schedulePersistence,
  managementController,
  fileController,
  terminalController,
  initialPanels,
  viewport,
  pluginRegistry,
  detectSystemTheme,
  copyToClipboard
}: ATeamAppProps): React.JSX.Element {
  const state = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot
  );
  const { exit } = useApp();
  const { setCursorPosition } = useCursor();
  const { stdin } = useStdin();
  const windowSize = useWindowSize();
  const columns = viewport?.columns ?? windowSize.columns;
  const rows = viewport?.rows ?? windowSize.rows;
  const viewportTooSmall = isTuiViewportTooSmall(columns, rows);
  const mainAreaRef = useRef<unknown>(null);
  const transcriptLinesRef = useRef<unknown>(null);
  const composerInputRef = useRef<unknown>(null);
  const [expandLongOutputs, setExpandLongOutputs] = useState(false);
  const [spinnerFrame, setSpinnerFrame] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const displayCwd = cwd ?? state.cwd;
  const [activeTab, setActiveTab] = useState<TuiTab>("chat");
  const activeTabRef = useRef<TuiTab>("chat");
  const lastSettingsTabRef = useRef<SettingsTab>("dashboard");
  const [management, setManagement] = useState<TuiManagementSnapshot>(() =>
    fallbackManagementSnapshot(store.getSnapshot())
  );
  const [activePluginThemeName, setActivePluginThemeName] = useState<
    string | null
  >(null);

  const pluginThemes = useMemo<readonly ThemeContribution[]>(
    () => pluginRegistry?.list("theme") ?? [],
    [pluginRegistry, management.plugins]
  );
  const pluginRenderers = useMemo<readonly RendererContribution[]>(
    () =>
      [...(pluginRegistry?.list("renderer") ?? [])].sort(
        (a, b) => (a.priority ?? 0) - (b.priority ?? 0)
      ),
    [pluginRegistry, management.plugins]
  );
  const themeState = useMemo(() => {
    const baseState = createThemeState(
      management.theme ?? "system",
      detectSystemTheme
    );
    if (!activePluginThemeName) return baseState;
    const custom = pluginThemes.find(
      (item) =>
        item.name.toLowerCase() === activePluginThemeName.toLowerCase() ||
        item.id.toLowerCase() === activePluginThemeName.toLowerCase()
    );
    if (!custom) return baseState;
    const basePalette = custom.base === "light" ? LIGHT_THEME : DARK_THEME;
    return {
      ...baseState,
      resolved: custom.base ?? "dark",
      palette: { ...basePalette, ...custom.palette }
    };
  }, [activePluginThemeName, detectSystemTheme, management.theme, pluginThemes]);
  const palette = themeState.palette;
  const pluginPanels = useMemo(
    () => pluginRegistry?.list("panel") ?? [],
    [pluginRegistry, management.plugins]
  );

  const {
    openPanels,
    openPanelsRef,
    focusArea,
    focusAreaRef,
    activePluginPanelId,
    activePluginPanel,
    updateFocusArea,
    togglePanel,
    blurPanel,
    focusSessions,
    closeSessions,
    focusFiles,
    closeFiles,
    focusTerminal,
    closeTerminal,
    focusPlugin,
    closePluginPanel,
    togglePluginPanel,
    setWebPanel
  } = useWorkbenchPanels({ initialPanels, pluginPanels });

  const [composer, setComposer] = useState<ComposerState>(EMPTY_COMPOSER);
  const [composerBounds, setComposerBounds] = useState<{
    x: number;
    y: number;
    width: number;
  } | null>(null);
  const [scrollOffset, setScrollOffset] = useState(0);
  const composerRef = useRef(composer);
  const maxScrollOffsetRef = useRef(0);
  const permissionModalOpenRef = useRef(false);
  const submitRef = useRef<(raw: string) => void>(() => undefined);
  const quittingRef = useRef(false);
  const mountedRef = useRef(true);
  const previousBusyRef = useRef(state.busy);
  const manualCancelRef = useRef(false);

  permissionModalOpenRef.current = state.permissionModal !== null;

  const updateComposer = useCallback(
    (updater: (current: ComposerState) => ComposerState): void => {
      // Input events can arrive in the same tick (for example, pasted text
      // followed by Enter). Keep the ref authoritative so submission never
      // observes a stale draft while React batches the visual update.
      const next = updater(composerRef.current);
      composerRef.current = next;
      setComposer(next);
    },
    []
  );

  const activeWorkerSession = useMemo<WorkerSession | null>(() => {
    const target = state.activeTarget;
    if (target.kind !== "worker") return null;
    return (
      state.workerSessions.find((worker) => worker.taskId === target.taskId) ??
      null
    );
  }, [state.activeTarget, state.workerSessions]);

  const {
    startPlannerTurn,
    triggerSteer,
    sendDirectWorkerMessage,
    queueFromComposer,
    runBtwObserver
  } = useTurnOrchestration({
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
  });

  const {
    goalMode,
    goalModeRef,
    goalLoopActiveRef,
    scheduleManager,
    scheduleSnapshot,
    stopGoalMode,
    handleGoalCommand,
    handleScheduleCommand,
    dispose: disposeGoalScheduler
  } = useGoalScheduler({
    store,
    displayCwd,
    startPlannerTurn,
    runVerifyCommand,
    schedulePersistence,
    pluginRegistry,
    mountedRef,
    quittingRef,
    manualCancelRef
  });

  const mgmt = useManagementActions({
    store,
    displayCwd,
    management,
    setManagement,
    managementController,
    mountedRef
  });

  const isChatView = activeTab === "chat";
  const showSessionsDock = isChatView && openPanels.sessions;
  const showFilesDock = isChatView && openPanels.files;
  const showTerminalDock = isChatView && openPanels.terminal;
  const leftPanelWidth = Math.max(22, Math.min(34, Math.floor(columns * 0.22)));
  const rightPanelWidth = Math.max(26, Math.min(44, Math.floor(columns * 0.3)));
  const pluginPanelWidth = Math.max(
    24,
    Math.min(34, Math.floor(columns * 0.25))
  );
  const pluginLocation = isChatView
    ? (activePluginPanel?.location ?? null)
    : null;
  const occupiedColumns =
    (showSessionsDock ? leftPanelWidth : 0) +
    (showFilesDock ? rightPanelWidth : 0) +
    (pluginLocation === "left" ? pluginPanelWidth : 0) +
    (pluginLocation === "right" ? pluginPanelWidth : 0);
  const centralWidth = Math.max(20, columns - occupiedColumns);
  const wide = centralWidth >= 100;
  const headerChrome = isChatView ? (pluginPanels.length > 0 ? 5 : 4) : 8;
  const availableHeight = Math.max(10, rows - headerChrome);
  const terminalDrawerHeight = showTerminalDock
    ? Math.max(7, Math.min(14, Math.floor(availableHeight * 0.32)))
    : 0;
  const bottomPluginHeight =
    pluginLocation === "bottom"
      ? Math.max(6, Math.min(12, Math.floor(availableHeight * 0.28)))
      : 0;
  const workbenchHeight = Math.max(
    6,
    availableHeight - terminalDrawerHeight - bottomPluginHeight
  );
  const displayedTranscript = activeWorkerSession
    ? activeWorkerSession.messages
    : state.transcript;
  const hasExecution =
    !activeWorkerSession &&
    (state.tasks.length > 0 || state.workers.length > 0) &&
    state.runStatus !== "completed";
  const executionReserve = hasExecution ? (wide ? 6 : 10) : 0;
  const thinkingReserve = state.busy || activeWorkerSession?.busy ? 2 : 0;
  const workerBannerReserve = activeWorkerSession ? 2 : 0;
  const btwReserve = state.btwObserver ? 5 : 0;
  const queueReserve = state.queuedPrompts.length > 0 ? 2 : 0;
  const showGoalBanner =
    !activeWorkerSession &&
    goalMode !== null &&
    (goalMode.status === "running" ||
      goalMode.status === "pausing" ||
      goalMode.status === "paused" ||
      goalMode.status === "blocked" ||
      goalMode.status === "max_rounds");
  const goalReserve = showGoalBanner ? 2 : 0;
  const showScheduleBanner =
    !activeWorkerSession && scheduleSnapshot.activeCount > 0;
  const scheduleReserve = showScheduleBanner ? 2 : 0;
  const composerPrefixWidth = activeWorkerSession
    ? activeWorkerSession.taskId.length + 4
    : 2;
  const composerWrapCols = Math.max(
    4,
    composerBounds?.width ??
      Math.max(12, centralWidth - 4 - composerPrefixWidth)
  );
  const composerWrapColsRef = useRef(composerWrapCols);
  composerWrapColsRef.current = composerWrapCols;
  const composerLayout = useMemo(
    () => layoutComposerLines(composer.draft, composer.cursor, composerWrapCols),
    [composer.draft, composer.cursor, composerWrapCols]
  );
  const composerReserve = 3 + Math.max(1, composerLayout.lines.length);
  const transcriptViewportLines = Math.max(
    3,
    workbenchHeight -
      composerReserve -
      executionReserve -
      thinkingReserve -
      workerBannerReserve -
      btwReserve -
      queueReserve -
      goalReserve -
      scheduleReserve -
      1
  );
  // Reserve 2 columns for padding and 2 columns for the right-side scrollbar.
  const transcriptWrapWidth = Math.max(16, centralWidth - 6);
  const transcriptLines = useMemo(
    () =>
      buildTranscriptLines(displayedTranscript, transcriptWrapWidth, {
        foldLongOutput: !expandLongOutputs,
        renderers: pluginRenderers
      }),
    [
      displayedTranscript,
      expandLongOutputs,
      pluginRenderers,
      transcriptWrapWidth
    ]
  );
  const maxScrollOffset = Math.max(
    0,
    transcriptLines.length - transcriptViewportLines
  );
  maxScrollOffsetRef.current = maxScrollOffset;
  const clampedScrollOffset = Math.min(scrollOffset, maxScrollOffset);
  const visibleStartIndex =
    transcriptLines.length <= transcriptViewportLines
      ? 0
      : Math.max(
          0,
          Math.max(0, transcriptLines.length - clampedScrollOffset) -
            transcriptViewportLines
        );
  const visibleTranscriptLines = useMemo(
    () =>
      getVisibleLines(
        transcriptLines,
        transcriptViewportLines,
        clampedScrollOffset
      ),
    [transcriptLines, transcriptViewportLines, clampedScrollOffset]
  );
  const transcriptRenderRef = useRef({
    lines: transcriptLines,
    visibleLines: visibleTranscriptLines,
    visibleStartIndex
  });
  transcriptRenderRef.current = {
    lines: transcriptLines,
    visibleLines: visibleTranscriptLines,
    visibleStartIndex
  };
  const hiddenOlder =
    transcriptLines.length >
    visibleTranscriptLines.length + clampedScrollOffset;
  const hiddenNewer = clampedScrollOffset > 0;
  const pageScrollStep = Math.max(1, transcriptViewportLines - 2);

  const anyBackgroundActivity =
    state.busy ||
    state.btwObserver?.status === "running" ||
    state.workerSessions.some(
      (worker) => worker.busy || worker.startedAt !== null
    );

  useEffect(() => {
    if (!anyBackgroundActivity) {
      setSpinnerFrame(0);
      return;
    }
    setNowMs(Date.now());
    const timer = setInterval(() => {
      setSpinnerFrame((frameIndex) => (frameIndex + 1) % SPINNER_FRAMES.length);
      setNowMs(Date.now());
    }, 200);
    return () => {
      clearInterval(timer);
    };
  }, [anyBackgroundActivity]);

  // Low-frequency countdown tick when idle with active schedules (avoids chat jitter).
  const nextScheduleAt = scheduleSnapshot.nextJob?.nextRunAt ?? null;
  useEffect(() => {
    if (anyBackgroundActivity || nextScheduleAt === null) return;
    const remaining = Math.max(0, nextScheduleAt - Date.now());
    const intervalMs = remaining <= 60_000 ? 1_000 : 10_000;
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, intervalMs);
    timer.unref?.();
    return () => {
      clearInterval(timer);
    };
  }, [anyBackgroundActivity, nextScheduleAt]);

  // Synchronize the real terminal hardware cursor to the Chat composer caret
  // DURING RENDER (before Ink's useInsertionEffect pushes it into log-update),
  // so every keystroke, deletion, and arrow move updates the hardware cursor &
  // OS IME pre-edit anchor on the very same frame with zero lag.
  const chatComposerFocused =
    !viewportTooSmall &&
    activeTab === "chat" &&
    focusArea === "main" &&
    state.permissionModal === null;

  if (chatComposerFocused && composerBounds && composerBounds.width > 0) {
    setCursorPosition({
      x:
        composerBounds.x +
        Math.min(Math.max(0, composerBounds.width - 1), composerLayout.caretCol),
      y: composerBounds.y + composerLayout.caretRow
    });
  } else {
    setCursorPosition(undefined);
  }

  useLayoutEffect(() => {
    if (!chatComposerFocused) return;
    const bounds = getElementBounds(composerInputRef.current);
    if (!bounds || bounds.width <= 0) return;
    setComposerBounds((prev) =>
      prev &&
      prev.x === bounds.x &&
      prev.y === bounds.y &&
      prev.width === bounds.width
        ? prev
        : { x: bounds.x, y: bounds.y, width: bounds.width }
    );
  });

  const { registerClick, selection, selectionRef, updateSelection, copyNotice } =
    useMouseInteraction({
      stdin,
      mainAreaRef,
      transcriptLinesRef,
      transcriptRenderRef,
      activeTabRef,
      focusAreaRef,
      permissionModalOpenRef,
      maxScrollOffsetRef,
      mountedRef,
      updateFocusArea,
      setScrollOffset,
      copyToClipboard
    });

  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    []
  );

  useEffect(
    () => () => {
      terminalController?.stop();
    },
    [terminalController]
  );

  const switchTab = useCallback(
    (tab: TuiTab): void => {
      if (tab !== "chat") {
        lastSettingsTabRef.current = tab;
      }
      activeTabRef.current = tab;
      setActiveTab(tab);
      updateFocusArea("main");
      if (tab !== "chat") setScrollOffset(0);
    },
    [updateFocusArea]
  );

  const openSettings = useCallback((): void => {
    switchTab(lastSettingsTabRef.current);
  }, [switchTab]);

  const returnToChat = useCallback((): void => {
    switchTab("chat");
  }, [switchTab]);

  const applyTheme = useCallback(
    async (nextTheme: TuiThemeMode): Promise<TuiThemeState> => {
      if (managementController?.setTheme) {
        const next = await managementController.setTheme(nextTheme);
        if (mountedRef.current) {
          setManagement(next);
        }
        return createThemeState(next.theme ?? nextTheme, detectSystemTheme);
      }
      if (mountedRef.current) {
        setManagement((current) => ({ ...current, theme: nextTheme }));
      }
      return createThemeState(nextTheme, detectSystemTheme);
    },
    [detectSystemTheme, managementController]
  );

  const openSession = useCallback(
    async (run: TuiRunSummary): Promise<void> => {
      const currentSnapshot = store.getSnapshot();
      const currentGroupId =
        currentSnapshot.sessionId ??
        currentSnapshot.runId ??
        (currentSnapshot.workerSessions.length > 0 ? "active-group" : null);
      if (currentGroupId && run.id === currentGroupId) {
        store.setActiveTarget({ kind: "planner" });
        setScrollOffset(0);
        switchTab("chat");
        return;
      }
      if (managementController?.loadSession) {
        try {
          const detail = await managementController.loadSession(run.id);
          if (detail) {
            store.loadSession({
              id: detail.session.id,
              title: detail.session.title,
              cwd: detail.session.cwd,
              ...(detail.session.summary !== undefined
                ? { summary: detail.session.summary }
                : {}),
              ...(detail.session.compactedUpToSeq !== undefined
                ? { compactedUpToSeq: detail.session.compactedUpToSeq }
                : {}),
              messages: detail.messages,
              ...(detail.latestRun
                ? {
                    latestRun: {
                      id: detail.latestRun.id,
                      status: detail.latestRun.status as TuiState["runStatus"]
                    }
                  }
                : {})
            });
            switchTab("chat");
            return;
          }
        } catch (error: unknown) {
          store.addSystemMessage(
            `Failed to load session ${run.id}: ${errorMessage(error)}`
          );
          switchTab("chat");
          return;
        }
      }
      const summary = run.summary?.trim();
      store.addSystemMessage(
        [
          `Opened session ${run.id} · ${run.status}`,
          run.goal,
          ...(summary ? [`Summary: ${summary}`] : [])
        ].join("\n")
      );
      switchTab("chat");
    },
    [managementController, store, switchTab]
  );

  const createNewSession = useCallback(async (): Promise<void> => {
    store.resetConversation();
    if (managementController?.createSession) {
      try {
        const created = await managementController.createSession(displayCwd);
        if (!mountedRef.current) return;
        store.setSession(created.id, created.title);
        void mgmt.refreshManagement();
      } catch {
        // Fallback to lazy session creation on first message.
      }
    }
    store.addSystemMessage("Started a new session.");
    switchTab("chat");
  }, [displayCwd, managementController, mgmt.refreshManagement, store, switchTab]);

  const deleteSessionFromBrowser = useCallback(
    async (run: TuiRunSummary): Promise<void> => {
      if (!managementController?.deleteSession) return;
      try {
        const next = await managementController.deleteSession(run.id);
        if (!mountedRef.current) return;
        setManagement(next);
        if (store.getSnapshot().sessionId === run.id) {
          store.resetConversation();
        }
      } catch (error: unknown) {
        if (!mountedRef.current) return;
        store.addSystemMessage(
          `Delete session failed: ${errorMessage(error)}`
        );
      }
    },
    [managementController, store]
  );

  const quit = useCallback((): void => {
    if (quittingRef.current) return;
    quittingRef.current = true;
    manualCancelRef.current = true;
    disposeGoalScheduler();
    store.cancelActiveRun("Exiting ATeam");
    onExit?.();
    exit();
  }, [disposeGoalScheduler, exit, onExit, store]);

  const selectWorkerSession = useCallback(
    (taskId: string): void => {
      const exists = store
        .getSnapshot()
        .workerSessions.some((worker) => worker.taskId === taskId);
      if (!exists) {
        store.addSystemMessage(
          `Worker "${taskId}" not found in the active task group.`
        );
        return;
      }
      store.setActiveTarget({ kind: "worker", taskId });
      setScrollOffset(0);
      switchTab("chat");
    },
    [store, switchTab]
  );

  const returnToPlanner = useCallback((): void => {
    store.setActiveTarget({ kind: "planner" });
    setScrollOffset(0);
  }, [store]);

  const submit = useCallback(
    (raw: string): void => {
      const goal = raw.trim();
      updateComposer(() => EMPTY_COMPOSER);
      if (goal.length === 0) return;
      setScrollOffset(0);

      if (goal.startsWith("/")) {
        void executeSlashCommand(
          goal,
          state,
          store,
          displayCwd,
          quit,
          switchTab,
          openSettings,
          togglePanel,
          themeState,
          applyTheme,
          {
            triggerSteer,
            runBtwObserver,
            selectWorkerSession,
            returnToPlanner,
            selectPluginTheme: (name: string | null) => {
              setActivePluginThemeName(name);
            },
            runScheduleCommand: handleScheduleCommand,
            runGoalCommand: handleGoalCommand,
            stopGoalMode: () => {
              stopGoalMode(false);
            },
            getScheduleSnapshot: () => scheduleManager.getSnapshot(),
            getGoalMode: () => goalModeRef.current
          },
          managementController,
          setManagement,
          pluginRegistry
        );
        return;
      }

      if (activeWorkerSession) {
        sendDirectWorkerMessage(activeWorkerSession, goal);
        return;
      }

      if (state.busy) {
        triggerSteer(goal);
        return;
      }

      startPlannerTurn(goal);
    },
    [
      activeWorkerSession,
      applyTheme,
      displayCwd,
      goalModeRef,
      handleGoalCommand,
      handleScheduleCommand,
      managementController,
      openSettings,
      pluginRegistry,
      quit,
      returnToPlanner,
      runBtwObserver,
      scheduleManager,
      selectWorkerSession,
      sendDirectWorkerMessage,
      startPlannerTurn,
      state,
      stopGoalMode,
      store,
      switchTab,
      themeState,
      togglePanel,
      triggerSteer,
      updateComposer
    ]
  );

  submitRef.current = submit;

  useEffect(() => {
    if (previousBusyRef.current && !state.busy) {
      void mgmt.refreshManagement();
      if (manualCancelRef.current) {
        manualCancelRef.current = false;
      } else if (!goalLoopActiveRef.current) {
        const next = store.dequeueNextPrompt();
        if (next) {
          const promptForPlanner =
            next.mode === "steer"
              ? `[Mid-turn user steer] ${next.text}`
              : next.text;
          startPlannerTurn(next.text, promptForPlanner);
        }
      }
    }
    previousBusyRef.current = state.busy;
  }, [
    goalLoopActiveRef,
    mgmt.refreshManagement,
    startPlannerTurn,
    state.busy,
    store
  ]);

  useWebBridge({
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
  });

  usePaste(
    (text) => {
      if (
        activeTab !== "chat" ||
        state.permissionModal ||
        focusAreaRef.current !== "main" ||
        viewportTooSmall
      ) {
        return;
      }
      updateComposer((current) => {
        const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        return insertComposerText(current, normalized);
      });
    },
    {
      isActive:
        activeTab === "chat" &&
        state.permissionModal === null &&
        focusAreaRef.current === "main" &&
        !viewportTooSmall
    }
  );

  useInput((input, key) => {
    if (selectionRef.current !== null && !input.startsWith("\u001B[<")) {
      updateSelection(null);
    }
    if (viewportTooSmall) {
      if (
        (key.ctrl && input.toLowerCase() === "c") ||
        key.escape ||
        input === "q"
      ) {
        quit();
      }
      return;
    }

    const modal = state.permissionModal;
    if (modal) {
      if (key.upArrow) {
        store.movePermissionSelection(-1);
        return;
      }
      if (key.downArrow) {
        store.movePermissionSelection(1);
        return;
      }
      if (key.return) {
        store.selectPermissionOption();
        return;
      }
      if (key.escape) {
        store.cancelPermission();
        return;
      }
      if (key.ctrl && input.toLowerCase() === "c") {
        store.cancelPermission();
        store.cancelActiveRun();
        return;
      }
      return;
    }

    if (activeTabRef.current === "chat") {
      if (key.ctrl && input.toLowerCase() === "b") {
        togglePanel("sessions");
        return;
      }
      if (key.ctrl && input.toLowerCase() === "o") {
        togglePanel("files");
        return;
      }
      if (
        key.ctrl &&
        input.toLowerCase() === "e" &&
        focusAreaRef.current !== "main"
      ) {
        togglePanel("files");
        return;
      }
      if (key.ctrl && input.toLowerCase() === "t") {
        togglePanel("terminal");
        return;
      }
    }

    if (focusAreaRef.current === "plugin") {
      if ((key.ctrl && input.toLowerCase() === "w") || key.escape) {
        closePluginPanel();
      }
      return;
    }

    // Docked panels own their own keyboard handler while focused. Keeping the
    // main workbench inactive prevents editor/terminal keystrokes from leaking
    // into tab navigation or the planner composer.
    if (focusAreaRef.current !== "main") return;

    // Ctrl+C is reserved for cancellation/exit. In legacy terminals Ctrl+1
    // and Ctrl+3 can be indistinguishable from Ctrl+A/C, so numbered tab
    // shortcuts are recognized when the terminal reports them distinctly
    // (for example, through the Kitty keyboard protocol).
    if (key.ctrl && input.toLowerCase() === "c") {
      if (state.busy || goalLoopActiveRef.current) {
        manualCancelRef.current = true;
        if (goalLoopActiveRef.current) {
          const msg = stopGoalMode(true);
          store.addSystemMessage(msg);
        } else {
          store.cancelActiveRun();
        }
      } else {
        quit();
      }
      return;
    }

    if (activeTab === "memory" && mgmt.addingMemory) {
      if (key.return) {
        void mgmt.saveNewMemory(mgmt.memoryDraft);
        return;
      }
      if (key.escape) {
        mgmt.setAddingMemory(false);
        mgmt.setMemoryDraft("");
        return;
      }
      if (key.ctrl && input.toLowerCase() === "u") {
        mgmt.setMemoryDraft("");
        return;
      }
      if (key.backspace || key.delete) {
        mgmt.setMemoryDraft((current) =>
          key.backspace ? current.slice(0, -1) : ""
        );
        return;
      }
      if (input.length > 0 && !key.ctrl && !key.meta) {
        mgmt.setMemoryDraft((current) => `${current}${input}`);
      }
      return;
    }

    if (activeTab === "config" && mgmt.editingModelField) {
      const editingField = mgmt.editingModelField;
      if (key.return) {
        setManagement((current) => ({
          ...current,
          [editingField]: mgmt.modelDraft.trim()
        }));
        mgmt.setConfigDirty(true);
        mgmt.setSaveState(EMPTY_SAVE_STATE);
        mgmt.setEditingModelField(null);
        return;
      }
      if (key.escape) {
        mgmt.setEditingModelField(null);
        mgmt.setModelDraft("");
        return;
      }
      if (key.ctrl && input.toLowerCase() === "u") {
        mgmt.setModelDraft("");
        return;
      }
      if (key.backspace || key.delete) {
        mgmt.setModelDraft((current) =>
          key.backspace ? current.slice(0, -1) : ""
        );
        return;
      }
      if (input.length > 0 && !key.ctrl && !key.meta) {
        mgmt.setModelDraft((current) => `${current}${input}`);
        return;
      }
      return;
    }

    if (activeTab !== "chat" && input === "q") {
      quit();
      return;
    }

    if (activeTab !== "chat" && key.escape) {
      returnToChat();
      return;
    }

    if (
      activeTab === "chat" &&
      key.escape &&
      composerRef.current.draft.length === 0
    ) {
      quit();
      return;
    }

    if (activeTab !== "chat" && input === "[") {
      switchTab(cycleSettingsTab(activeTab, -1));
      return;
    }
    if (activeTab !== "chat" && input === "]") {
      switchTab(cycleSettingsTab(activeTab, 1));
      return;
    }

    if (key.ctrl && input.toLowerCase() === "r") {
      void mgmt.refreshManagement();
      return;
    }

    if (activeTab === "agents") {
      if (key.upArrow) {
        mgmt.setSelectedAgentIndex((current) =>
          wrapIndex(current - 1, Math.max(1, management.agents.length))
        );
        return;
      }
      if (key.downArrow) {
        mgmt.setSelectedAgentIndex((current) =>
          wrapIndex(current + 1, Math.max(1, management.agents.length))
        );
        return;
      }
      if (input === "i" && !key.ctrl && !key.meta) {
        void mgmt.installSelectedAgent();
        return;
      }
      if (input === "u" && !key.ctrl && !key.meta) {
        void mgmt.updateSelectedAgent();
        return;
      }
      if (input === "I" && key.shift) {
        void mgmt.installAllAgents();
        return;
      }
      return;
    }

    if (activeTab === "plugins") {
      if (key.upArrow) {
        mgmt.setSelectedPluginIndex((current) =>
          wrapIndex(current - 1, Math.max(1, mgmt.managedPlugins.length))
        );
        return;
      }
      if (key.downArrow) {
        mgmt.setSelectedPluginIndex((current) =>
          wrapIndex(current + 1, Math.max(1, mgmt.managedPlugins.length))
        );
        return;
      }
      if (
        key.return ||
        (input === " " && !key.ctrl && !key.meta) ||
        (input === "e" && !key.ctrl && !key.meta)
      ) {
        void mgmt.toggleSelectedPlugin();
        return;
      }
      if (input === "r" && !key.ctrl && !key.meta) {
        void mgmt.reloadAllPlugins();
        return;
      }
      if (input === "c" && !key.ctrl && !key.meta) {
        void mgmt.checkSelectedPluginUpdates();
        return;
      }
      if (input === "u" && !key.ctrl && !key.meta) {
        void mgmt.updateSelectedPlugin();
        return;
      }
      if (input === "U" && key.shift) {
        void mgmt.updateAllManagedPlugins();
        return;
      }
      if (input === "b" && !key.ctrl && !key.meta) {
        void mgmt.rollbackSelectedPlugin();
        return;
      }
      if (input === "p" && !key.ctrl && !key.meta) {
        void mgmt.toggleSelectedPluginPin();
        return;
      }
      if (input === "a" && !key.ctrl && !key.meta) {
        void mgmt.cyclePluginAutoUpdate();
        return;
      }
      return;
    }

    if (activeTab === "roles") {
      if (key.upArrow) {
        mgmt.setSelectedRoleIndex((current) =>
          wrapIndex(current - 1, Math.max(1, mgmt.managedRoles.length))
        );
        return;
      }
      if (key.downArrow) {
        mgmt.setSelectedRoleIndex((current) =>
          wrapIndex(current + 1, Math.max(1, mgmt.managedRoles.length))
        );
        return;
      }
      if (input === "s" && !key.ctrl && !key.meta) {
        void mgmt.saveSelectedRole("workspace");
        return;
      }
      if (input === "g" && !key.ctrl && !key.meta) {
        void mgmt.saveSelectedRole("user");
        return;
      }
      if (input === "d" && !key.ctrl && !key.meta) {
        void mgmt.deleteSelectedRole();
        return;
      }
      if (input === "r" && !key.ctrl && !key.meta) {
        void mgmt.refreshManagement();
        return;
      }
      return;
    }

    if (activeTab === "memory") {
      if (key.upArrow) {
        mgmt.setSelectedMemoryIndex((current) =>
          wrapIndex(current - 1, Math.max(1, mgmt.filteredMemories.length))
        );
        return;
      }
      if (key.downArrow) {
        mgmt.setSelectedMemoryIndex((current) =>
          wrapIndex(current + 1, Math.max(1, mgmt.filteredMemories.length))
        );
        return;
      }
      if (input === "n" && !key.ctrl && !key.meta) {
        mgmt.setAddingMemory(true);
        mgmt.setMemoryDraft("");
        mgmt.setMemoryActionState(EMPTY_MEMORY_ACTION_STATE);
        return;
      }
      if (input === "d" && !key.ctrl && !key.meta) {
        void mgmt.deleteSelectedMemory();
        return;
      }
      if (input === "f" && !key.ctrl && !key.meta) {
        mgmt.cycleMemoryFilter();
        return;
      }
      return;
    }

    if (activeTab === "config") {
      if (key.ctrl && input.toLowerCase() === "s") {
        void mgmt.saveConfig();
        return;
      }
      if (key.return) {
        const field = CONFIG_FIELDS[mgmt.selectedConfigField]?.key;
        if (field === "plannerModel" || field === "workerModel") {
          mgmt.setEditingModelField(field);
          mgmt.setModelDraft(management[field]);
          return;
        }
      }
      if (key.upArrow) {
        mgmt.setSelectedConfigField((current) =>
          wrapIndex(current - 1, CONFIG_FIELDS.length)
        );
        return;
      }
      if (key.downArrow) {
        mgmt.setSelectedConfigField((current) =>
          wrapIndex(current + 1, CONFIG_FIELDS.length)
        );
        return;
      }
      if (key.leftArrow) {
        mgmt.changeConfigValue(-1);
        return;
      }
      if (key.rightArrow) {
        mgmt.changeConfigValue(1);
        return;
      }
      return;
    }

    if (activeTab !== "chat") return;

    if (key.ctrl && (input.toLowerCase() === "j" || input === "\n")) {
      updateComposer((current) => insertComposerText(current, "\n"));
      return;
    }

    if (key.ctrl) {
      const lower = input.toLowerCase();
      if (lower === "a") {
        updateComposer(moveComposerLineStart);
        return;
      }
      if (lower === "e") {
        updateComposer(moveComposerLineEnd);
        return;
      }
      if (lower === "u") {
        updateComposer(killComposerToLineStart);
        return;
      }
      if (lower === "k") {
        updateComposer(killComposerToLineEnd);
        return;
      }
      if (lower === "w") {
        updateComposer(killComposerPreviousWord);
        return;
      }
      if (lower === "h") {
        updateComposer((current) => deleteComposerGrapheme(current, true));
        return;
      }
      if (lower === "d") {
        updateComposer((current) => deleteComposerGrapheme(current, false));
        return;
      }
      if (lower === "f") {
        updateComposer(moveComposerRight);
        return;
      }
      if (lower === "l") {
        setExpandLongOutputs((current) => !current);
        return;
      }
      if (key.leftArrow) {
        updateComposer(moveComposerWordLeft);
        return;
      }
      if (key.rightArrow) {
        updateComposer(moveComposerWordRight);
        return;
      }
    }

    if (key.meta) {
      if (key.return) {
        const draft = composerRef.current.draft;
        updateComposer(() => EMPTY_COMPOSER);
        if (draft.trim().length > 0) {
          triggerSteer(draft);
        }
        return;
      }
      const lower = input.toLowerCase();
      if (lower === "b" || key.leftArrow) {
        updateComposer(moveComposerWordLeft);
        return;
      }
      if (lower === "f" || key.rightArrow) {
        updateComposer(moveComposerWordRight);
        return;
      }
      if (key.backspace) {
        updateComposer(killComposerPreviousWord);
        return;
      }
      if (lower === "d") {
        updateComposer(killComposerNextWord);
        return;
      }
    }

    if (key.pageUp) {
      setScrollOffset((offset) =>
        Math.min(maxScrollOffsetRef.current, offset + pageScrollStep)
      );
      return;
    }
    if (key.pageDown) {
      setScrollOffset((offset) => Math.max(0, offset - pageScrollStep));
      return;
    }

    if (key.tab) {
      queueFromComposer(composerRef.current.draft);
      return;
    }

    if (key.return) {
      submit(composerRef.current.draft);
      return;
    }

    if (key.escape) {
      updateComposer(() => EMPTY_COMPOSER);
      return;
    }

    if (key.backspace || key.delete) {
      updateComposer((current) =>
        deleteComposerGrapheme(current, key.backspace)
      );
      return;
    }

    if (key.leftArrow) {
      updateComposer(moveComposerLeft);
      return;
    }
    if (key.rightArrow) {
      updateComposer(moveComposerRight);
      return;
    }
    if (key.upArrow) {
      updateComposer((current) =>
        moveComposerVertical(current, composerWrapColsRef.current, -1)
      );
      return;
    }
    if (key.downArrow) {
      updateComposer((current) =>
        moveComposerVertical(current, composerWrapColsRef.current, 1)
      );
      return;
    }
    if (key.home) {
      updateComposer((current) => ({ ...current, cursor: 0 }));
      return;
    }
    if (key.end) {
      updateComposer((current) => ({
        ...current,
        cursor: current.draft.length
      }));
      return;
    }

    if (input.length > 0 && !key.ctrl && !key.meta) {
      const printable = input.replace(/[\u0000-\u001F\u007F]/g, "");
      if (printable.length > 0) {
        updateComposer((current) => insertComposerText(current, printable));
      }
    }
  });

  const sessionRuns = useMemo<TuiRunSummary[]>(
    () => deriveSessionRuns(management, state),
    [management, state]
  );

  const taskGroupWorkers = useMemo<SessionBrowserWorker[]>(
    () =>
      state.workerSessions.map((worker) => {
        const durationMs =
          worker.startedAt !== null
            ? Math.max(0, nowMs - worker.startedAt)
            : worker.lastDurationMs;
        return {
          taskId: worker.taskId,
          title: worker.title,
          role: worker.role,
          status: worker.status,
          kind: worker.kind,
          messageCount: worker.messages.length,
          ...(worker.stalled ? { stalled: true } : {}),
          ...(durationMs !== null
            ? { durationLabel: formatElapsed(durationMs) }
            : {})
        };
      }),
    [nowMs, state.workerSessions]
  );

  const activeTaskGroupId =
    state.sessionId ?? state.runId ?? sessionRuns[0]?.id ?? null;

  const contextUsage = useMemo(
    () => computeContextUsage(management, state),
    [management, state]
  );

  const activeWorkerDurationLabel = useMemo<string | null>(() => {
    if (!activeWorkerSession) return null;
    if (activeWorkerSession.startedAt !== null) {
      return formatElapsed(Math.max(0, nowMs - activeWorkerSession.startedAt));
    }
    if (activeWorkerSession.lastDurationMs !== null) {
      return formatElapsed(activeWorkerSession.lastDurationMs);
    }
    return null;
  }, [activeWorkerSession, nowMs]);

  if (viewportTooSmall) {
    return <TooSmallScreen columns={columns} rows={rows} onQuit={quit} />;
  }

  const statusColor = runStatusColor(state.runStatus);
  const activeActor = describeActiveActor(state);
  const spinnerIcon =
    SPINNER_FRAMES[spinnerFrame % SPINNER_FRAMES.length] ?? "⠋";
  const elapsedMs =
    state.busy && state.runStartedAt !== null
      ? Math.max(0, nowMs - state.runStartedAt)
      : 0;
  const elapsedLabel = formatElapsed(elapsedMs);
  const busyLabel =
    activeActor !== null
      ? `${activeActor.shortLabel} ${elapsedLabel}`
      : state.busy
        ? "working"
        : "ready";

  const terminalHeight = process.stdout.isTTY ? Math.max(1, rows) : undefined;
  return (
    <Box
      flexDirection="column"
      width="100%"
      {...(terminalHeight === undefined ? {} : { height: terminalHeight })}
      paddingX={1}
      overflow="hidden"
    >
      {isChatView ? (
        <ChatHeader
          state={state}
          snapshot={management}
          cwd={displayCwd}
          columns={columns}
          statusColor={statusColor}
          busyLabel={busyLabel}
          spinnerIcon={activeActor !== null ? spinnerIcon : null}
          palette={palette}
          openPanels={openPanels}
          focusArea={focusArea}
          pluginPanels={pluginPanels}
          activePluginPanelId={activePluginPanelId}
          registerClick={registerClick}
          onOpenSettings={openSettings}
          onTogglePanel={togglePanel}
          onTogglePluginPanel={togglePluginPanel}
        />
      ) : (
        <SettingsHeader
          state={state}
          snapshot={management}
          cwd={displayCwd}
          columns={columns}
          activeTab={activeTab}
          statusColor={statusColor}
          busyLabel={busyLabel}
          palette={palette}
          registerClick={registerClick}
          onSwitchTab={switchTab}
          onBackToChat={returnToChat}
        />
      )}

      <Box
        flexDirection="row"
        height={workbenchHeight}
        flexGrow={1}
        overflow="hidden"
      >
        {showSessionsDock ? (
          <DockErrorBoundary
            name="Sessions"
            width={leftPanelWidth}
            height={workbenchHeight}
          >
            <SessionBrowser
              runs={sessionRuns}
              activeRunId={activeTaskGroupId}
              taskGroupWorkers={taskGroupWorkers}
              activeWorkerTaskId={activeWorkerSession?.taskId ?? null}
              focused={
                focusArea === "sessions" && state.permissionModal === null
              }
              height={workbenchHeight}
              width={leftPanelWidth}
              onOpenRun={(run) => void openSession(run)}
              onSelectWorker={selectWorkerSession}
              onFocus={focusSessions}
              onClose={closeSessions}
              onBlur={blurPanel}
              onRefresh={() => void mgmt.refreshManagement()}
              onNewSession={() => void createNewSession()}
              {...(managementController?.deleteSession
                ? {
                    onDeleteSession: (run: TuiRunSummary) =>
                      void deleteSessionFromBrowser(run)
                  }
                : {})}
            />
          </DockErrorBoundary>
        ) : null}

        {pluginLocation === "left" && activePluginPanel ? (
          <DockErrorBoundary
            name={`Plugin: ${activePluginPanel.title}`}
            width={pluginPanelWidth}
            height={workbenchHeight}
          >
            <PluginDockPanel
              panel={activePluginPanel}
              focused={focusArea === "plugin" && state.permissionModal === null}
              width={pluginPanelWidth}
              height={workbenchHeight}
              registerClick={registerClick}
              onFocus={focusPlugin}
              onClose={closePluginPanel}
            />
          </DockErrorBoundary>
        ) : null}

        <Box
          ref={mainAreaRef as React.Ref<never>}
          flexDirection="column"
          flexGrow={1}
          height={workbenchHeight}
          overflow="hidden"
        >
          {activeTab === "dashboard" ? (
            <DashboardPage
              snapshot={management}
              themeState={themeState}
              wide={wide}
            />
          ) : null}
          {activeTab === "chat" ? (
            <ChatPage
              state={state}
              snapshot={management}
              cwd={displayCwd}
              composer={composer}
              composerLayout={composerLayout}
              showSoftwareCursor={process.stdout.isTTY !== true}
              visibleLines={visibleTranscriptLines}
              visibleStartIndex={visibleStartIndex}
              totalLines={transcriptLines.length}
              viewportLines={transcriptViewportLines}
              scrollOffset={clampedScrollOffset}
              hiddenOlder={hiddenOlder}
              hiddenNewer={hiddenNewer}
              hasExecution={hasExecution}
              activeActor={activeActor}
              activeWorkerSession={activeWorkerSession}
              activeWorkerDurationLabel={activeWorkerDurationLabel}
              spinnerIcon={spinnerIcon}
              elapsedLabel={elapsedLabel}
              selection={selection}
              transcriptLinesRef={transcriptLinesRef}
              composerInputRef={composerInputRef}
              palette={palette}
              wide={wide}
              registerClick={registerClick}
              onReturnToPlanner={returnToPlanner}
              onDismissBtw={() => store.dismissBtwObserver()}
              onClearQueue={() => {
                store.clearQueuedPrompts();
              }}
              goalMode={showGoalBanner ? goalMode : null}
              scheduleSnapshot={showScheduleBanner ? scheduleSnapshot : null}
              nowMs={nowMs}
              onGoalPauseToggle={() => {
                const current = goalModeRef.current;
                if (!current) return;
                const cmd = current.status === "running" ? "pause" : "resume";
                store.addSystemMessage(handleGoalCommand(cmd));
              }}
              onGoalStop={() => {
                store.addSystemMessage(handleGoalCommand("stop"));
              }}
              onScheduleList={() => {
                store.addSystemMessage(handleScheduleCommand("list"));
              }}
              onScheduleClear={() => {
                store.addSystemMessage(handleScheduleCommand("cancel all"));
              }}
            />
          ) : null}
          {activeTab === "config" ? (
            <ConfigPage
              snapshot={management}
              themeState={themeState}
              selectedIndex={mgmt.selectedConfigField}
              saveState={mgmt.saveState}
              dirty={mgmt.configDirty}
              hasController={managementController !== undefined}
              registerClick={registerClick}
              onSave={() => void mgmt.saveConfig()}
              editingModelField={mgmt.editingModelField}
              modelDraft={mgmt.modelDraft}
            />
          ) : null}
          {activeTab === "agents" ? (
            <AgentsPage
              agents={management.agents}
              selectedIndex={mgmt.selectedAgentIndex}
              installState={mgmt.installState}
              registerClick={registerClick}
              onInstallSelected={() => void mgmt.installSelectedAgent()}
              onUpdateSelected={() => void mgmt.updateSelectedAgent()}
              onInstallAll={() => void mgmt.installAllAgents()}
            />
          ) : null}
          {activeTab === "roles" ? (
            <RolesPage
              roles={mgmt.managedRoles}
              configuredMcpServers={management.configuredMcpServers ?? []}
              selectedIndex={mgmt.clampedRoleIndex}
              actionState={mgmt.roleActionState}
              registerClick={registerClick}
              onSelectIndex={(index) => mgmt.setSelectedRoleIndex(index)}
              onSaveProject={() => void mgmt.saveSelectedRole("workspace")}
              onSaveGlobal={() => void mgmt.saveSelectedRole("user")}
              onDeleteSelected={() => void mgmt.deleteSelectedRole()}
              onRefresh={() => void mgmt.refreshManagement()}
            />
          ) : null}
          {activeTab === "runs" ? <RunsPage runs={management.runs} /> : null}
          {activeTab === "plugins" ? (
            <PluginsPage
              plugins={mgmt.managedPlugins}
              pluginRoot={management.pluginRoot ?? "~/.ateam/plugins"}
              {...(management.pluginAutoUpdate
                ? { autoUpdate: management.pluginAutoUpdate }
                : {})}
              selectedIndex={mgmt.clampedPluginIndex}
              actionState={mgmt.pluginActionState}
              registerClick={registerClick}
              onToggleSelected={() => void mgmt.toggleSelectedPlugin()}
              onReload={() => void mgmt.reloadAllPlugins()}
              onCheckUpdates={() => void mgmt.checkSelectedPluginUpdates()}
              onUpdateSelected={() => void mgmt.updateSelectedPlugin()}
              onRollbackSelected={() => void mgmt.rollbackSelectedPlugin()}
              onTogglePin={() => void mgmt.toggleSelectedPluginPin()}
              onCycleAutoUpdate={() => void mgmt.cyclePluginAutoUpdate()}
            />
          ) : null}
          {activeTab === "memory" ? (
            <MemoryPage
              memories={mgmt.filteredMemories}
              totalCount={mgmt.allMemories.length}
              scopeFilter={mgmt.memoryScopeFilter}
              selectedIndex={mgmt.clampedMemoryIndex}
              adding={mgmt.addingMemory}
              draft={mgmt.memoryDraft}
              actionState={mgmt.memoryActionState}
              registerClick={registerClick}
              onAdd={() => {
                mgmt.setAddingMemory(true);
                mgmt.setMemoryDraft("");
                mgmt.setMemoryActionState(EMPTY_MEMORY_ACTION_STATE);
              }}
              onDeleteSelected={() => void mgmt.deleteSelectedMemory()}
              onCycleFilter={mgmt.cycleMemoryFilter}
            />
          ) : null}
        </Box>

        {pluginLocation === "right" && activePluginPanel ? (
          <DockErrorBoundary
            name={`Plugin: ${activePluginPanel.title}`}
            width={pluginPanelWidth}
            height={workbenchHeight}
          >
            <PluginDockPanel
              panel={activePluginPanel}
              focused={focusArea === "plugin" && state.permissionModal === null}
              width={pluginPanelWidth}
              height={workbenchHeight}
              registerClick={registerClick}
              onFocus={focusPlugin}
              onClose={closePluginPanel}
            />
          </DockErrorBoundary>
        ) : null}

        {showFilesDock ? (
          <DockErrorBoundary
            name="Files"
            width={rightPanelWidth}
            height={workbenchHeight}
          >
            <FileViewer
              {...(fileController ? { controller: fileController } : {})}
              root={displayCwd}
              focused={focusArea === "files" && state.permissionModal === null}
              height={workbenchHeight}
              width={rightPanelWidth}
              onFocus={focusFiles}
              onClose={closeFiles}
            />
          </DockErrorBoundary>
        ) : null}
      </Box>

      {showTerminalDock ? (
        <DockErrorBoundary
          name="Terminal"
          width="100%"
          height={terminalDrawerHeight}
        >
          {terminalController ? (
            <TerminalPanel
              controller={terminalController}
              focused={
                focusArea === "terminal" && state.permissionModal === null
              }
              height={terminalDrawerHeight}
              width={Math.max(20, columns - 2)}
              onFocus={focusTerminal}
              onBlur={blurPanel}
              onClose={closeTerminal}
            />
          ) : (
            <UnavailableDock
              title="Terminal"
              height={terminalDrawerHeight}
              registerClick={registerClick}
              onFocus={focusTerminal}
              onClose={closeTerminal}
            />
          )}
        </DockErrorBoundary>
      ) : null}

      {pluginLocation === "bottom" && activePluginPanel ? (
        <DockErrorBoundary
          name={`Plugin: ${activePluginPanel.title}`}
          width="100%"
          height={bottomPluginHeight}
        >
          <PluginDockPanel
            panel={activePluginPanel}
            focused={focusArea === "plugin" && state.permissionModal === null}
            width={Math.max(20, columns - 2)}
            height={bottomPluginHeight}
            registerClick={registerClick}
            onFocus={() => updateFocusArea("plugin")}
            onClose={closePluginPanel}
          />
        </DockErrorBoundary>
      ) : null}

      {state.permissionModal ? (
        <PermissionModal state={state.permissionModal} />
      ) : null}

      <Footer
        activeTab={activeTab}
        state={state}
        columns={columns}
        focusArea={focusArea}
        openPanels={openPanels}
        refreshState={mgmt.refreshState}
        activeActor={activeActor}
        spinnerIcon={spinnerIcon}
        elapsedLabel={elapsedLabel}
        copyNotice={copyNotice}
        contextUsage={contextUsage}
        palette={palette}
        registerClick={registerClick}
        onQuit={quit}
      />
    </Box>
  );
}

export const TuiApp = ATeamApp;

export async function runTui(options: RunTuiOptions): Promise<void> {
  const {
    store,
    cwd,
    runGoal,
    onWorkerMessage,
    onBtwObserve,
    runVerifyCommand,
    schedulePersistence,
    close,
    managementController,
    fileController,
    terminalController,
    initialPanels,
    pluginRegistry
  } = options;
  const useFullscreen = process.stdout.isTTY === true;
  if (useFullscreen) {
    // Do not emit \u001B[?25l here — Ink's useCursor() hook manages hardware
    // cursor visibility & position so OS IME candidate popups track the input.
    process.stdout.write(
      "\u001B[?1049h\u001B[?1000h\u001B[?1002h\u001B[?1006h\u001B[H\u001B[2J\u001B[3J"
    );
  }

  let instance: ReturnType<typeof render> | undefined;
  const handleStdinError = (error: NodeJS.ErrnoException): void => {
    if (error.code === "EIO" || error.code === "EBADF") {
      instance?.unmount();
    }
  };
  process.stdin.on("error", handleStdinError);
  try {
    instance = render(
      <ATeamApp
        store={store}
        cwd={cwd}
        runGoal={runGoal}
        {...(onWorkerMessage ? { onWorkerMessage } : {})}
        {...(onBtwObserve ? { onBtwObserve } : {})}
        {...(runVerifyCommand ? { runVerifyCommand } : {})}
        {...(schedulePersistence ? { schedulePersistence } : {})}
        {...(managementController ? { managementController } : {})}
        {...(fileController ? { fileController } : {})}
        {...(terminalController ? { terminalController } : {})}
        {...(initialPanels ? { initialPanels } : {})}
        {...(pluginRegistry ? { pluginRegistry } : {})}
      />,
      {
        exitOnCtrlC: false,
        patchConsole: true,
        incrementalRendering: true,
        maxFps: 20
      }
    );
    await instance.waitUntilExit();
  } finally {
    process.stdin.off("error", handleStdinError);
    store.cancelActiveRun("TUI closed");
    terminalController?.stop();
    try {
      if (close) await close();
    } finally {
      instance?.unmount();
      if (useFullscreen) {
        process.stdout.write(
          "\u001B[?1002l\u001B[?1000l\u001B[?1006l\u001B[?25h\u001B[?1049l"
        );
      }
    }
  }
}
