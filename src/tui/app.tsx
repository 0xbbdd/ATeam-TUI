import {
  Box,
  Text,
  measureElement,
  render,
  useApp,
  useCursor,
  useInput,
  usePaste,
  useStdin,
  useWindowSize
} from "ink";
import {
  Component,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ErrorInfo,
  type ReactNode
} from "react";
import {
  DARK_THEME,
  LIGHT_THEME,
  THEME_MODES,
  createThemeState,
  formatThemeLabel,
  isThemeMode,
  type SystemThemeDetector,
  type TuiThemeMode,
  type TuiThemePalette,
  type TuiThemeState
} from "./theme.js";
import type {
  TuiAgentStatus,
  TuiManagementController,
  TuiManagementSnapshot,
  TuiManagementUpdate,
  TuiMemoryKind,
  TuiMemoryRecord,
  TuiMemoryScope,
  TuiPermissionPolicy,
  TuiPluginAutoUpdateConfig,
  TuiPluginStatus,
  TuiRunSummary,
  TuiTab
} from "./management.js";
import type {
  TuiState,
  TuiStore,
  TuiTask,
  TuiWorker,
  WorkerSession
} from "./store.js";
import {
  SessionBrowser,
  type SessionBrowserWorker
} from "./session-browser.js";
import type { AgentRole } from "../protocol/team.js";
import { FileViewer } from "./file-viewer.js";
import { TerminalPanel } from "./terminal-panel.js";
import { copyTextToClipboard } from "./clipboard.js";
import {
  renderMarkdownLines,
  stringDisplayWidth,
  type MarkdownLineVariant,
  type MarkdownSpan
} from "./markdown.js";
import {
  type ComposerLayout,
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
import { getElementBounds, isPointInside } from "./workbench-chrome.js";
import type { TuiFileController } from "../cli/file-controller.js";
import type { TuiTerminalController } from "../cli/terminal-controller.js";
import type {
  PanelContribution,
  PluginRegistry,
  RendererContribution,
  ThemeContribution,
  TuiWebBridge
} from "../plugins/index.js";
import {
  DEFAULT_CONTEXT_BUDGET_TOKENS,
  buildFallbackSemanticSummary,
  compressHistoricalContent,
  estimateMessageTokens,
  estimateTokens,
  formatTokenCount
} from "../session/index.js";
import {
  ScheduleManager,
  formatDurationShort,
  formatScheduleHelpText,
  formatScheduleListText,
  parseScheduleCommand,
  type ScheduleJob,
  type SchedulePersistence,
  type ScheduleSnapshot
} from "./scheduler.js";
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
} from "./goal.js";

export interface TuiRunResult {
  status: "completed" | "failed" | "cancelled";
  summary: string;
}

export type TuiRunGoal = (
  goal: string,
  signal: AbortSignal,
  sessionId?: string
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

export type TuiWorkbenchPanel = "sessions" | "files" | "terminal";
export type TuiWorkbenchFocus = "main" | TuiWorkbenchPanel | "plugin";

export type TuiWorkbenchPanelState = Record<TuiWorkbenchPanel, boolean>;

export interface TuiViewport {
  columns: number;
  rows: number;
}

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

interface SaveState {
  status: "idle" | "saving" | "saved" | "error";
  message: string;
}

interface RefreshState {
  status: "idle" | "refreshing" | "error";
  message: string;
}

interface InstallState {
  status: "idle" | "installing" | "installed" | "error";
  message: string;
}

interface PluginActionState {
  status: "idle" | "working" | "done" | "error";
  message: string;
}

interface MemoryActionState {
  status: "idle" | "working" | "done" | "error";
  message: string;
}

type MemoryScopeFilter = "all" | TuiMemoryScope;

type ConfigField = keyof TuiManagementUpdate;

interface ClickRegistration {
  ref: React.RefObject<unknown>;
  onClick: () => void;
}

type RegisterClick = (
  id: string,
  ref: React.RefObject<unknown>,
  onClick: () => void
) => () => void;

interface MouseClick {
  x: number;
  y: number;
}

export interface MouseEvent {
  kind: "click" | "drag" | "release" | "wheel-up" | "wheel-down";
  x: number;
  y: number;
}

export interface TranscriptPoint {
  readonly lineIndex: number;
  readonly col: number;
}

export interface TranscriptSelection {
  readonly anchor: TranscriptPoint;
  readonly focus: TranscriptPoint;
  readonly dragging: boolean;
}

export interface ActiveActorInfo {
  readonly actor: "planner" | "worker" | "reviewer";
  readonly roleLabel: string;
  readonly shortLabel: string;
  readonly detail: string;
}

export const SPINNER_FRAMES = [
  "⠋",
  "⠙",
  "⠹",
  "⠸",
  "⠼",
  "⠴",
  "⠦",
  "⠧",
  "⠇",
  "⠏"
] as const;

interface TranscriptLine {
  readonly key: string;
  readonly kind: "spacer" | "user" | "planner" | "worker" | "system" | "error";
  readonly text: string;
  readonly spans?: readonly MarkdownSpan[];
  readonly variant?: MarkdownLineVariant;
  readonly firstLine?: boolean;
  readonly lastLine?: boolean;
  readonly softWrappedFromPrev?: boolean;
  readonly streaming?: boolean;
  readonly taskId?: string;
  readonly durationMs?: number;
}

const EMPTY_COMPOSER: ComposerState = { draft: "", cursor: 0 };
const EMPTY_SAVE_STATE: SaveState = { status: "idle", message: "" };
const EMPTY_REFRESH_STATE: RefreshState = { status: "idle", message: "" };
const EMPTY_INSTALL_STATE: InstallState = { status: "idle", message: "" };
const EMPTY_PLUGIN_ACTION_STATE: PluginActionState = {
  status: "idle",
  message: ""
};
const EMPTY_MEMORY_ACTION_STATE: MemoryActionState = {
  status: "idle",
  message: ""
};
const MEMORY_SCOPE_FILTERS: ReadonlyArray<MemoryScopeFilter> = [
  "all",
  "project",
  "global",
  "session",
  "role"
];
export const MIN_TUI_COLUMNS = 80;
export const MIN_TUI_ROWS = 24;
const DEFAULT_WORKBENCH_PANELS: TuiWorkbenchPanelState = {
  sessions: false,
  files: false,
  terminal: false
};

type SettingsTab = Exclude<TuiTab, "chat">;

const SETTINGS_TABS: ReadonlyArray<{
  id: SettingsTab;
  label: string;
  short: string;
}> = [
  { id: "dashboard", label: "Dashboard", short: "Dash" },
  { id: "config", label: "Config", short: "Config" },
  { id: "agents", label: "Agents", short: "Agents" },
  { id: "runs", label: "Runs", short: "Runs" },
  { id: "plugins", label: "Plugins", short: "Plug" },
  { id: "memory", label: "Memory", short: "Mem" }
];

const CONFIG_FIELDS: ReadonlyArray<{ key: ConfigField; label: string }> = [
  { key: "plannerHarness", label: "Planner harness" },
  { key: "plannerModel", label: "Planner model" },
  { key: "workerHarness", label: "Worker harness" },
  { key: "workerModel", label: "Worker model" },
  { key: "permissionPolicy", label: "Permission policy" },
  { key: "maxConcurrency", label: "Max concurrency" },
  { key: "theme", label: "Theme" }
];

const PERMISSION_POLICIES: ReadonlyArray<TuiPermissionPolicy> = [
  "ask",
  "allow",
  "deny",
  "safe"
];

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
  const clickRegistrations = useRef(new Map<string, ClickRegistration>());
  const mainAreaRef = useRef<unknown>(null);
  const transcriptLinesRef = useRef<unknown>(null);
  const composerInputRef = useRef<unknown>(null);
  const [expandLongOutputs, setExpandLongOutputs] = useState(false);
  const [selection, setSelection] = useState<TranscriptSelection | null>(null);
  const selectionRef = useRef<TranscriptSelection | null>(null);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [spinnerFrame, setSpinnerFrame] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const copyHandlerRef = useRef<(text: string) => void>(
    copyToClipboard ?? ((value) => void copyTextToClipboard(value))
  );
  copyHandlerRef.current =
    copyToClipboard ?? ((value) => void copyTextToClipboard(value));
  const displayCwd = cwd ?? state.cwd;
  const [activeTab, setActiveTab] = useState<TuiTab>("chat");
  const activeTabRef = useRef<TuiTab>("chat");
  const lastSettingsTabRef = useRef<SettingsTab>("dashboard");
  const [openPanels, setOpenPanels] = useState<TuiWorkbenchPanelState>(() => ({
    ...DEFAULT_WORKBENCH_PANELS,
    ...initialPanels
  }));
  const openPanelsRef = useRef(openPanels);
  const [focusArea, setFocusArea] = useState<TuiWorkbenchFocus>("main");
  const focusAreaRef = useRef<TuiWorkbenchFocus>("main");
  const [activePluginPanelId, setActivePluginPanelId] = useState<string | null>(
    null
  );
  const [management, setManagement] = useState<TuiManagementSnapshot>(() =>
    fallbackManagementSnapshot(store.getSnapshot())
  );
  const [activePluginThemeName, setActivePluginThemeName] = useState<string | null>(
    null
  );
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
    const baseState = createThemeState(management.theme ?? "system", detectSystemTheme);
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
  const activePluginPanel =
    pluginPanels.find((panel) => panel.id === activePluginPanelId) ?? null;

  const updateOpenPanels = useCallback(
    (
      update: (
        current: TuiWorkbenchPanelState
      ) => TuiWorkbenchPanelState
    ): void => {
      const next = update(openPanelsRef.current);
      openPanelsRef.current = next;
      setOpenPanels(next);
    },
    []
  );

  const updateFocusArea = useCallback(
    (
      update: TuiWorkbenchFocus | ((current: TuiWorkbenchFocus) => TuiWorkbenchFocus)
    ): void => {
      const next =
        typeof update === "function" ? update(focusAreaRef.current) : update;
      focusAreaRef.current = next;
      setFocusArea(next);
    },
    []
  );
  const [selectedConfigField, setSelectedConfigField] = useState(0);
  const [saveState, setSaveState] = useState<SaveState>(EMPTY_SAVE_STATE);
  const [refreshState, setRefreshState] =
    useState<RefreshState>(EMPTY_REFRESH_STATE);
  const [installState, setInstallState] =
    useState<InstallState>(EMPTY_INSTALL_STATE);
  const [selectedAgentIndex, setSelectedAgentIndex] = useState(0);
  const [selectedPluginIndex, setSelectedPluginIndex] = useState(0);
  const [pluginActionState, setPluginActionState] = useState<PluginActionState>(
    EMPTY_PLUGIN_ACTION_STATE
  );
  const [selectedMemoryIndex, setSelectedMemoryIndex] = useState(0);
  const [memoryScopeFilter, setMemoryScopeFilter] =
    useState<MemoryScopeFilter>("all");
  const [addingMemory, setAddingMemory] = useState(false);
  const [memoryDraft, setMemoryDraft] = useState("");
  const [memoryActionState, setMemoryActionState] = useState<MemoryActionState>(
    EMPTY_MEMORY_ACTION_STATE
  );
  const [configDirty, setConfigDirty] = useState(false);
  const [editingModelField, setEditingModelField] = useState<
    "plannerModel" | "workerModel" | null
  >(null);
  const [modelDraft, setModelDraft] = useState("");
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
  const [goalMode, setGoalMode] = useState<GoalModeState | null>(null);
  const goalModeRef = useRef<GoalModeState | null>(null);
  const goalLoopActiveRef = useRef(false);
  const goalSequenceRef = useRef(0);
  const goalVerifyAbortRef = useRef<AbortController | null>(null);
  const scheduleTriggerRef = useRef<(job: ScheduleJob, iteration: number) => void>(
    () => undefined
  );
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

  permissionModalOpenRef.current = state.permissionModal !== null;

  const isChatView = activeTab === "chat";
  const showSessionsDock = isChatView && openPanels.sessions;
  const showFilesDock = isChatView && openPanels.files;
  const showTerminalDock = isChatView && openPanels.terminal;
  const leftPanelWidth = Math.max(22, Math.min(34, Math.floor(columns * 0.22)));
  const rightPanelWidth = Math.max(26, Math.min(44, Math.floor(columns * 0.3)));
  const pluginPanelWidth = Math.max(24, Math.min(34, Math.floor(columns * 0.25)));
  const pluginLocation = isChatView ? (activePluginPanel?.location ?? null) : null;
  const occupiedColumns =
    (showSessionsDock ? leftPanelWidth : 0) +
    (showFilesDock ? rightPanelWidth : 0) +
    (pluginLocation === "left" ? pluginPanelWidth : 0) +
    (pluginLocation === "right" ? pluginPanelWidth : 0);
  const centralWidth = Math.max(20, columns - occupiedColumns);
  const wide = centralWidth >= 100;
  const headerChrome = isChatView
    ? pluginPanels.length > 0
      ? 5
      : 4
    : 8;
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
  const activeWorkerSession = useMemo<WorkerSession | null>(() => {
    const target = state.activeTarget;
    if (target.kind !== "worker") return null;
    return (
      state.workerSessions.find((worker) => worker.taskId === target.taskId) ??
      null
    );
  }, [state.activeTarget, state.workerSessions]);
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
    [displayedTranscript, expandLongOutputs, pluginRenderers, transcriptWrapWidth]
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
    transcriptLines.length > visibleTranscriptLines.length + clampedScrollOffset;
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

  useEffect(
    () => () => {
      goalLoopActiveRef.current = false;
      goalVerifyAbortRef.current?.abort();
      goalVerifyAbortRef.current = null;
      scheduleManager.dispose();
    },
    [scheduleManager]
  );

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
        Math.min(
          Math.max(0, composerBounds.width - 1),
          composerLayout.caretCol
        ),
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

  useEffect(
    () => () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    },
    []
  );

  const registerClick = useCallback<RegisterClick>(
    (id, ref, onClick) => {
      clickRegistrations.current.set(id, { ref, onClick });
      return () => {
        clickRegistrations.current.delete(id);
      };
    },
    []
  );

  const updateSelection = useCallback(
    (next: TranscriptSelection | null): void => {
      selectionRef.current = next;
      setSelection(next);
    },
    []
  );

  useEffect(() => {
    const resolveTranscriptPoint = (
      x: number,
      y: number,
      clamp: boolean
    ): TranscriptPoint | null => {
      const bounds = getElementBounds(transcriptLinesRef.current);
      const { visibleLines: visible, visibleStartIndex: startIdx } =
        transcriptRenderRef.current;
      if (!bounds || visible.length === 0) return null;
      if (
        !clamp &&
        (x < bounds.x ||
          x >= bounds.x + bounds.width ||
          y < bounds.y ||
          y >= bounds.y + visible.length)
      ) {
        return null;
      }
      const rowOffset = Math.max(
        0,
        Math.min(visible.length - 1, y - bounds.y)
      );
      const line = visible[rowOffset];
      if (!line) return null;
      const prefix = transcriptLinePrefixWidth(line.kind);
      const displayCol = Math.max(0, x - bounds.x - prefix);
      return {
        lineIndex: startIdx + rowOffset,
        col: charIndexAtDisplayColumn(line.text, displayCol)
      };
    };

    const handleData = (chunk: Buffer | string): void => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const event of parseMouseEvents(text)) {
        if (event.kind === "wheel-up" || event.kind === "wheel-down") {
          if (
            activeTabRef.current === "chat" &&
            !permissionModalOpenRef.current &&
            isPointInside(mainAreaRef.current, event)
          ) {
            const delta = event.kind === "wheel-up" ? 3 : -3;
            setScrollOffset((offset) =>
              Math.max(0, Math.min(maxScrollOffsetRef.current, offset + delta))
            );
          }
          continue;
        }
        if (event.kind === "drag") {
          const current = selectionRef.current;
          if (current?.dragging && activeTabRef.current === "chat") {
            const point = resolveTranscriptPoint(event.x, event.y, true);
            if (point) {
              updateSelection({
                anchor: current.anchor,
                focus: point,
                dragging: true
              });
            }
          }
          continue;
        }
        if (event.kind === "release") {
          const current = selectionRef.current;
          if (current?.dragging) {
            const point =
              resolveTranscriptPoint(event.x, event.y, true) ?? current.focus;
            const finalized: TranscriptSelection = {
              anchor: current.anchor,
              focus: point,
              dragging: false
            };
            const copied = extractSelectedTranscriptText(
              transcriptRenderRef.current.lines,
              finalized
            );
            if (copied.length > 0) {
              updateSelection(finalized);
              copyHandlerRef.current(copied);
              setCopyNotice(`✓ Copied ${copied.length} chars`);
              if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
              copyTimerRef.current = setTimeout(() => {
                if (mountedRef.current) setCopyNotice(null);
              }, 2_500);
            } else {
              updateSelection(null);
            }
          }
          continue;
        }
        let matched = false;
        for (const registration of clickRegistrations.current.values()) {
          const element = registration.ref.current;
          if (!element) continue;
          let metrics: ReturnType<typeof measureElement>;
          try {
            metrics = measureElement(element as never);
          } catch {
            continue;
          }
          if (metrics.width <= 0 || metrics.height <= 0) continue;
          if (
            event.x >= metrics.x &&
            event.x < metrics.x + metrics.width &&
            event.y >= metrics.y &&
            event.y < metrics.y + metrics.height
          ) {
            updateSelection(null);
            registration.onClick();
            matched = true;
            break;
          }
        }
        if (matched) continue;

        if (
          focusAreaRef.current !== "main" &&
          isPointInside(mainAreaRef.current, event)
        ) {
          updateFocusArea("main");
        }
        if (activeTabRef.current === "chat" && !permissionModalOpenRef.current) {
          const startPoint = resolveTranscriptPoint(event.x, event.y, false);
          if (startPoint) {
            updateSelection({
              anchor: startPoint,
              focus: startPoint,
              dragging: true
            });
          } else if (selectionRef.current !== null) {
            updateSelection(null);
          }
        }
      }
    };
    stdin.on("data", handleData);
    return () => {
      stdin.off("data", handleData);
    };
  }, [stdin, updateFocusArea, updateSelection]);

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

  const refreshManagement = useCallback(async (): Promise<void> => {
    if (!managementController) return;
    setRefreshState({ status: "refreshing", message: "" });
    try {
      const next = await managementController.refresh();
      if (!mountedRef.current) return;
      setManagement(next);
      setConfigDirty(false);
      setSaveState(EMPTY_SAVE_STATE);
      setRefreshState(EMPTY_REFRESH_STATE);
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setRefreshState({
        status: "error",
        message: `Refresh failed: ${errorMessage(error)}`
      });
    }
  }, [managementController]);

  useEffect(() => {
    void refreshManagement();
  }, [refreshManagement]);

  const switchTab = useCallback((tab: TuiTab): void => {
    if (tab !== "chat") {
      lastSettingsTabRef.current = tab;
    }
    activeTabRef.current = tab;
    setActiveTab(tab);
    updateFocusArea("main");
    if (tab !== "chat") setScrollOffset(0);
  }, [updateFocusArea]);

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

  const closePanel = useCallback((panel: TuiWorkbenchPanel): void => {
    updateOpenPanels((current) => ({ ...current, [panel]: false }));
    updateFocusArea((focus) => (focus === panel ? "main" : focus));
  }, [updateFocusArea, updateOpenPanels]);

  const focusPanel = useCallback((panel: TuiWorkbenchPanel): void => {
    updateOpenPanels((current) =>
      current[panel] ? current : { ...current, [panel]: true }
    );
    updateFocusArea(panel);
  }, [updateFocusArea, updateOpenPanels]);

  const togglePanel = useCallback(
    (panel: TuiWorkbenchPanel): void => {
      if (openPanelsRef.current[panel]) {
        if (focusAreaRef.current === panel) {
          closePanel(panel);
        } else {
          updateFocusArea(panel);
        }
        return;
      }
      updateOpenPanels((current) => ({ ...current, [panel]: true }));
      updateFocusArea(panel);
    },
    [closePanel, updateFocusArea, updateOpenPanels]
  );

  const blurPanel = useCallback((): void => {
    updateFocusArea("main");
  }, [updateFocusArea]);

  const focusSessions = useCallback((): void => {
    focusPanel("sessions");
  }, [focusPanel]);

  const closeSessions = useCallback((): void => {
    closePanel("sessions");
  }, [closePanel]);

  const focusFiles = useCallback((): void => {
    focusPanel("files");
  }, [focusPanel]);

  const closeFiles = useCallback((): void => {
    closePanel("files");
  }, [closePanel]);

  const focusTerminal = useCallback((): void => {
    focusPanel("terminal");
  }, [focusPanel]);

  const closeTerminal = useCallback((): void => {
    closePanel("terminal");
  }, [closePanel]);

  const focusPlugin = useCallback((): void => {
    updateFocusArea("plugin");
  }, [updateFocusArea]);

  const closePluginPanel = useCallback((): void => {
    setActivePluginPanelId(null);
    updateFocusArea("main");
  }, [updateFocusArea]);

  const togglePluginPanel = useCallback(
    (panelId: string): void => {
      if (
        activePluginPanelId === panelId &&
        focusAreaRef.current === "plugin"
      ) {
        closePluginPanel();
        return;
      }
      setActivePluginPanelId(panelId);
      updateFocusArea("plugin");
    },
    [activePluginPanelId, closePluginPanel, updateFocusArea]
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
        void refreshManagement();
      } catch {
        // Fallback to lazy session creation on first message.
      }
    }
    store.addSystemMessage("Started a new session.");
    switchTab("chat");
  }, [displayCwd, managementController, refreshManagement, store, switchTab]);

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

  const quit = useCallback((): void => {
    if (quittingRef.current) return;
    quittingRef.current = true;
    manualCancelRef.current = true;
    goalLoopActiveRef.current = false;
    goalVerifyAbortRef.current?.abort();
    goalVerifyAbortRef.current = null;
    scheduleManager.dispose();
    store.cancelActiveRun("Exiting ATeam");
    onExit?.();
    exit();
  }, [exit, onExit, scheduleManager, store]);

  const selectWorkerSession = useCallback(
    (taskId: string): void => {
      const exists = store
        .getSnapshot()
        .workerSessions.some((worker) => worker.taskId === taskId);
      if (!exists) {
        store.addSystemMessage(`Worker "${taskId}" not found in the active task group.`);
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

  const startPlannerTurn = useCallback(
    (
      displayGoal: string,
      promptToSend?: string,
      onFinished?: (outcome: TuiRunResult) => void
    ): void => {
      const activeSessionId = store.getSnapshot().sessionId ?? undefined;
      const controller = store.beginUserTurn(displayGoal);
      const effectiveGoal = promptToSend ?? displayGoal;
      void applyPluginGoalHooks(effectiveGoal, displayCwd, pluginRegistry)
        .then((preparedGoal) =>
          activeSessionId !== undefined
            ? runGoal(preparedGoal, controller.signal, activeSessionId)
            : runGoal(preparedGoal, controller.signal)
        )
        .then(async (result) => {
          if (pluginRegistry) {
            try {
              await pluginRegistry.runHooks("tui/run.finished", result);
            } catch (error: unknown) {
              console.error("[ATeam plugin hook:tui/run.finished]", error);
            }
          }
          store.completeRun(result.summary, result.status);
          onFinished?.(result);
        })
        .catch((error: unknown) => {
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

  const launchGoalRoundRef = useRef<
    (baseGoal: GoalModeState, round: number, previousRound?: GoalRoundRecord) => void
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
    [displayCwd, pluginRegistry, runVerifyCommand, store, updateGoalMode]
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
      const displayLabel = `[Goal ${round}/${runningGoal.maxRounds}] ${runningGoal.objective}`;
      startPlannerTurn(displayLabel, prompt, (outcome) => {
        void onGoalRoundFinished(runningGoal.id, round, roundStartedAt, outcome);
      });
    },
    [onGoalRoundFinished, pluginRegistry, startPlannerTurn, store, updateGoalMode]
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
    [store, updateGoalMode]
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
            return 'No previous /goal to resume. Start one with: /goal <objective>';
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
          if (current && (current.status === "running" || current.status === "pausing")) {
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
            ...(parsed.verifyCommand ? { verifyCommand: parsed.verifyCommand } : {}),
            startedAt: now,
            updatedAt: now,
            rounds: []
          };
          launchGoalRound(created, 1);
          return `🎯 Started autonomous goal mode (max ${created.maxRounds} rounds${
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
            ...(created.exactTiming && created.kind !== "timer" ? ["exact"] : []),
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
        .runHooks<{ job: ScheduleJob; iteration: number; prompt: string; cwd: string }>(
          "tui/schedule.triggered",
          {
            job,
            iteration,
            prompt: job.prompt,
            cwd: displayCwd
          }
        )
        .then((payload) => {
          const nextPrompt =
            typeof payload?.prompt === "string" && payload.prompt.trim().length > 0
              ? payload.prompt.trim()
              : job.prompt;
          dispatch(nextPrompt);
        })
        .catch(() => {
          dispatch(job.prompt);
        });
    },
    [displayCwd, pluginRegistry, startPlannerTurn, store]
  );
  scheduleTriggerRef.current = handleScheduleTrigger;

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
    [displayCwd, pluginRegistry, startPlannerTurn, store]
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
          activeTools.length > 0 ? `, activeToolCalls=[${activeTools.join(", ")}]` : ""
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
            ? [`Recent output: ${oneLine(latestWorker.recentOutput).slice(0, 240)}`]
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
              typeof payload?.message === "string" && payload.message.trim().length > 0
                ? payload.message.trim()
                : message
            )
            .catch(() => message)
        : Promise.resolve(message);

      void runHook
        .then((effectiveMessage) =>
          onWorkerMessage({
            taskId: worker.taskId,
            role: worker.role,
            title: worker.title,
            message: effectiveMessage,
            history,
            signal: controller.signal,
            onText: (chunk) => {
              store.appendWorkerStreamChunk(worker.taskId, chunk);
            }
          })
        )
        .then((reply) => {
          store.completeWorkerMessage(worker.taskId, reply, "completed");
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) {
            store.completeWorkerMessage(worker.taskId, "Worker request cancelled.", "failed");
            return;
          }
          store.completeWorkerMessage(
            worker.taskId,
            `Worker reply failed: ${errorMessage(error)}`,
            "failed"
          );
        });
    },
    [onWorkerMessage, store]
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
              typeof payload?.text === "string" && payload.text.trim().length > 0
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
      startPlannerTurn,
      store,
      updateComposer
    ]
  );

  const runBtwObserver = useCallback(
    (rawQuestion: string): void => {
      const question = rawQuestion.trim() || "What is the current session status and progress?";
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
        const fallbackAnswer = buildLocalBtwFallback(question, current, actor, elapsed);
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
                typeof payload?.question === "string" && payload.question.trim().length > 0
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
    [onBtwObserve, store]
  );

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
      void refreshManagement();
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
  }, [refreshManagement, startPlannerTurn, state.busy, store]);

  const setWebPanel = useCallback(
    (panel: TuiWorkbenchPanel, open: boolean): void => {
      if (open) {
        updateOpenPanels((current) => ({ ...current, [panel]: true }));
        updateFocusArea(panel);
      } else {
        closePanel(panel);
      }
    },
    [closePanel, updateFocusArea, updateOpenPanels]
  );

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
      closePanel,
      fileController,
      handleGoalCommand,
      handleScheduleCommand,
      managementController,
      pluginPanels,
      pluginRegistry,
      returnToPlanner,
      runBtwObserver,
      scheduleManager,
      selectWorkerSession,
      sendDirectWorkerMessage,
      setWebPanel,
      store,
      switchTab,
      terminalController,
      triggerSteer,
      updateFocusArea,
      updateOpenPanels
    ]
  );

  useEffect(() => {
    if (!pluginRegistry) return;
    void pluginRegistry.runHooks("tui/ready", webBridge).catch((error: unknown) => {
      console.error("[ATeam plugin hook:tui/ready]", error);
    });
    return () => {
      void pluginRegistry
        .runHooks("tui/stopping", webBridge)
        .catch((error: unknown) => {
          console.error("[ATeam plugin hook:tui/stopping]", error);
        });
    };
  }, [pluginRegistry, webBridge]);

  const changeConfigValue = useCallback(
    (delta: number): void => {
      const field = CONFIG_FIELDS[selectedConfigField]?.key;
      if (!field) return;
      setManagement((current) => adjustManagement(current, field, delta));
      setConfigDirty(true);
      setSaveState(EMPTY_SAVE_STATE);
    },
    [selectedConfigField]
  );

  const saveConfig = useCallback(async (): Promise<void> => {
    if (!managementController) {
      setSaveState({
        status: "error",
        message: "Save failed: management controller is not connected."
      });
      return;
    }

    setSaveState({ status: "saving", message: "Saving configuration…" });
    const update = managementUpdate(management);
    try {
      const next = await managementController.save(update);
      if (!mountedRef.current) return;
      setManagement(next);
      setConfigDirty(false);
      setSaveState({ status: "saved", message: "Saved." });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setSaveState({
        status: "error",
        message: `Save failed: ${errorMessage(error)}`
      });
    }
  }, [management, managementController]);

  const installSelectedAgent = useCallback(async (): Promise<void> => {
    const agent = management.agents[selectedAgentIndex];
    if (!managementController) {
      setInstallState({
        status: "error",
        message: "Install failed: management controller is not connected."
      });
      return;
    }
    if (!agent) return;
    if (!agent.installable) {
      setInstallState({
        status: "error",
        message: `${agent.id} does not provide an install command.`
      });
      return;
    }
    setInstallState({
      status: "installing",
      message: `Installing ${agent.id}…`
    });
    try {
      const next = await managementController.installAgent(agent.id);
      if (!mountedRef.current) return;
      setManagement(next);
      setInstallState({
        status: "installed",
        message: `${agent.id} installed.`
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setInstallState({
        status: "error",
        message: `Install failed: ${errorMessage(error)}`
      });
    }
  }, [management.agents, managementController, selectedAgentIndex]);

  const updateSelectedAgent = useCallback(async (): Promise<void> => {
    const agent = management.agents[selectedAgentIndex];
    if (!managementController) {
      setInstallState({
        status: "error",
        message: "Update failed: management controller is not connected."
      });
      return;
    }
    if (!agent) return;
    if (!agent.updatable) {
      setInstallState({
        status: "error",
        message: `${agent.id} does not provide an update command.`
      });
      return;
    }
    setInstallState({
      status: "installing",
      message: `Updating ${agent.id}…`
    });
    try {
      const next = await managementController.updateAgent(agent.id);
      if (!mountedRef.current) return;
      setManagement(next);
      setInstallState({
        status: "installed",
        message: `${agent.id} updated.`
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setInstallState({
        status: "error",
        message: `Update failed: ${errorMessage(error)}`
      });
    }
  }, [management.agents, managementController, selectedAgentIndex]);

  const installAllAgents = useCallback(async (): Promise<void> => {
    if (!managementController) {
      setInstallState({
        status: "error",
        message: "Install failed: management controller is not connected."
      });
      return;
    }
    setInstallState({
      status: "installing",
      message: "Installing missing agents…"
    });
    try {
      const next = await managementController.installAll();
      if (!mountedRef.current) return;
      setManagement(next);
      setInstallState({
        status: "installed",
        message: "Agent installation completed."
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setInstallState({
        status: "error",
        message: `Install failed: ${errorMessage(error)}`
      });
    }
  }, [managementController]);

  const managedPlugins = useMemo(
    () => management.plugins ?? [],
    [management.plugins]
  );
  const clampedPluginIndex =
    managedPlugins.length === 0
      ? 0
      : Math.min(selectedPluginIndex, managedPlugins.length - 1);

  useEffect(() => {
    if (
      activePluginPanelId !== null &&
      !pluginPanels.some((panel) => panel.id === activePluginPanelId)
    ) {
      setActivePluginPanelId(null);
      updateFocusArea((current) => (current === "plugin" ? "main" : current));
    }
  }, [activePluginPanelId, pluginPanels, updateFocusArea]);

  const toggleSelectedPlugin = useCallback(async (): Promise<void> => {
    const plugin = managedPlugins[clampedPluginIndex];
    if (!plugin) return;
    if (!managementController?.setPluginEnabled) {
      setPluginActionState({
        status: "error",
        message: "Plugin management is not connected."
      });
      return;
    }
    if (plugin.builtin) {
      setPluginActionState({
        status: "error",
        message: `${plugin.id} is a built-in plugin and cannot be disabled.`
      });
      return;
    }
    const nextEnabled = !plugin.enabled;
    setPluginActionState({
      status: "working",
      message: `${nextEnabled ? "Enabling" : "Disabling"} ${plugin.id}…`
    });
    try {
      const next = await managementController.setPluginEnabled(
        plugin.id,
        nextEnabled
      );
      if (!mountedRef.current) return;
      setManagement(next);
      setPluginActionState({
        status: "done",
        message: `${nextEnabled ? "Enabled" : "Disabled"} ${plugin.id}.`
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setPluginActionState({
        status: "error",
        message: `Plugin update failed: ${errorMessage(error)}`
      });
    }
  }, [clampedPluginIndex, managedPlugins, managementController]);

  const reloadAllPlugins = useCallback(async (): Promise<void> => {
    if (!managementController?.reloadPlugins) {
      setPluginActionState({
        status: "error",
        message: "Plugin reload is not connected."
      });
      return;
    }
    setPluginActionState({
      status: "working",
      message: "Reloading plugins…"
    });
    try {
      const next = await managementController.reloadPlugins();
      if (!mountedRef.current) return;
      setManagement(next);
      setPluginActionState({
        status: "done",
        message: "Plugins reloaded."
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setPluginActionState({
        status: "error",
        message: `Reload failed: ${errorMessage(error)}`
      });
    }
  }, [managementController]);

  const checkSelectedPluginUpdates = useCallback(async (): Promise<void> => {
    if (!managementController?.checkPluginUpdates) {
      setPluginActionState({
        status: "error",
        message: "Plugin update check is not connected."
      });
      return;
    }
    setPluginActionState({
      status: "working",
      message: "Checking plugin updates…"
    });
    try {
      const next = await managementController.checkPluginUpdates();
      if (!mountedRef.current) return;
      setManagement(next);
      const count = (next.plugins ?? []).filter((plugin) => plugin.updatable).length;
      setPluginActionState({
        status: "done",
        message:
          count > 0
            ? `Found ${count} plugin update${count === 1 ? "" : "s"}.`
            : "All plugins are up to date."
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setPluginActionState({
        status: "error",
        message: `Update check failed: ${errorMessage(error)}`
      });
    }
  }, [managementController]);

  const updateSelectedPlugin = useCallback(async (): Promise<void> => {
    const plugin = managedPlugins[clampedPluginIndex];
    if (!plugin) return;
    if (!managementController?.updatePlugin) {
      setPluginActionState({
        status: "error",
        message: "Plugin updates are not connected."
      });
      return;
    }
    if (plugin.builtin) {
      setPluginActionState({
        status: "error",
        message: `${plugin.id} is a built-in plugin.`
      });
      return;
    }
    setPluginActionState({
      status: "working",
      message: `Updating ${plugin.id}…`
    });
    try {
      const next = await managementController.updatePlugin(plugin.id);
      if (!mountedRef.current) return;
      setManagement(next);
      setPluginActionState({
        status: "done",
        message: `Updated ${plugin.id}.`
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setPluginActionState({
        status: "error",
        message: `Update failed: ${errorMessage(error)}`
      });
    }
  }, [clampedPluginIndex, managedPlugins, managementController]);

  const updateAllManagedPlugins = useCallback(async (): Promise<void> => {
    if (!managementController?.updateAllPlugins) {
      setPluginActionState({
        status: "error",
        message: "Plugin updates are not connected."
      });
      return;
    }
    setPluginActionState({
      status: "working",
      message: "Updating plugins…"
    });
    try {
      const next = await managementController.updateAllPlugins();
      if (!mountedRef.current) return;
      setManagement(next);
      setPluginActionState({
        status: "done",
        message: "Plugin updates completed."
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setPluginActionState({
        status: "error",
        message: `Update all failed: ${errorMessage(error)}`
      });
    }
  }, [managementController]);

  const rollbackSelectedPlugin = useCallback(async (): Promise<void> => {
    const plugin = managedPlugins[clampedPluginIndex];
    if (!plugin) return;
    if (!managementController?.rollbackPlugin) {
      setPluginActionState({
        status: "error",
        message: "Plugin rollback is not connected."
      });
      return;
    }
    if (plugin.builtin) {
      setPluginActionState({
        status: "error",
        message: `${plugin.id} is a built-in plugin.`
      });
      return;
    }
    setPluginActionState({
      status: "working",
      message: `Rolling back ${plugin.id}…`
    });
    try {
      const next = await managementController.rollbackPlugin(plugin.id);
      if (!mountedRef.current) return;
      setManagement(next);
      setPluginActionState({
        status: "done",
        message: `Rolled back ${plugin.id}.`
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setPluginActionState({
        status: "error",
        message: `Rollback failed: ${errorMessage(error)}`
      });
    }
  }, [clampedPluginIndex, managedPlugins, managementController]);

  const toggleSelectedPluginPin = useCallback(async (): Promise<void> => {
    const plugin = managedPlugins[clampedPluginIndex];
    if (!plugin) return;
    if (!managementController?.togglePluginPin) {
      setPluginActionState({
        status: "error",
        message: "Plugin pinning is not connected."
      });
      return;
    }
    if (plugin.builtin) {
      setPluginActionState({
        status: "error",
        message: `${plugin.id} is a built-in plugin.`
      });
      return;
    }
    const wasPinned = Boolean(plugin.pinnedVersion);
    setPluginActionState({
      status: "working",
      message: `${wasPinned ? "Unpinning" : "Pinning"} ${plugin.id}…`
    });
    try {
      const next = await managementController.togglePluginPin(plugin.id);
      if (!mountedRef.current) return;
      setManagement(next);
      setPluginActionState({
        status: "done",
        message: `${wasPinned ? "Unpinned" : "Pinned"} ${plugin.id}.`
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setPluginActionState({
        status: "error",
        message: `Pin failed: ${errorMessage(error)}`
      });
    }
  }, [clampedPluginIndex, managedPlugins, managementController]);

  const cyclePluginAutoUpdate = useCallback(async (): Promise<void> => {
    if (!managementController?.setPluginAutoUpdate) {
      setPluginActionState({
        status: "error",
        message: "Auto-update settings are not connected."
      });
      return;
    }
    const current = management.pluginAutoUpdate ?? {
      enabled: false,
      intervalMinutes: 60,
      autoApply: false
    };
    const nextPatch = !current.enabled
      ? { enabled: true, autoApply: false }
      : !current.autoApply
        ? { enabled: true, autoApply: true }
        : { enabled: false, autoApply: false };
    setPluginActionState({
      status: "working",
      message: "Updating auto-update policy…"
    });
    try {
      const next = await managementController.setPluginAutoUpdate(nextPatch);
      if (!mountedRef.current) return;
      setManagement(next);
      const modeLabel = !nextPatch.enabled
        ? "off"
        : nextPatch.autoApply
          ? "auto-apply"
          : "notify-only";
      setPluginActionState({
        status: "done",
        message: `Auto-update: ${modeLabel}.`
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setPluginActionState({
        status: "error",
        message: `Auto-update failed: ${errorMessage(error)}`
      });
    }
  }, [management.pluginAutoUpdate, managementController]);

  const allMemories = useMemo(
    () => management.memories ?? [],
    [management.memories]
  );
  const filteredMemories = useMemo(
    () =>
      memoryScopeFilter === "all"
        ? allMemories
        : allMemories.filter((memory) => memory.scope === memoryScopeFilter),
    [allMemories, memoryScopeFilter]
  );
  const clampedMemoryIndex =
    filteredMemories.length === 0
      ? 0
      : Math.min(selectedMemoryIndex, filteredMemories.length - 1);

  const cycleMemoryFilter = useCallback((): void => {
    setMemoryScopeFilter((current) =>
      cycleValue(MEMORY_SCOPE_FILTERS, current, 1)
    );
    setSelectedMemoryIndex(0);
  }, []);

  const saveNewMemory = useCallback(
    async (rawContent: string): Promise<void> => {
      const content = rawContent.trim();
      setAddingMemory(false);
      setMemoryDraft("");
      if (content.length === 0) return;
      if (!managementController?.addMemory) {
        setMemoryActionState({
          status: "error",
          message: "Memory storage is not connected."
        });
        return;
      }
      const targetScope: TuiMemoryScope =
        memoryScopeFilter === "all" ? "project" : memoryScopeFilter;
      const scopeKey =
        targetScope === "global"
          ? ""
          : targetScope === "session"
            ? (store.getSnapshot().sessionId ?? displayCwd)
            : targetScope === "role"
              ? "coder"
              : displayCwd;
      setMemoryActionState({
        status: "working",
        message: "Saving memory…"
      });
      try {
        const next = await managementController.addMemory({
          scope: targetScope,
          scopeKey,
          kind: "fact",
          content
        });
        if (!mountedRef.current) return;
        setManagement(next);
        setMemoryActionState({
          status: "done",
          message: `Saved ${targetScope} memory.`
        });
      } catch (error: unknown) {
        if (!mountedRef.current) return;
        setMemoryActionState({
          status: "error",
          message: `Save memory failed: ${errorMessage(error)}`
        });
      }
    },
    [displayCwd, managementController, memoryScopeFilter, store]
  );

  const deleteSelectedMemory = useCallback(async (): Promise<void> => {
    const memory = filteredMemories[clampedMemoryIndex];
    if (!memory) return;
    if (!managementController?.deleteMemory) {
      setMemoryActionState({
        status: "error",
        message: "Memory storage is not connected."
      });
      return;
    }
    setMemoryActionState({
      status: "working",
      message: `Deleting ${memory.id}…`
    });
    try {
      const next = await managementController.deleteMemory(memory.id);
      if (!mountedRef.current) return;
      setManagement(next);
      setMemoryActionState({
        status: "done",
        message: `Deleted memory ${memory.id}.`
      });
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      setMemoryActionState({
        status: "error",
        message: `Delete memory failed: ${errorMessage(error)}`
      });
    }
  }, [clampedMemoryIndex, filteredMemories, managementController]);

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
      if (
        (key.ctrl && input.toLowerCase() === "w") ||
        key.escape
      ) {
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

    if (activeTab === "memory" && addingMemory) {
      if (key.return) {
        void saveNewMemory(memoryDraft);
        return;
      }
      if (key.escape) {
        setAddingMemory(false);
        setMemoryDraft("");
        return;
      }
      if (key.ctrl && input.toLowerCase() === "u") {
        setMemoryDraft("");
        return;
      }
      if (key.backspace || key.delete) {
        setMemoryDraft((current) =>
          key.backspace ? current.slice(0, -1) : ""
        );
        return;
      }
      if (input.length > 0 && !key.ctrl && !key.meta) {
        setMemoryDraft((current) => `${current}${input}`);
      }
      return;
    }

    if (activeTab === "config" && editingModelField) {
      if (key.return) {
        setManagement((current) => ({
          ...current,
          [editingModelField]: modelDraft.trim()
        }));
        setConfigDirty(true);
        setSaveState(EMPTY_SAVE_STATE);
        setEditingModelField(null);
        return;
      }
      if (key.escape) {
        setEditingModelField(null);
        setModelDraft("");
        return;
      }
      if (key.ctrl && input.toLowerCase() === "u") {
        setModelDraft("");
        return;
      }
      if (key.backspace || key.delete) {
        setModelDraft((current) =>
          key.backspace ? current.slice(0, -1) : ""
        );
        return;
      }
      if (input.length > 0 && !key.ctrl && !key.meta) {
        setModelDraft((current) => `${current}${input}`);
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
      void refreshManagement();
      return;
    }

    if (activeTab === "agents") {
      if (key.upArrow) {
        setSelectedAgentIndex((current) =>
          wrapIndex(current - 1, Math.max(1, management.agents.length))
        );
        return;
      }
      if (key.downArrow) {
        setSelectedAgentIndex((current) =>
          wrapIndex(current + 1, Math.max(1, management.agents.length))
        );
        return;
      }
      if (input === "i" && !key.ctrl && !key.meta) {
        void installSelectedAgent();
        return;
      }
      if (input === "u" && !key.ctrl && !key.meta) {
        void updateSelectedAgent();
        return;
      }
      if (input === "I" && key.shift) {
        void installAllAgents();
        return;
      }
      return;
    }

    if (activeTab === "plugins") {
      if (key.upArrow) {
        setSelectedPluginIndex((current) =>
          wrapIndex(current - 1, Math.max(1, managedPlugins.length))
        );
        return;
      }
      if (key.downArrow) {
        setSelectedPluginIndex((current) =>
          wrapIndex(current + 1, Math.max(1, managedPlugins.length))
        );
        return;
      }
      if (
        key.return ||
        (input === " " && !key.ctrl && !key.meta) ||
        (input === "e" && !key.ctrl && !key.meta)
      ) {
        void toggleSelectedPlugin();
        return;
      }
      if (input === "r" && !key.ctrl && !key.meta) {
        void reloadAllPlugins();
        return;
      }
      if (input === "c" && !key.ctrl && !key.meta) {
        void checkSelectedPluginUpdates();
        return;
      }
      if (input === "u" && !key.ctrl && !key.meta) {
        void updateSelectedPlugin();
        return;
      }
      if (input === "U" && key.shift) {
        void updateAllManagedPlugins();
        return;
      }
      if (input === "b" && !key.ctrl && !key.meta) {
        void rollbackSelectedPlugin();
        return;
      }
      if (input === "p" && !key.ctrl && !key.meta) {
        void toggleSelectedPluginPin();
        return;
      }
      if (input === "a" && !key.ctrl && !key.meta) {
        void cyclePluginAutoUpdate();
        return;
      }
      return;
    }

    if (activeTab === "memory") {
      if (key.upArrow) {
        setSelectedMemoryIndex((current) =>
          wrapIndex(current - 1, Math.max(1, filteredMemories.length))
        );
        return;
      }
      if (key.downArrow) {
        setSelectedMemoryIndex((current) =>
          wrapIndex(current + 1, Math.max(1, filteredMemories.length))
        );
        return;
      }
      if (input === "n" && !key.ctrl && !key.meta) {
        setAddingMemory(true);
        setMemoryDraft("");
        setMemoryActionState(EMPTY_MEMORY_ACTION_STATE);
        return;
      }
      if (input === "d" && !key.ctrl && !key.meta) {
        void deleteSelectedMemory();
        return;
      }
      if (input === "f" && !key.ctrl && !key.meta) {
        cycleMemoryFilter();
        return;
      }
      return;
    }

    if (activeTab === "config") {
      if (key.ctrl && input.toLowerCase() === "s") {
        void saveConfig();
        return;
      }
      if (key.return) {
        const field = CONFIG_FIELDS[selectedConfigField]?.key;
        if (field === "plannerModel" || field === "workerModel") {
          setEditingModelField(field);
          setModelDraft(management[field]);
          return;
        }
      }
      if (key.upArrow) {
        setSelectedConfigField((current) =>
          wrapIndex(current - 1, CONFIG_FIELDS.length)
        );
        return;
      }
      if (key.downArrow) {
        setSelectedConfigField((current) =>
          wrapIndex(current + 1, CONFIG_FIELDS.length)
        );
        return;
      }
      if (key.leftArrow) {
        changeConfigValue(-1);
        return;
      }
      if (key.rightArrow) {
        changeConfigValue(1);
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
      updateComposer((current) => deleteComposerGrapheme(current, key.backspace));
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

  const sessionRuns = useMemo<TuiRunSummary[]>(() => {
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
      if (state.sessionId && !mapped.some((item) => item.id === state.sessionId)) {
        const currentGoal =
          state.sessionTitle ??
          [...state.transcript].reverse().find((entry) => entry.kind === "user")
            ?.text ??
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
      [...state.transcript].reverse().find((entry) => entry.kind === "user")
        ?.text ??
      management.runs.find((run) => run.id === currentGroupId)?.goal;
    const currentCreatedAt =
      [...state.transcript].reverse().find((entry) => entry.kind === "user")
        ?.createdAt ?? new Date(0).toISOString();
    const current: TuiRunSummary = {
      id: currentGroupId,
      status: state.runStatus,
      goal: currentGoal ?? "(current task group)",
      createdAt: currentCreatedAt
    };
    const existing = management.runs.filter((run) => run.id !== currentGroupId);
    return [current, ...existing];
  }, [
    management.runs,
    management.sessions,
    state.runId,
    state.runStatus,
    state.sessionId,
    state.sessionTitle,
    state.transcript,
    state.workerSessions.length
  ]);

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
          ...(durationMs !== null ? { durationLabel: formatElapsed(durationMs) } : {})
        };
      }),
    [nowMs, state.workerSessions]
  );

  const activeTaskGroupId =
    state.sessionId ?? state.runId ?? sessionRuns[0]?.id ?? null;

  if (viewportTooSmall) {
    return (
      <TooSmallScreen
        columns={columns}
        rows={rows}
        onQuit={quit}
      />
    );
  }

  const contextUsage = useMemo(() => {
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
  }, [
    management.sessions,
    state.compactedMessages,
    state.contextSummary,
    state.sessionId,
    state.transcript
  ]);

  const statusColor = runStatusColor(state.runStatus);
  const activeActor = describeActiveActor(state);
  const spinnerIcon = SPINNER_FRAMES[spinnerFrame % SPINNER_FRAMES.length] ?? "⠋";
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
              focused={focusArea === "sessions" && state.permissionModal === null}
              height={workbenchHeight}
              width={leftPanelWidth}
              onOpenRun={(run) => void openSession(run)}
              onSelectWorker={selectWorkerSession}
              onFocus={focusSessions}
              onClose={closeSessions}
              onBlur={blurPanel}
              onRefresh={() => void refreshManagement()}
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
              selectedIndex={selectedConfigField}
              saveState={saveState}
              dirty={configDirty}
              hasController={managementController !== undefined}
              registerClick={registerClick}
              onSave={() => void saveConfig()}
              editingModelField={editingModelField}
              modelDraft={modelDraft}
            />
          ) : null}
          {activeTab === "agents" ? (
            <AgentsPage
              agents={management.agents}
              selectedIndex={selectedAgentIndex}
              installState={installState}
              registerClick={registerClick}
              onInstallSelected={() => void installSelectedAgent()}
              onUpdateSelected={() => void updateSelectedAgent()}
              onInstallAll={() => void installAllAgents()}
            />
          ) : null}
          {activeTab === "runs" ? <RunsPage runs={management.runs} /> : null}
          {activeTab === "plugins" ? (
            <PluginsPage
              plugins={managedPlugins}
              pluginRoot={management.pluginRoot ?? "~/.ateam/plugins"}
              {...(management.pluginAutoUpdate
                ? { autoUpdate: management.pluginAutoUpdate }
                : {})}
              selectedIndex={clampedPluginIndex}
              actionState={pluginActionState}
              registerClick={registerClick}
              onToggleSelected={() => void toggleSelectedPlugin()}
              onReload={() => void reloadAllPlugins()}
              onCheckUpdates={() => void checkSelectedPluginUpdates()}
              onUpdateSelected={() => void updateSelectedPlugin()}
              onRollbackSelected={() => void rollbackSelectedPlugin()}
              onTogglePin={() => void toggleSelectedPluginPin()}
              onCycleAutoUpdate={() => void cyclePluginAutoUpdate()}
            />
          ) : null}
          {activeTab === "memory" ? (
            <MemoryPage
              memories={filteredMemories}
              totalCount={allMemories.length}
              scopeFilter={memoryScopeFilter}
              selectedIndex={clampedMemoryIndex}
              adding={addingMemory}
              draft={memoryDraft}
              actionState={memoryActionState}
              registerClick={registerClick}
              onAdd={() => {
                setAddingMemory(true);
                setMemoryDraft("");
                setMemoryActionState(EMPTY_MEMORY_ACTION_STATE);
              }}
              onDeleteSelected={() => void deleteSelectedMemory()}
              onCycleFilter={cycleMemoryFilter}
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
              focused={focusArea === "terminal" && state.permissionModal === null}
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
        refreshState={refreshState}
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
    process.stdout.write("\u001B[?1049h\u001B[?1000h\u001B[?1002h\u001B[?1006h\u001B[H\u001B[2J\u001B[3J");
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
        process.stdout.write("\u001B[?1002l\u001B[?1000l\u001B[?1006l\u001B[?25h\u001B[?1049l");
      }
    }
  }
}

export function isTuiViewportTooSmall(
  columns: number,
  rows: number
): boolean {
  if (columns <= 0 || rows <= 0) return false;
  return columns < MIN_TUI_COLUMNS || rows < MIN_TUI_ROWS;
}

export function TooSmallScreen({
  columns,
  rows,
  onQuit
}: {
  columns: number;
  rows: number;
  onQuit?: () => void;
}): React.JSX.Element {
  return (
    <Box
      width="100%"
      height={rows > 0 ? rows : undefined}
      flexDirection="column"
      alignItems="center"
      justifyContent="center"
      paddingX={1}
      overflow="hidden"
    >
      <Text bold color="yellow">
        ATeam-TUI: window too small
      </Text>
      <Text color="white">
        Current {columns}x{rows} · minimum {MIN_TUI_COLUMNS}x{MIN_TUI_ROWS}
      </Text>
      <Text dimColor>Resize the terminal to continue.</Text>
      <Text dimColor>
        {onQuit ? "Press q, Esc, or Ctrl+C to exit." : "Resize to continue."}
      </Text>
    </Box>
  );
}

const DOCK_BUTTONS: ReadonlyArray<{
  id: TuiWorkbenchPanel;
  label: string;
  short: string;
}> = [
  { id: "sessions", label: "Sessions", short: "Sess" },
  { id: "files", label: "Files", short: "Files" },
  { id: "terminal", label: "Terminal", short: "Term" }
];

function ChatHeader({
  state,
  snapshot,
  cwd,
  columns,
  statusColor,
  busyLabel,
  spinnerIcon,
  palette,
  openPanels,
  focusArea,
  pluginPanels,
  activePluginPanelId,
  registerClick,
  onOpenSettings,
  onTogglePanel,
  onTogglePluginPanel
}: {
  state: TuiState;
  snapshot: TuiManagementSnapshot;
  cwd: string;
  columns: number;
  statusColor: string;
  busyLabel: string;
  spinnerIcon: string | null;
  palette: TuiThemePalette;
  openPanels: TuiWorkbenchPanelState;
  focusArea: TuiWorkbenchFocus;
  pluginPanels: readonly PanelContribution[];
  activePluginPanelId: string | null;
  registerClick: RegisterClick;
  onOpenSettings: () => void;
  onTogglePanel: (panel: TuiWorkbenchPanel) => void;
  onTogglePluginPanel: (panelId: string) => void;
}): React.JSX.Element {
  const wide = columns >= 100;
  const dividerWidth = Math.max(20, (columns > 0 ? columns : 80) - 2);
  return (
    <Box flexDirection="column">
      <Box justifyContent="space-between">
        <Box flexShrink={1}>
          <Text bold color={palette.accent}>
            ◆ ATeam
          </Text>
          <Text dimColor wrap="truncate-middle">
            {" · "}
            {cwd}
            {wide
              ? ` · ${snapshot.plannerHarness}→${snapshot.workerHarness}`
              : ""}
          </Text>
          <Text color={statusColor}>
            {" "}
            {spinnerIcon ?? statusIcon(state.runStatus)} {busyLabel}
          </Text>
        </Box>
        <Box flexShrink={0}>
          {DOCK_BUTTONS.map((panel) => {
            const open = openPanels[panel.id];
            const focused = focusArea === panel.id;
            const label = wide ? panel.label : panel.short;
            return (
              <Clickable
                key={panel.id}
                id={`dock-toggle-${panel.id}`}
                registerClick={registerClick}
                onClick={() => onTogglePanel(panel.id)}
              >
                <Text
                  {...(focused
                    ? { color: palette.selectionFg, backgroundColor: palette.selectionBg }
                    : open
                      ? { color: palette.muted }
                      : { dimColor: true })}
                  bold={focused || open}
                >
                  {` ${open ? "▣" : "□"} ${label} `}
                </Text>
              </Clickable>
            );
          })}
          <Text> </Text>
          <Clickable
            id="header-open-settings"
            registerClick={registerClick}
            onClick={onOpenSettings}
          >
            <Text
              color={palette.primaryButtonFg}
              backgroundColor={palette.primaryButtonBg}
              bold
            >
              {" ⚙ Settings "}
            </Text>
          </Clickable>
        </Box>
      </Box>

      {pluginPanels.length > 0 ? (
        <Box>
          <Text dimColor>Plugins </Text>
          {pluginPanels.map((panel) => {
            const active = activePluginPanelId === panel.id;
            const focused = active && focusArea === "plugin";
            return (
              <Clickable
                key={panel.id}
                id={`plugin-panel-${panel.id}`}
                registerClick={registerClick}
                onClick={() => onTogglePluginPanel(panel.id)}
              >
                <Text
                  {...(focused
                    ? { color: "black", backgroundColor: "blue" }
                    : active
                      ? { color: "gray" }
                      : { dimColor: true })}
                  bold={active}
                >
                  {` ${active ? "▣" : "□"} ${panel.title} `}
                </Text>
              </Clickable>
            );
          })}
        </Box>
      ) : null}

      <Text dimColor>{"─".repeat(dividerWidth)}</Text>
    </Box>
  );
}

function SettingsHeader({
  state,
  snapshot,
  cwd,
  columns,
  activeTab,
  statusColor,
  busyLabel,
  palette,
  registerClick,
  onSwitchTab,
  onBackToChat
}: {
  state: TuiState;
  snapshot: TuiManagementSnapshot;
  cwd: string;
  columns: number;
  activeTab: TuiTab;
  statusColor: string;
  busyLabel: string;
  palette: TuiThemePalette;
  registerClick: RegisterClick;
  onSwitchTab: (tab: TuiTab) => void;
  onBackToChat: () => void;
}): React.JSX.Element {
  const wide = columns >= 92;
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={statusColor}
      paddingX={1}
    >
      <Box justifyContent="space-between">
        <Box>
          <Text bold color={palette.accent}>
            ATeam-TUI
          </Text>
          <Text dimColor>
            {wide ? " · Settings" : ` · Settings (${activeTab})`}
          </Text>
        </Box>
        <Box>
          <Text color={statusColor} bold>
            {statusIcon(state.runStatus)} {state.runStatus} · {busyLabel}
          </Text>
          <Text> </Text>
          <Clickable
            id="header-back-chat"
            registerClick={registerClick}
            onClick={onBackToChat}
          >
            <Text
              color={palette.primaryButtonFg}
              backgroundColor={palette.primaryButtonBg}
              bold
            >
              {" ← Chat "}
            </Text>
          </Clickable>
        </Box>
      </Box>

      <Box marginTop={1}>
        {SETTINGS_TABS.map((tab) => {
          const selected = tab.id === activeTab;
          const label = wide ? tab.label : tab.short;
          return (
            <Clickable
              key={tab.id}
              id={`tab-${tab.id}`}
              registerClick={registerClick}
              onClick={() => onSwitchTab(tab.id)}
            >
              <Text
                {...(selected
                  ? { color: palette.selectionFg, backgroundColor: palette.selectionBg }
                  : { color: palette.muted })}
                bold={selected}
              >
                {` ${label} `}
              </Text>
            </Clickable>
          );
        })}
      </Box>

      <Box justifyContent="space-between">
        <Box flexShrink={1} marginRight={1}>
          <Text dimColor wrap="truncate-middle">
            cwd: {cwd} · planner:{" "}
            <Text color={palette.text}>{snapshot.plannerHarness}</Text> · worker:{" "}
            <Text color={palette.text}>{snapshot.workerHarness}</Text>
          </Text>
        </Box>
        <Box flexShrink={0}>
          <Text dimColor>[ / ] switch · Esc Chat · Ctrl+R refresh</Text>
        </Box>
      </Box>
    </Box>
  );
}

function DashboardPage({
  snapshot,
  themeState,
  wide
}: {
  snapshot: TuiManagementSnapshot;
  themeState: TuiThemeState;
  wide: boolean;
}): React.JSX.Element {
  const palette = themeState.palette;
  const installed = snapshot.agents.filter((agent) => agent.installed).length;
  const unavailable = snapshot.agents.length - installed;
  const recentRuns = snapshot.runs.slice(0, 5);

  return (
    <Box flexDirection="column" marginTop={1}>
      <Box flexDirection={wide ? "row" : "column"}>
        <Panel title="Configuration" width={wide ? "50%" : "100%"} palette={palette}>
          <Text wrap="truncate-middle">
            <Text dimColor>file </Text>
            <Text color={palette.text}>{snapshot.configPath}</Text>
          </Text>
          <Text>
            <Text dimColor>planner </Text>
            <Text color={palette.accent}>{snapshot.plannerHarness}</Text>
            <Text dimColor> · worker </Text>
            <Text color={palette.accentSecondary}>{snapshot.workerHarness}</Text>
          </Text>
          <Text>
            <Text dimColor>permissions </Text>
            {snapshot.permissionPolicy}
            <Text dimColor> · concurrency </Text>
            {snapshot.maxConcurrency}
            <Text dimColor> · theme </Text>
            {formatThemeLabel(themeState.mode, themeState.resolved)}
          </Text>
        </Panel>

        <Panel
          title="Team health"
          width={wide ? "50%" : "100%"}
          marginLeft={wide ? 1 : 0}
          marginTop={wide ? 0 : 1}
          palette={palette}
        >
          <Text>
            <Text color={unavailable === 0 ? palette.success : palette.warning}>
              {unavailable === 0 ? "✓" : "!"}
            </Text>{" "}
            {installed}/{snapshot.agents.length} harnesses ready
          </Text>
          <Text dimColor>
            {snapshot.agents.length === 0
              ? "No harness information available."
              : unavailable === 0
                ? "All configured agents are available."
                : `${unavailable} harness${unavailable === 1 ? "" : "es"} need attention.`}
          </Text>
          <Text dimColor>Press ] to inspect Agents.</Text>
        </Panel>
      </Box>

      <Panel title="Recent runs" marginTop={1} palette={palette}>
        {recentRuns.length === 0 ? (
          <Text dimColor>No runs recorded yet.</Text>
        ) : (
          recentRuns.map((run) => <RunRow key={run.id} run={run} compact />)
        )}
      </Panel>
    </Box>
  );
}

function ChatPage({
  state,
  snapshot,
  cwd,
  composer,
  composerLayout,
  showSoftwareCursor,
  visibleLines,
  visibleStartIndex,
  totalLines,
  viewportLines,
  scrollOffset,
  hiddenOlder,
  hiddenNewer,
  hasExecution,
  activeActor,
  activeWorkerSession,
  activeWorkerDurationLabel,
  spinnerIcon,
  elapsedLabel,
  selection,
  transcriptLinesRef,
  composerInputRef,
  palette,
  wide,
  registerClick,
  onReturnToPlanner,
  onDismissBtw,
  onClearQueue,
  goalMode,
  scheduleSnapshot,
  nowMs,
  onGoalPauseToggle,
  onGoalStop,
  onScheduleList,
  onScheduleClear
}: {
  state: TuiState;
  snapshot: TuiManagementSnapshot;
  cwd: string;
  composer: ComposerState;
  composerLayout: ComposerLayout;
  showSoftwareCursor: boolean;
  visibleLines: readonly TranscriptLine[];
  visibleStartIndex: number;
  totalLines: number;
  viewportLines: number;
  scrollOffset: number;
  hiddenOlder: boolean;
  hiddenNewer: boolean;
  hasExecution: boolean;
  activeActor: ActiveActorInfo | null;
  activeWorkerSession: WorkerSession | null;
  activeWorkerDurationLabel: string | null;
  spinnerIcon: string;
  elapsedLabel: string;
  selection: TranscriptSelection | null;
  transcriptLinesRef: React.RefObject<unknown>;
  composerInputRef: React.RefObject<unknown>;
  palette: TuiThemePalette;
  wide: boolean;
  registerClick: RegisterClick;
  onReturnToPlanner: () => void;
  onDismissBtw: () => void;
  onClearQueue: () => void;
  goalMode: GoalModeState | null;
  scheduleSnapshot: ScheduleSnapshot | null;
  nowMs: number;
  onGoalPauseToggle: () => void;
  onGoalStop: () => void;
  onScheduleList: () => void;
  onScheduleClear: () => void;
}): React.JSX.Element {
  const showScrollbar = totalLines > 0;
  const normalizedSelection = selection
    ? normalizeTranscriptSelection(selection)
    : null;
  const composerPlaceholder = activeWorkerSession
    ? `Message ${activeWorkerSession.role} (${activeWorkerSession.taskId})…`
    : state.busy
      ? "Enter steer (after tool call) · Tab queue (after turn) · /btw observe…"
      : "Describe a goal…";
  return (
    <Box
      flexDirection="column"
      flexGrow={1}
      justifyContent="space-between"
      overflow="hidden"
    >
      {activeWorkerSession ? (
        <Box
          paddingX={1}
          justifyContent="space-between"
          borderStyle="single"
          borderTop={false}
          borderLeft={false}
          borderRight={false}
          borderColor={palette.border}
          flexShrink={0}
        >
          <Box flexShrink={1} marginRight={1}>
            <Text wrap="truncate-end">
              <Text bold color={palette.workerRole}>
                {activeWorkerSession.kind === "observer"
                  ? "◎"
                  : activeWorkerSession.kind === "reviewer"
                    ? "◈"
                    : "▸"}{" "}
                Worker Chat
              </Text>
              <Text dimColor> · </Text>
              <Text bold color={palette.accent}>
                {activeWorkerSession.role}
              </Text>
              <Text dimColor> ({activeWorkerSession.taskId}) · </Text>
              <Text>{activeWorkerSession.title}</Text>
              <Text dimColor> [{activeWorkerSession.status}]</Text>
              {activeWorkerDurationLabel ? (
                <Text color={palette.accent}>
                  {" "}
                  · ⏱ {activeWorkerDurationLabel}
                </Text>
              ) : null}
            </Text>
          </Box>
          <Box flexShrink={0}>
            <Clickable
              id="worker-chat-back-planner"
              registerClick={registerClick}
              onClick={onReturnToPlanner}
            >
              <Text
                color={palette.primaryButtonFg}
                backgroundColor={palette.primaryButtonBg}
                bold
              >
                {" ← Planner "}
              </Text>
            </Clickable>
          </Box>
        </Box>
      ) : null}

      <Box
        flexDirection="row"
        flexGrow={1}
        paddingLeft={1}
        paddingTop={1}
        overflow="hidden"
      >
        <Box flexDirection="column" flexGrow={1} overflow="hidden">
          {hiddenOlder || hiddenNewer ? (
            <Box justifyContent="flex-end">
              <Text dimColor>
                {hiddenOlder ? "↑ wheel / PgUp older" : "top"}
                {hiddenNewer ? " · ↓ wheel / PgDn newer" : ""}
              </Text>
            </Box>
          ) : null}
          {visibleLines.length === 0 ? (
            activeWorkerSession ? (
              <Box flexDirection="column" marginTop={1}>
                <Text bold color={palette.workerRole}>
                  {activeWorkerSession.kind === "observer" ? "◎" : "▸"}{" "}
                  {activeWorkerSession.role} · {activeWorkerSession.taskId}
                </Text>
                <Text dimColor>{activeWorkerSession.title}</Text>
                <Box marginTop={1}>
                  <Text dimColor>
                    Send a message directly to this worker, or click ← Planner (/planner) to return.
                  </Text>
                </Box>
              </Box>
            ) : (
              <Box flexDirection="column" marginTop={1}>
                <Text bold color={palette.accent}>
                  ◆ ATeam
                  <Text dimColor bold={false}>
                    {" "}
                    · planner {snapshot.plannerHarness} · worker {snapshot.workerHarness}
                  </Text>
                </Text>
                <Text dimColor wrap="truncate-middle">
                  Workspace: {cwd}
                </Text>
                <Box marginTop={1} flexDirection="column">
                  <Text>
                    Ask the planner to plan, build, or debug.
                  </Text>
                  <Text dimColor wrap="truncate-end">
                    Type /help · /goal · /schedule · /btw · Ctrl+B/O/T docks.
                  </Text>
                </Box>
              </Box>
            )
          ) : (
            <Box ref={transcriptLinesRef as React.Ref<never>} flexDirection="column">
              {visibleLines.map((line, offset) => {
                const lineIndex = visibleStartIndex + offset;
                const selectionRange = normalizedSelection
                  ? selectionRangeForLine(lineIndex, line.text.length, normalizedSelection)
                  : null;
                return (
                  <TranscriptLineRow
                    key={line.key}
                    line={line}
                    selectionRange={selectionRange}
                    palette={palette}
                  />
                );
              })}
            </Box>
          )}
          {activeWorkerSession?.busy ||
          (activeWorkerSession && activeWorkerSession.startedAt !== null) ? (
            <Box marginTop={visibleLines.length > 0 ? 1 : 0}>
              <Text color={palette.workerRole} bold>
                {spinnerIcon} {activeWorkerSession.role} ({activeWorkerSession.taskId})
              </Text>
              <Text dimColor>
                {" "}
                {activeWorkerSession.busy ? "replying…" : "working…"}
                {activeWorkerDurationLabel ? ` · ${activeWorkerDurationLabel}` : ""}
              </Text>
            </Box>
          ) : !activeWorkerSession && activeActor ? (
            <Box marginTop={visibleLines.length > 0 ? 1 : 0}>
              <Text
                color={
                  activeActor.actor === "worker"
                    ? palette.workerRole
                    : activeActor.actor === "reviewer"
                      ? palette.accentSecondary
                      : palette.accent
                }
                bold
              >
                {spinnerIcon} {activeActor.roleLabel}
              </Text>
              <Text dimColor wrap="truncate-end">
                {" "}
                {activeActor.detail} · {elapsedLabel}
              </Text>
            </Box>
          ) : null}
        </Box>
        {showScrollbar ? (
          <TranscriptScrollbar
            totalLines={totalLines}
            viewportLines={viewportLines}
            scrollOffset={scrollOffset}
            palette={palette}
          />
        ) : null}
      </Box>

      <Box flexDirection="column" flexShrink={0}>
        {hasExecution ? (
          <Box flexDirection={wide ? "row" : "column"} marginTop={1}>
            <Panel title="Task graph" width={wide ? "50%" : "100%"} palette={palette}>
              {state.tasks.length === 0 ? (
                <Text dimColor>No plan yet.</Text>
              ) : (
                state.tasks.map((task) => <TaskRow key={task.id} task={task} />)
              )}
            </Panel>
            <Panel
              title="Workers"
              width={wide ? "50%" : "100%"}
              marginLeft={wide ? 1 : 0}
              marginTop={wide ? 0 : 1}
              palette={palette}
            >
              {state.workers.length === 0 ? (
                <Text dimColor>Workers appear here after planning.</Text>
              ) : (
                state.workers.map((worker) => (
                  <WorkerRow key={worker.taskId} worker={worker} />
                ))
              )}
            </Panel>
          </Box>
        ) : null}

        {state.btwObserver ? (
          <Box
            marginTop={1}
            flexDirection="column"
            borderStyle="round"
            borderColor={
              state.btwObserver.status === "failed"
                ? palette.danger
                : palette.accentSecondary
            }
            paddingX={1}
          >
            <Box justifyContent="space-between">
              <Text wrap="truncate-end">
                <Text bold color={palette.accentSecondary}>
                  {state.btwObserver.status === "running" ? spinnerIcon : "◎"} BTW Observer
                </Text>
                <Text dimColor> ({state.btwObserver.id}) · </Text>
                <Text>{state.btwObserver.question}</Text>
              </Text>
              <Clickable
                id="btw-observer-dismiss"
                registerClick={registerClick}
                onClick={onDismissBtw}
              >
                <Text dimColor> [×] </Text>
              </Clickable>
            </Box>
            <Text wrap="wrap" dimColor={state.btwObserver.answer.length === 0}>
              {state.btwObserver.answer.length > 0
                ? state.btwObserver.answer.split("\n").slice(0, 4).join("\n")
                : "Observing live session state…"}
            </Text>
          </Box>
        ) : null}

        {goalMode ? (
          <Box
            marginTop={1}
            paddingX={1}
            justifyContent="space-between"
            borderStyle="single"
            borderTop={false}
            borderBottom={false}
            borderRight={false}
            borderColor={
              goalMode.status === "blocked" || goalMode.status === "max_rounds"
                ? palette.warning
                : palette.accent
            }
          >
            <Text wrap="truncate-end">
              <Text bold color={palette.accent}>
                {goalMode.status === "running" ? spinnerIcon : "🎯"} Goal [{goalMode.status} · {goalMode.currentRound}/{goalMode.maxRounds}]
              </Text>
              <Text dimColor> · </Text>
              <Text>{oneLine(goalMode.objective).slice(0, 52)}</Text>
              {goalMode.verifyCommand ? (
                <Text dimColor> · verify: {oneLine(goalMode.verifyCommand).slice(0, 24)}</Text>
              ) : null}
            </Text>
            <Box flexShrink={0}>
              {goalMode.status === "running" ||
              goalMode.status === "paused" ||
              goalMode.status === "blocked" ||
              goalMode.status === "max_rounds" ? (
                <Clickable
                  id="goal-pause-resume-btn"
                  registerClick={registerClick}
                  onClick={onGoalPauseToggle}
                >
                  <Text dimColor>
                    {goalMode.status === "running" ? " [Pause] " : " [Resume] "}
                  </Text>
                </Clickable>
              ) : null}
              <Clickable
                id="goal-stop-btn"
                registerClick={registerClick}
                onClick={onGoalStop}
              >
                <Text dimColor> [Stop] </Text>
              </Clickable>
            </Box>
          </Box>
        ) : null}

        {scheduleSnapshot && scheduleSnapshot.activeCount > 0 ? (
          <Box
            marginTop={1}
            paddingX={1}
            justifyContent="space-between"
            borderStyle="single"
            borderTop={false}
            borderBottom={false}
            borderRight={false}
            borderColor={palette.accentSecondary}
          >
            <Text wrap="truncate-end">
              <Text bold color={palette.accentSecondary}>
                ⏰ Schedules ({scheduleSnapshot.activeCount})
              </Text>
              {scheduleSnapshot.nextJob ? (
                <>
                  <Text dimColor>
                    {" "}
                    · next {scheduleSnapshot.nextJob.id} in{" "}
                    {scheduleSnapshot.nextJob.nextRunAt !== null
                      ? formatDurationShort(
                          Math.max(0, scheduleSnapshot.nextJob.nextRunAt - nowMs)
                        )
                      : "now"}
                    :{" "}
                  </Text>
                  <Text>{oneLine(scheduleSnapshot.nextJob.prompt).slice(0, 46)}</Text>
                </>
              ) : null}
            </Text>
            <Box flexShrink={0}>
              <Clickable
                id="schedule-list-btn"
                registerClick={registerClick}
                onClick={onScheduleList}
              >
                <Text dimColor> [List] </Text>
              </Clickable>
              <Clickable
                id="schedule-clear-btn"
                registerClick={registerClick}
                onClick={onScheduleClear}
              >
                <Text dimColor> [Clear] </Text>
              </Clickable>
            </Box>
          </Box>
        ) : null}

        {state.queuedPrompts.length > 0 ? (
          <Box
            marginTop={1}
            paddingX={1}
            justifyContent="space-between"
            borderStyle="single"
            borderTop={false}
            borderBottom={false}
            borderRight={false}
            borderColor={
              state.pendingSteer ? palette.accent : palette.warning
            }
          >
            <Text wrap="truncate-end">
              {state.pendingSteer ? (
                <>
                  <Text bold color={palette.accent}>
                    ⚡ Steer pending
                  </Text>
                  <Text dimColor>
                    {" "}
                    (waiting for tool call
                    {state.activeToolCalls[0]?.title
                      ? ` ${state.activeToolCalls[0].title}`
                      : ""}
                    ):{" "}
                  </Text>
                  <Text>{oneLine(state.pendingSteer.text).slice(0, 56)}</Text>
                </>
              ) : (
                <>
                  <Text bold color={palette.warning}>
                    ↳ Queued ({state.queuedPrompts.length}):
                  </Text>{" "}
                  {state.queuedPrompts
                    .slice(0, 2)
                    .map((item) =>
                      `${item.mode === "steer" ? "⚡" : "⇥"}${oneLine(item.text).slice(0, 48)}`
                    )
                    .join("  ·  ")}
                  {state.queuedPrompts.length > 2
                    ? `  +${state.queuedPrompts.length - 2} more`
                    : ""}
                </>
              )}
            </Text>
            <Clickable
              id="queue-clear-btn"
              registerClick={registerClick}
              onClick={onClearQueue}
            >
              <Text dimColor> [Clear] </Text>
            </Clickable>
          </Box>
        ) : null}

        <Box
          marginTop={1}
          flexDirection="column"
          borderStyle="round"
          borderColor={
            activeWorkerSession
              ? palette.workerRole
              : state.busy
                ? palette.warning
                : palette.borderFocused
          }
          paddingX={1}
        >
          <Box>
            <Box flexShrink={0}>
              <Text
                bold
                color={
                  activeWorkerSession
                    ? palette.workerRole
                    : state.busy
                      ? palette.warning
                      : palette.accent
                }
              >
                {activeWorkerSession ? `@${activeWorkerSession.taskId} › ` : "› "}
              </Text>
            </Box>
            <Box
              ref={composerInputRef as React.Ref<never>}
              flexDirection="column"
              flexGrow={1}
            >
              <ComposerView
                composer={composer}
                layout={composerLayout}
                showSoftwareCursor={showSoftwareCursor}
                placeholder={composerPlaceholder}
              />
            </Box>
          </Box>
        </Box>
      </Box>
    </Box>
  );
}

function ConfigPage({
  snapshot,
  themeState,
  selectedIndex,
  saveState,
  dirty,
  hasController,
  registerClick,
  onSave,
  editingModelField,
  modelDraft
}: {
  snapshot: TuiManagementSnapshot;
  themeState: TuiThemeState;
  selectedIndex: number;
  saveState: SaveState;
  dirty: boolean;
  hasController: boolean;
  registerClick: RegisterClick;
  onSave: () => void;
  editingModelField: "plannerModel" | "workerModel" | null;
  modelDraft: string;
}): React.JSX.Element {
  const palette = themeState.palette;
  return (
    <Box
      marginTop={1}
      flexDirection="column"
      borderStyle="round"
      borderColor={palette.borderFocused}
      paddingX={1}
    >
      <Box justifyContent="space-between">
        <Text bold color={palette.accent}>
          Configuration
        </Text>
        <Text dimColor wrap="truncate-middle">
          {snapshot.configPath}
        </Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        {CONFIG_FIELDS.map((field, index) => {
          const selected = index === selectedIndex;
          return (
            <Text
              key={field.key}
              {...(selected ? { color: palette.accent } : {})}
              wrap="truncate-middle"
            >
              {selected ? "›" : " "} {field.label.padEnd(20)}
              <Text dimColor>◂ </Text>
              <Text bold>
                {field.key === editingModelField
                  ? `${modelDraft}█`
                  : configValue(snapshot, field.key, themeState)}
              </Text>
              <Text dimColor> ▸</Text>
            </Text>
          );
        })}
      </Box>

      <Box marginTop={1} justifyContent="space-between">
        <Text
          color={
            saveState.status === "error"
              ? "red"
              : saveState.status === "saved"
                ? "green"
                : saveState.status === "saving"
                  ? "yellow"
                  : "gray"
          }
        >
          {saveState.message ||
            (dirty
              ? "Unsaved changes"
              : hasController
                ? "Configuration synchronized"
                : "Management controller not connected")}
        </Text>
        <Box>
          <Clickable
            id="config-save"
            registerClick={registerClick}
            onClick={onSave}
          >
            <Text color="black" backgroundColor="cyan" bold>
              {" Save "}
            </Text>
          </Clickable>
          <Text dimColor> ↑/↓ field · ←/→ value · Ctrl+S save</Text>
        </Box>
      </Box>
    </Box>
  );
}

function AgentsPage({
  agents,
  selectedIndex,
  installState,
  registerClick,
  onInstallSelected,
  onUpdateSelected,
  onInstallAll
}: {
  agents: TuiAgentStatus[];
  selectedIndex: number;
  installState: InstallState;
  registerClick: RegisterClick;
  onInstallSelected: () => void;
  onUpdateSelected: () => void;
  onInstallAll: () => void;
}): React.JSX.Element {
  const ready = agents.filter((agent) => agent.installed).length;
  const updates = agents.filter(
    (agent) => agent.installed && agent.updateAvailable
  ).length;
  return (
    <Box
      marginTop={1}
      flexDirection="column"
      borderStyle="round"
      borderColor="gray"
      paddingX={1}
    >
      <Box justifyContent="space-between">
        <Text bold color="cyan">
          Agent health
        </Text>
        <Text
          color={
            ready === agents.length && updates === 0 ? "green" : "yellow"
          }
        >
          {ready}/{agents.length} ready · {updates} update
          {updates === 1 ? "" : "s"}
        </Text>
      </Box>
      {agents.length === 0 ? (
        <Text dimColor>No harnesses configured.</Text>
      ) : (
        agents.map((agent, index) => (
          <AgentRow
            key={agent.id}
            agent={agent}
            selected={index === selectedIndex}
          />
        ))
      )}
      <Box marginTop={1}>
        <Clickable
          id="agent-install-selected"
          registerClick={registerClick}
          onClick={onInstallSelected}
        >
          <Text color="black" backgroundColor="cyan" bold>
            {" Install selected "}
          </Text>
        </Clickable>
        <Text> </Text>
        <Clickable
          id="agent-update-selected"
          registerClick={registerClick}
          onClick={onUpdateSelected}
        >
          <Text color="black" backgroundColor="yellow" bold>
            {" Update selected "}
          </Text>
        </Clickable>
        <Text> </Text>
        <Clickable
          id="agent-install-all"
          registerClick={registerClick}
          onClick={onInstallAll}
        >
          <Text color="black" backgroundColor="green" bold>
            {" Install missing "}
          </Text>
        </Clickable>
      </Box>
      <Text
        color={
          installState.status === "error"
            ? "red"
            : installState.status === "installed"
              ? "green"
              : installState.status === "installing"
                ? "yellow"
                : "gray"
        }
      >
        {installState.message ||
          "↑/↓ select · i install · u update · I install missing · Ctrl+R refresh"}
      </Text>
      <Text dimColor>
        ● installed · ○ missing · ↻ update available · ✓ current
      </Text>
    </Box>
  );
}

function RunsPage({ runs }: { runs: TuiRunSummary[] }): React.JSX.Element {
  return (
    <Box
      marginTop={1}
      flexDirection="column"
      borderStyle="round"
      borderColor="gray"
      paddingX={1}
    >
      <Box justifyContent="space-between">
        <Text bold color="cyan">
          Run history
        </Text>
        <Text dimColor>{runs.length} total</Text>
      </Box>
      {runs.length === 0 ? (
        <Text dimColor>No runs recorded yet.</Text>
      ) : (
        runs.map((run) => <RunRow key={run.id} run={run} />)
      )}
    </Box>
  );
}

function PluginsPage({
  plugins,
  pluginRoot,
  autoUpdate,
  selectedIndex,
  actionState,
  registerClick,
  onToggleSelected,
  onReload,
  onCheckUpdates,
  onUpdateSelected,
  onRollbackSelected,
  onTogglePin,
  onCycleAutoUpdate
}: {
  plugins: readonly TuiPluginStatus[];
  pluginRoot: string;
  autoUpdate?: TuiPluginAutoUpdateConfig;
  selectedIndex: number;
  actionState: PluginActionState;
  registerClick: RegisterClick;
  onToggleSelected: () => void;
  onReload: () => void;
  onCheckUpdates: () => void;
  onUpdateSelected: () => void;
  onRollbackSelected: () => void;
  onTogglePin: () => void;
  onCycleAutoUpdate: () => void;
}): React.JSX.Element {
  const loaded = plugins.filter((plugin) => plugin.loaded).length;
  const disabled = plugins.filter((plugin) => !plugin.enabled).length;
  const errors = plugins.filter((plugin) => plugin.error !== undefined).length;
  const updates = plugins.filter((plugin) => plugin.updatable).length;
  const selectedPlugin = plugins[selectedIndex];
  const toggleLabel =
    selectedPlugin && !selectedPlugin.builtin
      ? selectedPlugin.enabled
        ? " Disable selected "
        : " Enable selected "
      : " Toggle selected ";
  const pinLabel =
    selectedPlugin?.pinnedVersion ? " Unpin " : " Pin ";
  const autoMode = !autoUpdate?.enabled
    ? "off"
    : autoUpdate.autoApply
      ? `auto (${autoUpdate.intervalMinutes}m)`
      : `notify (${autoUpdate.intervalMinutes}m)`;

  return (
    <Box
      marginTop={1}
      flexDirection="column"
      borderStyle="round"
      borderColor="gray"
      paddingX={1}
    >
      <Box justifyContent="space-between">
        <Text bold color="cyan">
          Plugin management
        </Text>
        <Text color={errors > 0 ? "red" : updates > 0 ? "yellow" : "green"}>
          {loaded}/{plugins.length} loaded
          {disabled > 0 ? ` · ${disabled} disabled` : ""}
          {updates > 0 ? ` · ${updates} update${updates === 1 ? "" : "s"}` : ""}
          {errors > 0 ? ` · ${errors} error${errors === 1 ? "" : "s"}` : ""}
        </Text>
      </Box>
      <Box justifyContent="space-between">
        <Text dimColor wrap="truncate-middle">
          root {pluginRoot}
        </Text>
        <Text dimColor>auto-update: {autoMode}</Text>
      </Box>
      {plugins.length === 0 ? (
        <Text dimColor>
          No plugins found. Add trusted local plugins under {pluginRoot}.
        </Text>
      ) : (
        plugins.map((plugin, index) => (
          <PluginRow
            key={`${plugin.id}:${plugin.path}`}
            plugin={plugin}
            selected={index === selectedIndex}
          />
        ))
      )}
      <Box marginTop={1} flexWrap="wrap">
        <Clickable
          id="plugin-toggle-selected"
          registerClick={registerClick}
          onClick={onToggleSelected}
        >
          <Text color="black" backgroundColor="cyan" bold>
            {toggleLabel}
          </Text>
        </Clickable>
        <Text> </Text>
        <Clickable
          id="plugin-check-updates"
          registerClick={registerClick}
          onClick={onCheckUpdates}
        >
          <Text color="black" backgroundColor="yellow" bold>
            {" Check "}
          </Text>
        </Clickable>
        <Text> </Text>
        <Clickable
          id="plugin-update-selected"
          registerClick={registerClick}
          onClick={onUpdateSelected}
        >
          <Text color="black" backgroundColor="magenta" bold>
            {" Update "}
          </Text>
        </Clickable>
        <Text> </Text>
        <Clickable
          id="plugin-rollback-selected"
          registerClick={registerClick}
          onClick={onRollbackSelected}
        >
          <Text color="black" backgroundColor="white" bold>
            {" Rollback "}
          </Text>
        </Clickable>
        <Text> </Text>
        <Clickable
          id="plugin-pin-selected"
          registerClick={registerClick}
          onClick={onTogglePin}
        >
          <Text color="black" backgroundColor="blue" bold>
            {pinLabel}
          </Text>
        </Clickable>
        <Text> </Text>
        <Clickable
          id="plugin-auto-update"
          registerClick={registerClick}
          onClick={onCycleAutoUpdate}
        >
          <Text color="black" backgroundColor="gray" bold>
            {` Auto: ${autoMode} `}
          </Text>
        </Clickable>
        <Text> </Text>
        <Clickable
          id="plugin-reload-all"
          registerClick={registerClick}
          onClick={onReload}
        >
          <Text color="black" backgroundColor="green" bold>
            {" Reload plugins "}
          </Text>
        </Clickable>
      </Box>
      <Text
        color={
          actionState.status === "error"
            ? "red"
            : actionState.status === "done"
              ? "green"
              : actionState.status === "working"
                ? "yellow"
                : "gray"
        }
      >
        {actionState.message ||
          "↑/↓ select · e toggle · c check · u/U update · b rollback · p pin · a auto · r reload"}
      </Text>
      <Text dimColor>● loaded · ○ disabled · ✗ error · ↑ update · 📌 pinned</Text>
    </Box>
  );
}

function PluginRow({
  plugin,
  selected
}: {
  plugin: TuiPluginStatus;
  selected: boolean;
}): React.JSX.Element {
  const icon = plugin.error
    ? "✗"
    : !plugin.enabled
      ? "○"
      : plugin.loaded
        ? "●"
        : "!";
  const stateColor = plugin.error
    ? "red"
    : !plugin.enabled
      ? "gray"
      : plugin.loaded
        ? "green"
        : "yellow";
  const stateLabel = plugin.error
    ? "error"
    : !plugin.enabled
      ? "disabled"
      : plugin.loaded
        ? `loaded (${plugin.contributionCount})`
        : "not loaded";
  const badges: string[] = [];
  if (plugin.pinnedVersion) badges.push(`pinned:${plugin.pinnedVersion}`);
  if (plugin.availableVersion) badges.push(`↑${plugin.availableVersion}`);
  if (plugin.rollbackAvailable && plugin.previousVersion) {
    badges.push(`↩${plugin.previousVersion}`);
  }

  return (
    <Box flexDirection="column">
      <Box
        width="100%"
        justifyContent="space-between"
        {...(selected ? { backgroundColor: "blue" as const } : {})}
      >
        <Text
          wrap="truncate-end"
          {...(selected ? { color: "black" as const } : {})}
        >
          {selected ? "› " : "  "}
          <Text color={selected ? "black" : stateColor} bold>
            {icon}
          </Text>{" "}
          <Text bold>{plugin.id}</Text>
          <Text dimColor={!selected}>
            @{plugin.version ?? "?"} · {plugin.builtin ? "builtin" : "local"}
            {badges.length > 0 ? ` · ${badges.join(" ")}` : ""}
          </Text>
        </Text>
        <Box flexShrink={0}>
          <Text color={selected ? "black" : stateColor} bold>
            {stateLabel}
          </Text>
        </Box>
      </Box>
      {plugin.error ? (
        <Text color="red" wrap="truncate-end">
          {"  "}
          {plugin.error}
        </Text>
      ) : (
        <Text dimColor wrap="truncate-middle">
          {"  "}
          {plugin.path}
        </Text>
      )}
    </Box>
  );
}

function MemoryPage({
  memories,
  totalCount,
  scopeFilter,
  selectedIndex,
  adding,
  draft,
  actionState,
  registerClick,
  onAdd,
  onDeleteSelected,
  onCycleFilter
}: {
  memories: readonly TuiMemoryRecord[];
  totalCount: number;
  scopeFilter: MemoryScopeFilter;
  selectedIndex: number;
  adding: boolean;
  draft: string;
  actionState: MemoryActionState;
  registerClick: RegisterClick;
  onAdd: () => void;
  onDeleteSelected: () => void;
  onCycleFilter: () => void;
}): React.JSX.Element {
  return (
    <Box
      marginTop={1}
      flexDirection="column"
      borderStyle="round"
      borderColor="gray"
      paddingX={1}
    >
      <Box justifyContent="space-between">
        <Text bold color="cyan">
          Agent memory
        </Text>
        <Text dimColor>
          filter: {scopeFilter} · {memories.length}/{totalCount} entries
        </Text>
      </Box>

      {adding ? (
        <Box marginTop={1} flexDirection="column">
          <Text color="cyan" bold>
            New {scopeFilter === "all" ? "project" : scopeFilter} memory (Enter save · Esc cancel):
          </Text>
          <Text>
            {"› "}
            {draft}█
          </Text>
        </Box>
      ) : null}

      {memories.length === 0 ? (
        <Text dimColor>
          No memories stored{scopeFilter === "all" ? "" : ` in scope "${scopeFilter}"`}. Press n or use /remember in Chat.
        </Text>
      ) : (
        memories.slice(0, 12).map((memory, index) => (
          <MemoryRow
            key={memory.id}
            memory={memory}
            selected={index === selectedIndex}
          />
        ))
      )}

      <Box marginTop={1}>
        <Clickable
          id="memory-add"
          registerClick={registerClick}
          onClick={onAdd}
        >
          <Text color="black" backgroundColor="cyan" bold>
            {" Add memory "}
          </Text>
        </Clickable>
        <Text> </Text>
        <Clickable
          id="memory-delete"
          registerClick={registerClick}
          onClick={onDeleteSelected}
        >
          <Text color="black" backgroundColor="red" bold>
            {" Delete selected "}
          </Text>
        </Clickable>
        <Text> </Text>
        <Clickable
          id="memory-filter"
          registerClick={registerClick}
          onClick={onCycleFilter}
        >
          <Text color="black" backgroundColor="yellow" bold>
            {` Filter: ${scopeFilter} `}
          </Text>
        </Clickable>
      </Box>

      <Text
        color={
          actionState.status === "error"
            ? "red"
            : actionState.status === "done"
              ? "green"
              : actionState.status === "working"
                ? "yellow"
                : "gray"
        }
      >
        {actionState.message ||
          "↑/↓ select · n add · d delete · f filter scope · Ctrl+R refresh"}
      </Text>
      <Text dimColor>
        scopes: project · global · session · role · Chat: /remember &lt;note&gt;
      </Text>
    </Box>
  );
}

function MemoryRow({
  memory,
  selected
}: {
  memory: TuiMemoryRecord;
  selected: boolean;
}): React.JSX.Element {
  return (
    <Box
      width="100%"
      justifyContent="space-between"
      {...(selected ? { backgroundColor: "blue" as const } : {})}
    >
      <Text
        wrap="truncate-end"
        {...(selected ? { color: "black" as const } : {})}
      >
        {selected ? "› " : "  "}
        <Text color={selected ? "black" : "cyan"} bold>
          [{memory.scope}/{memory.kind}]
        </Text>{" "}
        {memory.content}
      </Text>
      <Box flexShrink={0}>
        <Text dimColor={!selected} {...(selected ? { color: "black" as const } : {})}>
          {" "}
          {memory.id.slice(0, 12)}
        </Text>
      </Box>
    </Box>
  );
}

function Footer({
  activeTab,
  state,
  columns,
  focusArea,
  openPanels,
  refreshState,
  activeActor,
  spinnerIcon,
  elapsedLabel,
  copyNotice,
  contextUsage,
  palette,
  registerClick,
  onQuit
}: {
  activeTab: TuiTab;
  state: TuiState;
  columns: number;
  focusArea: TuiWorkbenchFocus;
  openPanels: TuiWorkbenchPanelState;
  refreshState: RefreshState;
  activeActor: ActiveActorInfo | null;
  spinnerIcon: string;
  elapsedLabel: string;
  copyNotice: string | null;
  contextUsage: {
    totalTokens: number;
    budgetTokens: number;
    utilizationPct: number;
  };
  palette: TuiThemePalette;
  registerClick: RegisterClick;
  onQuit: () => void;
}): React.JSX.Element {
  let hint: string;
  if (focusArea === "sessions") {
    hint = "Sessions focused · ↑/↓ select · Enter open · r refresh · c close · Esc main";
  } else if (focusArea === "files") {
    hint = "Files focused · ↑/↓ browse · Enter open · e edit · Ctrl+S save · q close";
  } else if (focusArea === "terminal") {
    hint = "Terminal focused · type command · Enter run · Ctrl+L clear · Ctrl+W close · Esc main";
  } else if (focusArea === "plugin") {
    hint = "Plugin pane focused · Ctrl+W or Esc closes the pane";
  } else {
    switch (activeTab) {
      case "chat":
        hint = activeActor
          ? `${spinnerIcon} ${activeActor.roleLabel} ${activeActor.detail} · ${elapsedLabel} · Ctrl+C cancel`
          : state.busy
            ? `Working… · ${elapsedLabel} · Ctrl+C cancel`
            : "Enter send · drag text to copy · /settings · /help · Ctrl+C quit";
        break;
      case "config":
        hint = "↑/↓ fields · ←/→ values · Ctrl+S save · Esc Chat · q quit";
        break;
      default:
        hint = activeTab === "agents"
          ? "↑/↓ select · i install · u update · I install all · Esc Chat · q quit"
          : activeTab === "plugins"
            ? "↑/↓ select · e toggle · c check · u update · b rollback · p pin · a auto · r reload · Esc Chat"
            : activeTab === "memory"
              ? "↑/↓ select · n add · d delete · f filter · Esc Chat · q quit"
              : "Ctrl+R refresh · [ / ] switch · Esc Chat · q quit";
    }
  }

  const openCount = Object.values(openPanels).filter(Boolean).length;
  const footerText =
    refreshState.status === "error"
      ? refreshState.message
      : copyNotice || refreshState.message || hint;
  const footerColor =
    refreshState.status === "error"
      ? "red"
      : copyNotice
        ? palette.success
        : "gray";

  return (
    <Box justifyContent="space-between" marginTop={1}>
      <Text color={footerColor} wrap="truncate-end">
        {footerText}
      </Text>
      <Box flexShrink={0}>
        {activeTab === "chat" && contextUsage.totalTokens > 0 ? (
          <Text
            {...(contextUsage.utilizationPct >= 70
              ? { color: palette.warning, bold: true }
              : { dimColor: true })}
          >
            {contextUsage.utilizationPct >= 70 ? "⚠ " : ""}
            ctx {formatTokenCount(contextUsage.totalTokens)}/
            {formatTokenCount(contextUsage.budgetTokens)} ({contextUsage.utilizationPct}%) ·{" "}
          </Text>
        ) : null}
        <Text dimColor>
          {columns > 0 ? `${columns} cols · ` : ""}
          {activeTab === "chat" ? `${openCount} docks · ` : ""}
        </Text>
        <Clickable id="footer-quit" registerClick={registerClick} onClick={onQuit}>
          <Text
            color={palette.dangerButtonFg}
            backgroundColor={palette.dangerButtonBg}
            bold
          >
            {" Quit "}
          </Text>
        </Clickable>
      </Box>
    </Box>
  );
}

interface DockErrorBoundaryProps {
  name: string;
  width: number | `${number}%`;
  height: number;
  children: ReactNode;
}

interface DockErrorBoundaryState {
  message: string | null;
}

class DockErrorBoundary extends Component<
  DockErrorBoundaryProps,
  DockErrorBoundaryState
> {
  state: DockErrorBoundaryState = { message: null };

  static getDerivedStateFromError(error: unknown): DockErrorBoundaryState {
    return {
      message: error instanceof Error ? error.message : String(error)
    };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error(
      `[ATeam dock:${this.props.name}]`,
      error,
      info.componentStack
    );
  }

  render(): ReactNode {
    if (this.state.message !== null) {
      return (
        <Box
          width={this.props.width}
          height={this.props.height}
          flexDirection="column"
          paddingX={1}
          overflow="hidden"
        >
          <Text bold color="red">
            {this.props.name} pane failed
          </Text>
          <Text color="red" wrap="truncate-end">
            {this.state.message}
          </Text>
          <Text dimColor>Close and reopen the pane, or press Esc.</Text>
        </Box>
      );
    }
    return this.props.children;
  }
}

function PluginDockPanel({
  panel,
  focused,
  width,
  height,
  registerClick,
  onFocus,
  onClose
}: {
  panel: PanelContribution;
  focused: boolean;
  width: number | `${number}%`;
  height: number;
  registerClick: RegisterClick;
  onFocus: () => void;
  onClose: () => void;
}): React.JSX.Element {
  const rawContent = panel.render();
  const content =
    typeof rawContent === "string" || typeof rawContent === "number" ? (
      <Text wrap="wrap">{String(rawContent)}</Text>
    ) : (
      (rawContent as React.ReactNode)
    );
  return (
    <Box
      width={width}
      height={height}
      flexDirection="column"
      borderStyle="single"
      borderColor="gray"
      borderTop={panel.location === "bottom"}
      borderBottom={false}
      borderLeft={panel.location === "right"}
      borderRight={panel.location === "left"}
      paddingX={1}
      overflow="hidden"
    >
      <Box justifyContent="space-between">
        <Clickable
          id={`plugin-panel-focus-${panel.id}`}
          registerClick={registerClick}
          onClick={onFocus}
        >
          <Text bold color={focused ? "cyan" : "white"}>
            ◆ {panel.title}
          </Text>
        </Clickable>
        <Clickable
          id={`plugin-panel-close-${panel.id}`}
          registerClick={registerClick}
          onClick={onClose}
        >
          <Text color={focused ? "cyan" : "gray"} bold>
            {" × "}
          </Text>
        </Clickable>
      </Box>
      <Text dimColor>
        plugin · {panel.id} · {panel.location}
      </Text>
      <Box flexDirection="column" flexGrow={1} overflow="hidden">
        {content}
      </Box>
    </Box>
  );
}

function UnavailableDock({
  title,
  height,
  registerClick,
  onFocus,
  onClose
}: {
  title: string;
  height: number;
  registerClick: RegisterClick;
  onFocus: () => void;
  onClose: () => void;
}): React.JSX.Element {
  return (
    <Box
      marginTop={1}
      height={Math.max(5, height)}
      flexDirection="column"
      borderStyle="round"
      borderColor="gray"
      paddingX={1}
    >
      <Box justifyContent="space-between">
        <Clickable
          id="dock-unavailable-focus"
          registerClick={registerClick}
          onClick={onFocus}
        >
          <Text bold color="cyan">
            {title}
          </Text>
        </Clickable>
        <Clickable
          id="dock-unavailable-close"
          registerClick={registerClick}
          onClick={onClose}
        >
          <Text color="black" backgroundColor="red" bold>
            {" × "}
          </Text>
        </Clickable>
      </Box>
      <Text color="yellow">Controller is not connected.</Text>
      <Text dimColor>This panel is available to the TUI host but no {title.toLowerCase()} controller was provided.</Text>
    </Box>
  );
}

function Clickable({
  id,
  registerClick,
  onClick,
  children
}: {
  id: string;
  registerClick: RegisterClick;
  onClick: () => void;
  children: React.ReactNode;
}): React.JSX.Element {
  const ref = useRef<unknown>(null);
  useLayoutEffect(() => registerClick(id, ref, onClick), [id, onClick, registerClick]);
  return <Box ref={ref as React.Ref<never>}>{children}</Box>;
}

function Panel({
  title,
  children,
  width = "100%",
  marginLeft = 0,
  marginTop = 0,
  palette = DARK_THEME
}: {
  title: string;
  children: React.ReactNode;
  width?: number | `${number}%`;
  marginLeft?: number;
  marginTop?: number;
  palette?: TuiThemePalette;
}): React.JSX.Element {
  return (
    <Box
      width={width}
      marginLeft={marginLeft}
      marginTop={marginTop}
      flexDirection="column"
      borderStyle="round"
      borderColor={palette.border}
      paddingX={1}
    >
      <Text bold color={palette.accent}>
        {title}
      </Text>
      {children}
    </Box>
  );
}

export interface AgentIconPresentation {
  icon: string;
  color: string;
}

export function agentIconPresentation(id: string): AgentIconPresentation {
  switch (id.toLowerCase()) {
    case "agy":
      return { icon: "◈", color: "cyan" };
    case "claude":
      return { icon: "✳", color: "yellow" };
    case "codex":
      return { icon: "⌘", color: "white" };
    case "gemini":
      return { icon: "✦", color: "blue" };
    case "opencode":
      return { icon: "⌬", color: "magenta" };
    case "copilot":
      return { icon: "◉", color: "white" };
    default:
      return { icon: "◆", color: "gray" };
  }
}

function AgentRow({
  agent,
  selected
}: {
  agent: TuiAgentStatus;
  selected: boolean;
}): React.JSX.Element {
  const visual = agentIconPresentation(agent.id);
  const installedLabel = agent.installed ? "installed" : "missing";
  const updateLabel = agent.updateAvailable
    ? "update"
    : agent.installed
      ? "current"
      : "—";
  return (
    <Box flexDirection="column">
      <Box
        width="100%"
        justifyContent="space-between"
        {...(selected
          ? {
              backgroundColor: "blue" as const
            }
          : {})}
      >
        <Text wrap="truncate-end" {...(selected ? { color: "black" as const } : {})}>
          {selected ? "› " : "  "}
          <Text color={selected ? "black" : visual.color} bold>
            {visual.icon}
          </Text>{" "}
          <Text bold>{agent.id}</Text>
          <Text dimColor={!selected}>
            {" "}· {agent.name} · {agent.protocol}
          </Text>
        </Text>
        <Box flexShrink={0}>
          <Text
            color={selected ? "black" : agent.installed ? "green" : "red"}
            bold
          >
            {agent.installed ? "●" : "○"} {installedLabel}
          </Text>
          <Text dimColor={!selected}> · </Text>
          <Text
            color={
              selected
                ? "black"
                : agent.updateAvailable
                  ? "yellow"
                  : agent.installed
                    ? "green"
                    : "gray"
            }
            bold={agent.updateAvailable}
          >
            {agent.updateAvailable ? "↻" : agent.installed ? "✓" : "—"}{" "}
            {updateLabel}
          </Text>
        </Box>
      </Box>
      {agent.error ? (
        <Text color={selected ? "red" : "red"} wrap="truncate-end">
          {"  "}
          {agent.error}
        </Text>
      ) : null}
    </Box>
  );
}

function RunRow({
  run,
  compact = false
}: {
  run: TuiRunSummary;
  compact?: boolean;
}): React.JSX.Element {
  const presentation = runPresentation(run.status);
  return (
    <Text wrap="truncate-middle">
      <Text color={presentation.color}>{presentation.icon}</Text>{" "}
      <Text bold>{run.id}</Text> <Text dimColor>{run.status}</Text>{" "}
      {compact ? "" : `${run.createdAt} `}
      {run.goal}
    </Text>
  );
}

function TranscriptLineRow({
  line,
  selectionRange,
  palette = DARK_THEME
}: {
  line: TranscriptLine;
  selectionRange?: { startCol: number; endCol: number } | null;
  palette?: TuiThemePalette;
}): React.JSX.Element {
  if (line.kind === "spacer") {
    return <Text> </Text>;
  }

  const renderSegmentText = (textColor?: string, dim?: boolean): React.JSX.Element => {
    const cursorEl =
      line.streaming && line.lastLine ? (
        <Text color={palette.accent}>▍</Text>
      ) : null;
    const durationEl =
      !line.streaming && line.lastLine && line.durationMs !== undefined ? (
        <Text dimColor> · ⏱ {formatElapsed(line.durationMs)}</Text>
      ) : null;
    if (
      selectionRange &&
      selectionRange.endCol > selectionRange.startCol &&
      line.text.length > 0
    ) {
      const start = Math.max(0, Math.min(line.text.length, selectionRange.startCol));
      const end = Math.max(start, Math.min(line.text.length, selectionRange.endCol));
      const before = line.text.slice(0, start);
      const selected = line.text.slice(start, end);
      const after = line.text.slice(end);
      return (
        <Text
          {...(textColor ? { color: textColor } : {})}
          {...(dim ? { dimColor: true } : {})}
          wrap="truncate-end"
        >
          {before}
          <Text
            backgroundColor={palette.selectionBg}
            color={palette.selectionFg}
          >
            {selected}
          </Text>
          {after}
          {cursorEl}
          {durationEl}
        </Text>
      );
    }

    if (line.spans && line.spans.length > 0) {
      const isHeading =
        line.variant === "heading1" ||
        line.variant === "heading2" ||
        line.variant === "heading3";
      const isCodeChrome =
        line.variant === "code-header" ||
        line.variant === "code-footer" ||
        line.variant === "hr";
      const isFolded = line.variant === "folded";
      const isQuote = line.variant === "blockquote";
      return (
        <Text
          {...(isHeading
            ? {
                color:
                  line.variant === "heading1"
                    ? palette.accent
                    : palette.accentSecondary,
                bold: true
              }
            : isFolded
              ? { color: palette.warning, dimColor: true }
              : isCodeChrome
                ? { dimColor: true }
                : textColor
                  ? { color: textColor }
                  : {})}
          {...(dim ? { dimColor: true } : {})}
          {...(isQuote ? { italic: true } : {})}
          wrap="truncate-end"
        >
          {line.spans.map((span, idx) => {
            if (span.style === "bold") {
              return (
                <Text key={idx} bold>
                  {span.text}
                </Text>
              );
            }
            if (span.style === "italic") {
              return (
                <Text key={idx} italic>
                  {span.text}
                </Text>
              );
            }
            if (span.style === "code") {
              return (
                <Text
                  key={idx}
                  color={palette.accentSecondary}
                  {...(line.variant === "code-line"
                    ? {}
                    : { backgroundColor: palette.userMessageBg })}
                >
                  {span.text}
                </Text>
              );
            }
            if (span.style === "link") {
              return (
                <Text key={idx} color={palette.accent} underline>
                  {span.text}
                </Text>
              );
            }
            if (span.style === "dim") {
              return (
                <Text key={idx} dimColor>
                  {span.text}
                </Text>
              );
            }
            return <Text key={idx}>{span.text}</Text>;
          })}
          {cursorEl}
          {durationEl}
        </Text>
      );
    }

    return (
      <Text
        {...(textColor ? { color: textColor } : {})}
        {...(dim ? { dimColor: true } : {})}
        wrap="truncate-end"
      >
        {line.text}
        {cursorEl}
        {durationEl}
      </Text>
    );
  };

  if (line.kind === "user") {
    return (
      <Box
        width="100%"
        paddingX={1}
        backgroundColor={palette.userMessageBg}
      >
        <Text color={palette.accent} bold>
          {line.firstLine ? "› " : "  "}
        </Text>
        {renderSegmentText(palette.userMessageFg)}
      </Box>
    );
  }

  const marker =
    line.kind === "planner"
      ? { icon: "◆ ", color: palette.plannerRole }
      : line.kind === "worker"
        ? { icon: "▸ ", color: palette.workerRole }
        : line.kind === "error"
          ? { icon: "✗ ", color: palette.errorRole }
          : { icon: "· ", color: palette.systemRole };

  return (
    <Box width="100%">
      <Text color={marker.color} bold={line.firstLine === true}>
        {line.firstLine ? marker.icon : "  "}
      </Text>
      {renderSegmentText(
        line.kind === "error" ? palette.errorRole : undefined,
        line.kind === "system"
      )}
    </Box>
  );
}

function TranscriptScrollbar({
  totalLines,
  viewportLines,
  scrollOffset,
  palette
}: {
  totalLines: number;
  viewportLines: number;
  scrollOffset: number;
  palette: TuiThemePalette;
}): React.JSX.Element {
  const trackHeight = Math.max(1, viewportLines);
  const { thumbTop, thumbSize, scrollable } = computeScrollbarGeometry(
    totalLines,
    viewportLines,
    scrollOffset,
    trackHeight
  );
  return (
    <Box flexDirection="column" width={1} flexShrink={0} marginLeft={1}>
      {Array.from({ length: trackHeight }, (_, row) => {
        const inThumb =
          scrollable && row >= thumbTop && row < thumbTop + thumbSize;
        return (
          <Text
            key={row}
            color={inThumb ? palette.accent : palette.muted}
            bold={inThumb}
            dimColor={!inThumb}
          >
            {inThumb ? "┃" : "│"}
          </Text>
        );
      })}
    </Box>
  );
}

function TaskRow({ task }: { task: TuiTask }): React.JSX.Element {
  const presentation = taskStatusPresentation(task.status);
  return (
    <Text wrap="truncate-middle">
      <Text color={presentation.color}>{presentation.icon}</Text>{" "}
      <Text dimColor>{task.id}</Text> {task.title}{" "}
      <Text dimColor>
        [{task.role}/{task.workspace}]
      </Text>
    </Text>
  );
}

function WorkerRow({ worker }: { worker: TuiWorker }): React.JSX.Element {
  const presentation = taskStatusPresentation(worker.status);
  const output = oneLine(worker.recentOutput);
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text wrap="truncate-middle">
        <Text color={presentation.color}>{presentation.icon}</Text>{" "}
        <Text bold>{worker.taskId}</Text>{" "}
        <Text dimColor>
          {worker.role} · {worker.status}
        </Text>
      </Text>
      <Text dimColor wrap="truncate-middle">
        {output.length > 0 ? output : "waiting for output…"}
      </Text>
    </Box>
  );
}

function PermissionModal({
  state
}: {
  state: NonNullable<TuiState["permissionModal"]>;
}): React.JSX.Element {
  const title =
    state.request.toolCall.title ??
    state.request.toolCall.name ??
    "Tool request";
  const kind = state.request.toolCall.kind ?? "unknown";
  return (
    <Box
      marginTop={1}
      flexDirection="column"
      borderStyle="double"
      borderColor="yellow"
      paddingX={1}
    >
      <Text bold color="yellow">
        Permission required
      </Text>
      <Text wrap="wrap">
        {title} <Text dimColor>({kind})</Text>
      </Text>
      <Box flexDirection="column" marginTop={1}>
        {state.options.length === 0 ? (
          <Text color="red">No permission options were provided.</Text>
        ) : (
          state.options.map((option, index) => (
            <Text
              key={option.optionId}
              {...(index === state.selectedIndex
                ? { color: "black", backgroundColor: "yellow" }
                : {})}
              wrap="truncate-end"
            >
              {index === state.selectedIndex ? "› " : "  "}
              {option.name} <Text dimColor>[{option.kind}]</Text>
            </Text>
          ))
        )}
      </Box>
      <Text dimColor>↑/↓ select · Enter confirm · Esc cancel</Text>
    </Box>
  );
}

function ComposerView({
  composer,
  layout,
  showSoftwareCursor,
  placeholder = "Describe a goal…"
}: {
  composer: ComposerState;
  layout: ComposerLayout;
  showSoftwareCursor: boolean;
  placeholder?: string;
}): React.JSX.Element {
  if (composer.draft.length === 0) {
    if (!showSoftwareCursor) {
      return (
        <Text dimColor wrap="truncate-end">
          {placeholder}
        </Text>
      );
    }
    const firstChar = placeholder[0] ?? " ";
    const rest = placeholder.slice(1);
    return (
      <Text wrap="truncate-end">
        <Text inverse>{firstChar}</Text>
        <Text dimColor>{rest}</Text>
      </Text>
    );
  }

  return (
    <Box flexDirection="column">
      {layout.lines.map((line, rowIndex) => {
        if (!showSoftwareCursor || rowIndex !== layout.caretRow) {
          return (
            <Text key={rowIndex} wrap="truncate-end">
              {line.text.length > 0 ? line.text : " "}
            </Text>
          );
        }
        const before = line.text.slice(0, layout.caretIndexInLine);
        if (layout.caretGrapheme.length > 0) {
          const after = line.text.slice(
            layout.caretIndexInLine + layout.caretGrapheme.length
          );
          return (
            <Text key={rowIndex} wrap="truncate-end">
              {before}
              <Text inverse>{layout.caretGrapheme}</Text>
              {after}
            </Text>
          );
        }
        const after = line.text.slice(layout.caretIndexInLine);
        return (
          <Text key={rowIndex} wrap="truncate-end">
            {before}
            <Text inverse> </Text>
            {after}
          </Text>
        );
      })}
    </Box>
  );
}

interface SlashCommandHandlers {
  triggerSteer: (text: string) => void;
  runBtwObserver: (question: string) => void;
  selectWorkerSession: (taskId: string) => void;
  returnToPlanner: () => void;
  selectPluginTheme: (name: string | null) => void;
  runScheduleCommand: (rawArgs: string) => string;
  runGoalCommand: (rawArgs: string) => string;
  stopGoalMode: () => void;
  getScheduleSnapshot: () => ScheduleSnapshot;
  getGoalMode: () => GoalModeState | null;
}

async function executeSlashCommand(
  commandLine: string,
  state: TuiState,
  store: TuiStore,
  cwd: string,
  quit: () => void,
  switchTab: (tab: TuiTab) => void,
  openSettings: () => void,
  togglePanel: (panel: TuiWorkbenchPanel) => void,
  themeState: TuiThemeState,
  applyTheme: (theme: TuiThemeMode) => Promise<TuiThemeState>,
  handlers: SlashCommandHandlers,
  managementController?: TuiManagementController,
  onManagementUpdate?: (snapshot: TuiManagementSnapshot) => void,
  pluginRegistry?: PluginRegistry
): Promise<void> {
  const [command = "", ...args] = commandLine.trim().split(/\s+/);
  switch (command.toLowerCase()) {
    case "/steer":
    case "/s": {
      handlers.triggerSteer(args.join(" "));
      return;
    }
    case "/queue": {
      const sub = args[0]?.trim().toLowerCase();
      if (sub === "clear" || sub === "reset") {
        const cleared = store.clearQueuedPrompts();
        store.addSystemMessage(
          cleared > 0
            ? `Cleared ${cleared} queued prompt${cleared === 1 ? "" : "s"}.`
            : "Prompt queue is already empty."
        );
        return;
      }
      if (args.length > 0) {
        const queuedText = args.join(" ").trim();
        if (queuedText.length > 0) {
          store.enqueuePrompt(queuedText, "queue");
          store.addSystemMessage(`⇥ Queued for after current turn: ${queuedText}`);
          return;
        }
      }
      const queued = store.getSnapshot().queuedPrompts;
      if (queued.length === 0) {
        store.addSystemMessage("Prompt queue is empty.");
        return;
      }
      store.addSystemMessage(
        [
          `Queued prompts (${queued.length}):`,
          ...queued.map(
            (item, idx) =>
              `  ${idx + 1}. ${item.mode === "steer" ? "[steer] " : "[queue] "}${item.text}`
          ),
          "Press Tab while busy to queue; use /queue clear to empty."
        ].join("\n")
      );
      return;
    }
    case "/btw": {
      handlers.runBtwObserver(args.join(" "));
      return;
    }
    case "/schedule":
    case "/cron": {
      const rest = commandLine.trim().slice(command.length).trim();
      const message = handlers.runScheduleCommand(rest);
      store.addSystemMessage(message);
      return;
    }
    case "/goal": {
      const rest = commandLine.trim().slice(command.length).trim();
      const message = handlers.runGoalCommand(rest);
      store.addSystemMessage(message);
      return;
    }
    case "/worker": {
      const taskId = args[0]?.trim();
      const workers = store.getSnapshot().workerSessions;
      if (!taskId) {
        if (workers.length === 0) {
          store.addSystemMessage(
            "No worker sessions in the active task group yet."
          );
          return;
        }
        store.addSystemMessage(
          [
            `Task group workers (${workers.length}):`,
            ...workers.map(
              (worker) =>
                `  ${worker.taskId} · ${worker.role} [${worker.status}] — ${worker.title}`
            ),
            "Use /worker <taskId> or click a worker in Sessions (Ctrl+B) to chat directly."
          ].join("\n")
        );
        return;
      }
      handlers.selectWorkerSession(taskId);
      return;
    }
    case "/planner": {
      handlers.returnToPlanner();
      return;
    }
    case "/theme": {
      const requested = args[0]?.trim().toLowerCase();
      const pluginThemes = pluginRegistry?.list("theme") ?? [];
      if (!requested) {
        const extra =
          pluginThemes.length > 0
            ? ` · Plugin themes: ${pluginThemes.map((t) => t.name).join(", ")}.`
            : "";
        store.addSystemMessage(
          `Theme: ${formatThemeLabel(themeState.mode, themeState.resolved)}. Options: system, dark, light.${extra}`
        );
        return;
      }
      const matchedPluginTheme = pluginThemes.find(
        (item) =>
          item.name.toLowerCase() === requested ||
          item.id.toLowerCase() === requested
      );
      if (matchedPluginTheme) {
        handlers.selectPluginTheme(matchedPluginTheme.name);
        store.addSystemMessage(
          `Theme set to plugin theme "${matchedPluginTheme.label ?? matchedPluginTheme.name}".`
        );
        return;
      }
      if (!isThemeMode(requested)) {
        const choices = ["system", "dark", "light", ...pluginThemes.map((t) => t.name)].join(" | ");
        store.addSystemMessage(
          `Invalid theme "${requested}". Use: /theme ${choices}`
        );
        return;
      }
      try {
        handlers.selectPluginTheme(null);
        const next = await applyTheme(requested);
        store.addSystemMessage(
          `Theme set to ${formatThemeLabel(next.mode, next.resolved)}.`
        );
      } catch (error: unknown) {
        store.addSystemMessage(
          `Failed to update theme: ${errorMessage(error)}`
        );
      }
      return;
    }
    case "/new":
      handlers.stopGoalMode();
      store.resetConversation();
      store.addSystemMessage("Started a new conversation.");
      return;
    case "/compact": {
      if (state.busy) {
        store.addSystemMessage(
          "Cannot compact context while a run is active. Wait for it to finish or press Ctrl+C."
        );
        return;
      }
      const focus = args.join(" ").trim() || undefined;
      if (managementController?.compactSession && state.sessionId) {
        store.addSystemMessage(
          focus
            ? `Compacting session context (focus: ${focus})…`
            : "Compacting session context…"
        );
        try {
          const result = await managementController.compactSession({
            sessionId: state.sessionId,
            ...(focus ? { focus } : {})
          });
          onManagementUpdate?.(result.snapshot);
          const updatedMeta = result.snapshot.sessions?.find(
            (item) => item.id === result.sessionId
          );
          store.setContextCompaction(
            result.summary || null,
            updatedMeta?.compactedUpToSeq ??
              state.compactedMessages + result.compactedCount
          );
          if (pluginRegistry) {
            void pluginRegistry
              .runHooks("session/compact", {
                sessionId: result.sessionId,
                focus,
                summary: result.summary,
                tokensBefore: result.tokensBefore,
                tokensAfter: result.tokensAfter,
                strategy: result.strategy
              })
              .catch(() => undefined);
          }
          if (result.strategy === "noop") {
            store.addSystemMessage(
              `Context is already compact (~${formatTokenCount(result.tokensAfter)} tokens).`
            );
            return;
          }
          const savedPct =
            result.tokensBefore > 0
              ? Math.round((result.savedTokens / result.tokensBefore) * 100)
              : 0;
          const modeLabel =
            result.strategy === "llm" ? "LLM semantic summary" : "structured summary";
          const preview = result.summary
            .split("\n")
            .slice(0, 6)
            .join("\n");
          store.addSystemMessage(
            [
              `Compacted ${result.compactedCount} messages via ${modeLabel}: ${formatTokenCount(result.tokensBefore)} → ${formatTokenCount(result.tokensAfter)} tokens (saved ${formatTokenCount(result.savedTokens)}, ${savedPct}%).`,
              ...(preview ? ["", preview] : [])
            ].join("\n")
          );
        } catch (error: unknown) {
          store.addSystemMessage(
            `Context compaction failed: ${errorMessage(error)}`
          );
        }
        return;
      }

      // In-memory compaction when no persisted session is active yet.
      const conversational = state.transcript.filter(
        (entry) =>
          entry.kind === "user" ||
          entry.kind === "planner" ||
          entry.kind === "error"
      );
      const alreadyCompacted = Math.min(
        state.compactedMessages,
        conversational.length
      );
      const uncompacted = conversational.slice(alreadyCompacted);
      if (uncompacted.length === 0) {
        store.addSystemMessage("No conversation messages to compact yet.");
        return;
      }
      const keepRecent = Math.min(2, Math.max(1, Math.floor(uncompacted.length / 3)));
      const toCompact =
        uncompacted.length > keepRecent
          ? uncompacted.slice(0, uncompacted.length - keepRecent)
          : uncompacted;
      const tokensBefore =
        (state.contextSummary ? estimateTokens(state.contextSummary) : 0) +
        uncompacted.reduce(
          (sum, entry) =>
            sum +
            estimateMessageTokens({
              kind: entry.kind,
              content: entry.text,
              ...(entry.taskId ? { taskId: entry.taskId } : {})
            }),
          0
        );
      const nextSummary = buildFallbackSemanticSummary(
        state.contextSummary,
        toCompact.map((entry, idx) => ({
          id: entry.id,
          sessionId: state.sessionId ?? "memory",
          runId: state.runId,
          seq: alreadyCompacted + idx + 1,
          kind: entry.kind,
          taskId: entry.taskId ?? null,
          content: entry.text,
          createdAt: entry.createdAt
        })),
        1_200
      );
      const retained = uncompacted.slice(toCompact.length);
      const tokensAfter =
        estimateTokens(nextSummary) +
        retained.reduce(
          (sum, entry) =>
            sum +
            estimateMessageTokens({
              kind: entry.kind,
              content: entry.text,
              ...(entry.taskId ? { taskId: entry.taskId } : {})
            }),
          0
        );
      const savedTokens = Math.max(0, tokensBefore - tokensAfter);
      const savedPct =
        tokensBefore > 0 ? Math.round((savedTokens / tokensBefore) * 100) : 0;
      store.setContextCompaction(nextSummary, alreadyCompacted + toCompact.length);
      store.addSystemMessage(
        `Compacted ${toCompact.length} messages via structured summary: ${formatTokenCount(tokensBefore)} → ${formatTokenCount(tokensAfter)} tokens (saved ${formatTokenCount(savedTokens)}, ${savedPct}%).`
      );
      return;
    }
    case "/sessions":
      togglePanel("sessions");
      return;
    case "/files":
      togglePanel("files");
      return;
    case "/terminal":
      togglePanel("terminal");
      return;
    case "/status":
      store.addSystemMessage(
        statusText(state, handlers.getScheduleSnapshot(), handlers.getGoalMode())
      );
      return;
    case "/workers":
      store.addSystemMessage(workersText(state));
      return;
    case "/settings":
      openSettings();
      return;
    case "/dashboard":
      switchTab("dashboard");
      return;
    case "/chat":
      switchTab("chat");
      return;
    case "/config":
      switchTab("config");
      return;
    case "/agents":
      switchTab("agents");
      return;
    case "/runs":
      switchTab("runs");
      return;
    case "/plugins":
      if (args[0]?.toLowerCase() === "status") {
        store.addSystemMessage(pluginHelpText(pluginRegistry));
      } else {
        switchTab("plugins");
      }
      return;
    case "/memory":
    case "/memories":
      switchTab("memory");
      return;
    case "/remember": {
      if (!managementController?.addMemory) {
        store.addSystemMessage("Memory storage is not connected.");
        return;
      }
      const parsed = parseRememberArgs(args, cwd, state.sessionId);
      if (parsed.content.length === 0) {
        store.addSystemMessage(
          "Usage: /remember [--global|--session] [--pref|--decision|--lesson] <memory text>"
        );
        return;
      }
      try {
        const next = await managementController.addMemory(parsed);
        onManagementUpdate?.(next);
        store.addSystemMessage(
          `Remembered [${parsed.scope}/${parsed.kind}]: ${parsed.content}`
        );
      } catch (error: unknown) {
        store.addSystemMessage(
          `Failed to save memory: ${errorMessage(error)}`
        );
      }
      return;
    }
    case "/forget": {
      const targetId = args[0]?.trim();
      if (!targetId) {
        store.addSystemMessage("Usage: /forget <memory-id>");
        return;
      }
      if (!managementController?.deleteMemory) {
        store.addSystemMessage("Memory storage is not connected.");
        return;
      }
      try {
        const next = await managementController.deleteMemory(targetId);
        onManagementUpdate?.(next);
        store.addSystemMessage(`Forgot memory ${targetId}.`);
      } catch (error: unknown) {
        store.addSystemMessage(
          `Failed to delete memory: ${errorMessage(error)}`
        );
      }
      return;
    }
    case "/help":
      store.addSystemMessage(helpText(pluginRegistry));
      return;
    case "/quit":
    case "/exit":
      quit();
      return;
    default: {
      const pluginCommand = pluginRegistry
        ?.list("command")
        .find((candidate) => candidate.name === command.slice(1));
      if (pluginCommand) {
        try {
          const result = await pluginCommand.execute(args.join(" "));
          store.addSystemMessage(
            formatPluginCommandResult(pluginCommand.name, result)
          );
        } catch (error: unknown) {
          store.addSystemMessage(
            `Plugin command ${pluginCommand.name} failed: ${errorMessage(error)}`
          );
        }
        return;
      }
      store.addSystemMessage(
        `Unknown command: ${command}${args.length > 0 ? ` ${args.join(" ")}` : ""}. Type /help for commands.`
      );
    }
  }
}

async function applyPluginGoalHooks(
  goal: string,
  cwd: string,
  pluginRegistry?: PluginRegistry
): Promise<string> {
  if (!pluginRegistry) return goal;
  const payload = await pluginRegistry.runHooks<{ goal: string; cwd: string }>(
    "tui/goal.submitted",
    { goal, cwd }
  );
  return typeof payload?.goal === "string" && payload.goal.trim().length > 0
    ? payload.goal.trim()
    : goal;
}

function formatPluginCommandResult(name: string, result: unknown): string {
  if (typeof result === "string" && result.trim().length > 0) return result;
  if (result === undefined || result === null) {
    return `Plugin command ${name} completed.`;
  }
  try {
    return `${name}: ${JSON.stringify(result)}`.slice(0, 8_000);
  } catch {
    return `Plugin command ${name} completed.`;
  }
}

function pluginHelpText(pluginRegistry?: PluginRegistry): string {
  if (!pluginRegistry) return "No plugin registry is connected.";
  const panels = pluginRegistry.list("panel");
  const commands = pluginRegistry.list("command");
  const tools = pluginRegistry.list("tool");
  const harnesses = pluginRegistry.list("harness");
  const themes = pluginRegistry.list("theme");
  const renderers = pluginRegistry.list("renderer");
  return [
    `Plugins: ${panels.length} panels · ${commands.length} commands · ${tools.length} tools · ${harnesses.length} harnesses · ${themes.length} themes · ${renderers.length} renderers`,
    commands.length > 0
      ? `Commands: ${commands.map((command) => `/${command.name}`).join(", ")}`
      : "No plugin commands loaded.",
    panels.length > 0
      ? `Panels: ${panels.map((panel) => `${panel.title} (${panel.location})`).join(", ")}`
      : "No plugin panels loaded.",
    ...(themes.length > 0
      ? [`Themes: ${themes.map((theme) => theme.name).join(", ")}`]
      : []),
    "Use the plugin pane buttons in the header; Ctrl+W or Esc closes the active pane."
  ].join("\n");
}

function statusText(
  state: TuiState,
  schedules?: ScheduleSnapshot,
  goalMode?: GoalModeState | null
): string {
  const completed = state.tasks.filter(
    (task) => task.status === "completed"
  ).length;
  const failed = state.tasks.filter((task) => task.status === "failed").length;
  const running = state.tasks.filter(
    (task) => task.status === "running" || task.status === "assigned"
  ).length;
  return [
    `Status: ${state.runStatus}${state.busy ? " (busy)" : ""}`,
    `Run: ${state.runId ?? "none"}`,
    ...(state.budget?.limitUSD !== undefined
      ? [
          `Budget: $${state.budget.spentUSD.toFixed(2)} / $${state.budget.limitUSD.toFixed(2)}`
        ]
      : []),
    `Tasks: ${completed}/${state.tasks.length} completed, ${running} running, ${failed} failed`,
    `Workers: ${state.workers.length}`,
    ...(goalMode
      ? [
          `Goal Mode: ${goalMode.status} (round ${goalMode.currentRound}/${goalMode.maxRounds}) — ${oneLine(goalMode.objective).slice(0, 64)}`
        ]
      : []),
    ...(schedules && schedules.activeCount > 0
      ? [
          `Schedules: ${schedules.activeCount} active (${schedules.jobs.length} total)`
        ]
      : []),
    `Planner: ${state.plannerHarness} · ${state.protocolVersion}`
  ].join("\n");
}

function workersText(state: TuiState): string {
  if (state.workers.length === 0) return "No workers assigned yet.";
  return state.workers
    .map((worker) => {
      const output = oneLine(worker.recentOutput);
      return `${worker.taskId} · ${worker.role} · ${worker.status}${
        output.length > 0 ? `\n  ${output.slice(0, 180)}` : ""
      }`;
    })
    .join("\n");
}

function buildBtwSessionSnapshot(
  state: TuiState,
  activeActor: ActiveActorInfo | null,
  elapsedLabel: string
): string {
  const lines: string[] = [];
  lines.push(
    `Run status: ${state.runStatus}${state.busy ? " (busy)" : " (idle)"}${
      state.busy ? ` · elapsed ${elapsedLabel}` : ""
    }`
  );
  if (activeActor) {
    lines.push(`Active actor: ${activeActor.roleLabel} — ${activeActor.detail}`);
  }
  if (state.sessionTitle || state.sessionId) {
    lines.push(
      `Task group: ${state.sessionTitle ?? "(untitled)"} (${state.sessionId ?? state.runId ?? "local"})`
    );
  }
  if (state.queuedPrompts.length > 0) {
    lines.push(
      `Queued prompts (${state.queuedPrompts.length}): ${state.queuedPrompts
        .map((item) => `${item.mode === "steer" ? "[steer] " : ""}${item.text}`)
        .join(" | ")}`
    );
  }
  if (state.tasks.length > 0) {
    lines.push("Tasks:");
    for (const task of state.tasks) {
      lines.push(`- ${task.id} [${task.status}] (${task.role}): ${task.title}`);
    }
  }
  if (state.workers.length > 0) {
    lines.push("Workers:");
    for (const worker of state.workers) {
      const snippet = oneLine(worker.recentOutput).slice(0, 220);
      lines.push(
        `- ${worker.taskId} [${worker.status}${worker.stalled ? " · STALLED" : ""}] (${worker.role}): ${worker.title}${
          worker.stallReason ? ` | stall: ${worker.stallReason}` : ""
        }${snippet ? ` | recent: ${snippet}` : ""}`
      );
    }
  }
  const recentMessages = state.transcript.slice(-6);
  if (recentMessages.length > 0) {
    lines.push("Recent conversation:");
    for (const entry of recentMessages) {
      lines.push(`- [${entry.kind}] ${oneLine(entry.text).slice(0, 220)}`);
    }
  }
  return lines.join("\n");
}

function buildLocalBtwFallback(
  question: string,
  state: TuiState,
  activeActor: ActiveActorInfo | null,
  elapsedLabel: string
): string {
  const completed = state.tasks.filter((task) => task.status === "completed").length;
  const running = state.tasks.filter(
    (task) => task.status === "running" || task.status === "assigned"
  );
  const parts: string[] = [
    activeActor
      ? `${activeActor.roleLabel} is active (${activeActor.detail}, ${elapsedLabel}).`
      : `Session is ${state.runStatus}${state.busy ? ` (${elapsedLabel})` : ""}.`
  ];
  if (state.tasks.length > 0) {
    parts.push(
      `Tasks: ${completed}/${state.tasks.length} done${
        running.length > 0
          ? `; running: ${running.map((t) => `${t.id}(${t.role})`).join(", ")}`
          : ""
      }.`
    );
  }
  if (state.queuedPrompts.length > 0) {
    parts.push(`Queued prompts: ${state.queuedPrompts.length}.`);
  }
  const latestWorker = state.workers.find(
    (worker) => worker.status === "running" && worker.recentOutput.trim().length > 0
  );
  if (latestWorker) {
    parts.push(
      `${latestWorker.taskId} recent: ${oneLine(latestWorker.recentOutput).slice(0, 140)}`
    );
  }
  if (question && parts.length === 1 && state.tasks.length === 0) {
    parts.push(`Question: ${question}`);
  }
  return parts.join(" ");
}

function helpText(pluginRegistry?: PluginRegistry): string {
  const pluginCommands = pluginRegistry?.list("command") ?? [];
  return [
    "Commands: /new, /compact [focus], /goal [opts] <obj>, /schedule <spec> <prompt>, /steer <text>, /queue [text|clear], /btw [q], /worker [id], /planner, /status, /workers, /remember, /forget, /theme, /settings, /help, /quit",
    ...(pluginCommands.length > 0
      ? [`Plugin commands: ${pluginCommands.map((command) => `/${command.name}`).join(", ")}`]
      : []),
    "Goal & Schedule: /goal [--max N] [--verify \"<cmd>\"] <obj> (pause/resume/stop) · /schedule in|at|every|cron (list/pause/resume/run/cancel).",
    "Settings: /settings, /dashboard, /config, /agents, /runs, /plugins, /memory ([ / ] switch, Esc Chat).",
    "Busy: Enter steers (after current tool call) · Tab queues (after turn) · /btw observes without interrupting.",
    "Task Groups: Ctrl+B Sessions shows nested workers; click or /worker <id> to chat directly (/planner returns).",
    "Editing: Ctrl+A/E start/end · Ctrl+U/K kill · Ctrl+W word · Ctrl+D/H del · Ctrl+J newline.",
    "Docks & Nav: Ctrl+B sessions · Ctrl+O files · Ctrl+T terminal · Ctrl+R refresh · PgUp/PgDn scroll.",
    "Control: Ctrl+C cancels while busy (otherwise exits) · Permission dialog: ↑/↓ select, Enter confirm, Esc cancel."
  ].join("\n");
}

function buildTranscriptLines(
  transcript: TuiState["transcript"],
  wrapWidth: number,
  options: {
    foldLongOutput?: boolean;
    renderers?: readonly RendererContribution[];
  } = {}
): TranscriptLine[] {
  const lines: TranscriptLine[] = [];
  const userWidth = Math.max(12, wrapWidth - 4);
  const bodyWidth = Math.max(12, wrapWidth - 2);
  const renderers = options.renderers ?? [];

  const applyRenderers = (entry: TuiState["transcript"][number]): string => {
    if (renderers.length === 0) return entry.text;
    let text = entry.text;
    for (const renderer of renderers) {
      try {
        const input = {
          kind: entry.kind,
          text,
          ...(entry.taskId ? { taskId: entry.taskId } : {})
        };
        if (renderer.match(input)) {
          const transformed = renderer.render(input);
          if (typeof transformed === "string") {
            text = transformed;
          }
        }
      } catch {
        // Isolate renderer plugin errors so they never break transcript display.
      }
    }
    return text;
  };

  transcript.forEach((entry, entryIndex) => {
    if (entryIndex > 0) {
      lines.push({
        key: `${entry.id}:spacer`,
        kind: "spacer",
        text: ""
      });
    }
    const targetWidth = entry.kind === "user" ? userWidth : bodyWidth;
    const effectiveText = applyRenderers(entry);
    if (entry.kind === "planner" || entry.kind === "worker") {
      const rendered = renderMarkdownLines(effectiveText, {
        maxCols: targetWidth,
        foldLongOutput: options.foldLongOutput ?? true,
        isStreaming: entry.streaming === true
      });
      rendered.forEach((segment, lineIndex) => {
        lines.push({
          key: `${entry.id}:${lineIndex}`,
          kind: entry.kind,
          text: segment.text,
          spans: segment.spans,
          variant: segment.variant,
          firstLine: lineIndex === 0,
          lastLine: lineIndex === rendered.length - 1,
          softWrappedFromPrev: segment.softWrapped,
          ...(entry.streaming ? { streaming: true } : {}),
          ...(entry.taskId ? { taskId: entry.taskId } : {}),
          ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {})
        });
      });
      return;
    }
    const wrapped = wrapTextLines(effectiveText, targetWidth);
    wrapped.forEach((segment, lineIndex) => {
      lines.push({
        key: `${entry.id}:${lineIndex}`,
        kind: entry.kind,
        text: segment.text,
        firstLine: lineIndex === 0,
        lastLine: lineIndex === wrapped.length - 1,
        softWrappedFromPrev: segment.softWrapped,
        ...(entry.streaming ? { streaming: true } : {}),
        ...(entry.taskId ? { taskId: entry.taskId } : {}),
        ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {})
      });
    });
  });

  return lines;
}

export function computeComposerCaretOffset(
  prefixBeforeCursor: string,
  maxCols: number
): { colOffset: number; rowOffset: number } {
  const layout = layoutComposerLines(
    prefixBeforeCursor,
    prefixBeforeCursor.length,
    maxCols
  );
  return {
    colOffset: layout.caretCol,
    rowOffset: layout.caretRow
  };
}

function getVisibleLines(
  lines: readonly TranscriptLine[],
  viewportLines: number,
  scrollOffset: number
): readonly TranscriptLine[] {
  if (lines.length <= viewportLines) return lines;
  const end = Math.max(0, lines.length - scrollOffset);
  const start = Math.max(0, end - viewportLines);
  return lines.slice(start, end);
}

export function computeScrollbarGeometry(
  totalLines: number,
  viewportLines: number,
  scrollOffset: number,
  trackHeight: number
): { thumbTop: number; thumbSize: number; scrollable: boolean } {
  const safeTrack = Math.max(1, trackHeight);
  if (totalLines <= viewportLines || totalLines <= 0) {
    return { thumbTop: 0, thumbSize: safeTrack, scrollable: false };
  }
  const maxScroll = totalLines - viewportLines;
  const clamped = Math.max(0, Math.min(maxScroll, scrollOffset));
  const thumbSize = Math.max(
    1,
    Math.min(safeTrack, Math.round((viewportLines / totalLines) * safeTrack))
  );
  const maxThumbTop = Math.max(0, safeTrack - thumbSize);
  const ratioFromTop = (maxScroll - clamped) / maxScroll;
  const thumbTop = Math.round(ratioFromTop * maxThumbTop);
  return { thumbTop, thumbSize, scrollable: true };
}

interface WrappedLineSegment {
  readonly text: string;
  readonly softWrapped: boolean;
}

function wrapTextLines(text: string, maxCols: number): WrappedLineSegment[] {
  const limit = Math.max(8, maxCols);
  const rawLines = text.split("\n");
  const out: WrappedLineSegment[] = [];

  for (const raw of rawLines) {
    if (raw.length === 0) {
      out.push({ text: "", softWrapped: false });
      continue;
    }
    let current = "";
    let width = 0;
    let wrappedWithinRaw = false;
    for (const char of raw) {
      const charWidth = charDisplayWidth(char);
      if (width + charWidth > limit && current.length > 0) {
        out.push({ text: current, softWrapped: wrappedWithinRaw });
        current = char;
        width = charWidth;
        wrappedWithinRaw = true;
      } else {
        current += char;
        width += charWidth;
      }
    }
    if (current.length > 0) {
      out.push({ text: current, softWrapped: wrappedWithinRaw });
    }
  }

  return out.length > 0 ? out : [{ text: "", softWrapped: false }];
}

export function formatElapsed(elapsedMs: number): string {
  const clamped = Math.max(0, elapsedMs);
  if (clamped < 10_000) {
    return `${(clamped / 1_000).toFixed(1)}s`;
  }
  const totalSeconds = Math.floor(clamped / 1_000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}

export function describeActiveActor(state: TuiState): ActiveActorInfo | null {
  if (!state.busy) return null;
  const activeWorkers = state.workers.filter(
    (worker) => worker.status === "running" || worker.status === "assigned"
  );
  if (state.runStatus === "reviewing") {
    return {
      actor: "reviewer",
      roleLabel: "Reviewer",
      shortLabel: "Reviewer",
      detail: "reviewing…"
    };
  }
  if (state.runStatus === "executing" || activeWorkers.length > 0) {
    if (activeWorkers.length === 1) {
      const worker = activeWorkers[0]!;
      const taskLabel = worker.title && worker.title !== worker.taskId
        ? `${worker.title}`
        : worker.taskId;
      return {
        actor: "worker",
        roleLabel: `Worker (${worker.role})`,
        shortLabel: `Worker:${worker.role}`,
        detail: `working on ${taskLabel}…`
      };
    }
    if (activeWorkers.length > 1) {
      const roles = [...new Set(activeWorkers.map((w) => w.role))].join(", ");
      return {
        actor: "worker",
        roleLabel: `Workers (${activeWorkers.length} active)`,
        shortLabel: `${activeWorkers.length} Workers`,
        detail: `working (${roles})…`
      };
    }
    return {
      actor: "worker",
      roleLabel: "Worker",
      shortLabel: "Worker",
      detail: "starting…"
    };
  }
  const streaming = state.transcript.some((entry) => entry.streaming === true);
  if (state.runStatus === "integrating" || streaming) {
    return {
      actor: "planner",
      roleLabel: `Planner (${state.plannerHarness})`,
      shortLabel: "Planner",
      detail: "replying…"
    };
  }
  return {
    actor: "planner",
    roleLabel: `Planner (${state.plannerHarness})`,
    shortLabel: "Planner",
    detail: "thinking…"
  };
}

function transcriptLinePrefixWidth(kind: TranscriptLine["kind"]): number {
  if (kind === "spacer") return 0;
  if (kind === "user") return 3;
  return 2;
}

export function charIndexAtDisplayColumn(
  text: string,
  displayCol: number
): number {
  if (displayCol <= 0 || text.length === 0) return 0;
  let col = 0;
  let index = 0;
  for (const char of text) {
    const w = charDisplayWidth(char);
    if (col + w > displayCol) {
      return index;
    }
    col += w;
    index += char.length;
  }
  return text.length;
}

export function normalizeTranscriptSelection(
  selection: TranscriptSelection
): { start: TranscriptPoint; end: TranscriptPoint } {
  const { anchor, focus } = selection;
  if (
    anchor.lineIndex < focus.lineIndex ||
    (anchor.lineIndex === focus.lineIndex && anchor.col <= focus.col)
  ) {
    return { start: anchor, end: focus };
  }
  return { start: focus, end: anchor };
}

function selectionRangeForLine(
  lineIndex: number,
  lineLength: number,
  normalized: { start: TranscriptPoint; end: TranscriptPoint }
): { startCol: number; endCol: number } | null {
  if (lineIndex < normalized.start.lineIndex || lineIndex > normalized.end.lineIndex) {
    return null;
  }
  const startCol =
    lineIndex === normalized.start.lineIndex ? normalized.start.col : 0;
  const endCol =
    lineIndex === normalized.end.lineIndex ? normalized.end.col : lineLength;
  if (endCol <= startCol) return null;
  return { startCol, endCol };
}

export function extractSelectedTranscriptText(
  lines: readonly TranscriptLine[],
  selection: TranscriptSelection
): string {
  const { start, end } = normalizeTranscriptSelection(selection);
  if (start.lineIndex === end.lineIndex && start.col === end.col) {
    return "";
  }
  const first = Math.max(0, Math.min(lines.length - 1, start.lineIndex));
  const last = Math.max(first, Math.min(lines.length - 1, end.lineIndex));
  let output = "";
  for (let i = first; i <= last; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const from = i === start.lineIndex ? start.col : 0;
    const to = i === end.lineIndex ? end.col : line.text.length;
    const slice = line.text.slice(
      Math.max(0, Math.min(line.text.length, from)),
      Math.max(0, Math.min(line.text.length, to))
    );
    if (i > first) {
      output += line.softWrappedFromPrev ? "" : "\n";
    }
    output += slice;
  }
  return output;
}

function charDisplayWidth(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    code >= 0x1f300
  ) {
    return 2;
  }
  return 1;
}

function taskStatusPresentation(status: TuiTask["status"]): {
  icon: string;
  color: string;
} {
  switch (status) {
    case "completed":
      return { icon: "✓", color: "green" };
    case "running":
    case "assigned":
      return { icon: "◐", color: "cyan" };
    case "reviewing":
      return { icon: "◇", color: "blue" };
    case "blocked":
      return { icon: "■", color: "yellow" };
    case "failed":
      return { icon: "✗", color: "red" };
    case "cancelled":
      return { icon: "−", color: "gray" };
    case "waiting_input":
      return { icon: "?", color: "yellow" };
    case "queued":
      return { icon: "○", color: "gray" };
  }
}

function runPresentation(status: string): { icon: string; color: string } {
  switch (status) {
    case "completed":
      return { icon: "✓", color: "green" };
    case "failed":
      return { icon: "✗", color: "red" };
    case "cancelled":
      return { icon: "−", color: "yellow" };
    case "running":
    case "executing":
    case "planning":
      return { icon: "◐", color: "cyan" };
    default:
      return { icon: "○", color: "gray" };
  }
}

function runStatusColor(status: TuiState["runStatus"]): string {
  switch (status) {
    case "completed":
      return "green";
    case "failed":
      return "red";
    case "cancelled":
      return "yellow";
    case "idle":
      return "gray";
    default:
      return "cyan";
  }
}

function statusIcon(status: TuiState["runStatus"]): string {
  switch (status) {
    case "completed":
      return "✓";
    case "failed":
      return "✗";
    case "cancelled":
      return "−";
    case "idle":
      return "●";
    default:
      return "◐";
  }
}

function fallbackManagementSnapshot(
  state: TuiState
): TuiManagementSnapshot {
  return {
    configPath: "~/.ateam/config.yaml",
    plannerHarness: state.plannerHarness,
    plannerModel: "",
    workerHarness: "codex",
    workerModel: "",
    permissionPolicy: "ask",
    maxConcurrency: 4,
    agents: [],
    runs: [],
    sessions: [],
    memories: [],
    pluginRoot: "~/.ateam/plugins",
    plugins: []
  };
}

function managementUpdate(
  snapshot: TuiManagementSnapshot
): TuiManagementUpdate {
  return {
    plannerHarness: snapshot.plannerHarness,
    plannerModel: snapshot.plannerModel,
    workerHarness: snapshot.workerHarness,
    workerModel: snapshot.workerModel,
    permissionPolicy: snapshot.permissionPolicy,
    maxConcurrency: snapshot.maxConcurrency,
    ...(snapshot.theme === undefined ? {} : { theme: snapshot.theme })
  };
}

function adjustManagement(
  snapshot: TuiManagementSnapshot,
  field: ConfigField,
  delta: number
): TuiManagementSnapshot {
  switch (field) {
    case "plannerHarness":
      return {
        ...snapshot,
        plannerHarness: cycleHarness(snapshot, snapshot.plannerHarness, delta)
      };
    case "plannerModel":
    case "workerModel":
      return snapshot;
    case "workerHarness":
      return {
        ...snapshot,
        workerHarness: cycleHarness(snapshot, snapshot.workerHarness, delta)
      };
    case "permissionPolicy":
      return {
        ...snapshot,
        permissionPolicy: cycleValue(
          PERMISSION_POLICIES,
          snapshot.permissionPolicy,
          delta
        )
      };
    case "maxConcurrency":
      return {
        ...snapshot,
        maxConcurrency: Math.max(
          1,
          Math.min(32, snapshot.maxConcurrency + delta)
        )
      };
    case "theme":
      return {
        ...snapshot,
        theme: cycleValue(THEME_MODES, snapshot.theme ?? "system", delta)
      };
  }
}

function cycleHarness(
  snapshot: TuiManagementSnapshot,
  current: string,
  delta: number
): string {
  const choices = unique([
    ...snapshot.agents.map((agent) => agent.id),
    current
  ]);
  return cycleValue(choices, current, delta);
}

function cycleValue<T extends string>(
  values: ReadonlyArray<T>,
  current: T,
  delta: number
): T {
  if (values.length === 0) return current;
  const index = values.indexOf(current);
  if (index < 0) return values[0] ?? current;
  return values[wrapIndex(index + delta, values.length)] ?? current;
}

function configValue(
  snapshot: TuiManagementSnapshot,
  field: ConfigField,
  themeState?: TuiThemeState
): string {
  if (field === "plannerModel" || field === "workerModel") {
    return snapshot[field].trim().length > 0 ? snapshot[field] : "default";
  }
  if (field === "theme") {
    const mode = snapshot.theme ?? "system";
    if (themeState && themeState.mode === mode) {
      return formatThemeLabel(themeState.mode, themeState.resolved);
    }
    return mode;
  }
  return String(snapshot[field]);
}

function cycleSettingsTab(current: SettingsTab, delta: number): SettingsTab {
  const index = SETTINGS_TABS.findIndex((tab) => tab.id === current);
  return (
    SETTINGS_TABS[wrapIndex(index + delta, SETTINGS_TABS.length)]?.id ?? current
  );
}

function wrapIndex(index: number, length: number): number {
  return ((index % length) + length) % length;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

export function parseMouseEvents(input: string): MouseEvent[] {
  const events: MouseEvent[] = [];
  const sgrPattern = /\u001B\[<(\d+);(\d+);(\d+)([Mm])/g;
  for (const match of input.matchAll(sgrPattern)) {
    const button = Number(match[1]);
    const column = Number(match[2]);
    const row = Number(match[3]);
    const eventType = match[4];
    if (!Number.isInteger(button)) continue;
    const x = column - 1;
    const y = row - 1;
    if (eventType === "m") {
      if ((button & 64) === 0 && (button & 3) === 0) {
        events.push({ kind: "release", x, y });
      }
      continue;
    }
    if ((button & 64) !== 0) {
      events.push({
        kind: (button & 1) === 0 ? "wheel-up" : "wheel-down",
        x,
        y
      });
    } else if ((button & 32) !== 0 && (button & 3) === 0) {
      events.push({ kind: "drag", x, y });
    } else if ((button & 3) === 0) {
      events.push({ kind: "click", x, y });
    }
  }

  // Legacy X10 mouse wheel / button sequences: ESC [ M <cb> <cx> <cy>
  const x10Pattern = /\u001B\[M([\s\S]{3})/g;
  for (const match of input.matchAll(x10Pattern)) {
    const seq = match[1];
    if (!seq || seq.length < 3) continue;
    const cb = seq.charCodeAt(0) - 32;
    const x = seq.charCodeAt(1) - 33;
    const y = seq.charCodeAt(2) - 33;
    if ((cb & 64) !== 0) {
      events.push({
        kind: (cb & 1) === 0 ? "wheel-up" : "wheel-down",
        x,
        y
      });
    } else if ((cb & 32) !== 0 && (cb & 3) === 0) {
      events.push({ kind: "drag", x, y });
    } else if ((cb & 3) === 3) {
      events.push({ kind: "release", x, y });
    } else if ((cb & 3) === 0) {
      events.push({ kind: "click", x, y });
    }
  }

  return events;
}

export function parseMouseClicks(input: string): MouseClick[] {
  return parseMouseEvents(input)
    .filter((event) => event.kind === "click")
    .map(({ x, y }) => ({ x, y }));
}

function parseRememberArgs(
  args: readonly string[],
  cwd: string,
  sessionId: string | null
): {
  scope: TuiMemoryScope;
  scopeKey: string;
  kind: TuiMemoryKind;
  content: string;
} {
  let scope: TuiMemoryScope = "project";
  let kind: TuiMemoryKind = "fact";
  const words: string[] = [];

  for (const arg of args) {
    if (arg === "--global") {
      scope = "global";
    } else if (arg === "--session") {
      scope = "session";
    } else if (arg === "--project") {
      scope = "project";
    } else if (arg === "--pref" || arg === "--preference") {
      kind = "preference";
    } else if (arg === "--decision") {
      kind = "decision";
    } else if (arg === "--lesson") {
      kind = "lesson";
    } else {
      words.push(arg);
    }
  }

  const scopeKey =
    scope === "global"
      ? ""
      : scope === "session"
        ? (sessionId ?? cwd)
        : cwd;

  return {
    scope,
    scopeKey,
    kind,
    content: words.join(" ").trim()
  };
}
