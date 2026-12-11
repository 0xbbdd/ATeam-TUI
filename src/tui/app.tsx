import {
  Box,
  Text,
  measureElement,
  render,
  useApp,
  useInput,
  usePaste,
  useStdin,
  useWindowSize
} from "ink";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from "react";
import type {
  TuiAgentStatus,
  TuiManagementController,
  TuiManagementSnapshot,
  TuiManagementUpdate,
  TuiPermissionPolicy,
  TuiRunSummary,
  TuiTab
} from "./management.js";
import type { TuiState, TuiStore, TuiTask, TuiWorker } from "./store.js";

export interface TuiRunResult {
  status: "completed" | "failed" | "cancelled";
  summary: string;
}

export type TuiRunGoal = (
  goal: string,
  signal: AbortSignal
) => Promise<TuiRunResult>;

export interface ATeamAppProps {
  store: TuiStore;
  runGoal: TuiRunGoal;
  cwd?: string;
  onExit?: () => void;
  managementController?: TuiManagementController;
}

export interface RunTuiOptions {
  store: TuiStore;
  cwd: string;
  runGoal: TuiRunGoal;
  close?: () => void | Promise<void>;
  managementController?: TuiManagementController;
}

interface ComposerState {
  draft: string;
  cursor: number;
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

const EMPTY_COMPOSER: ComposerState = { draft: "", cursor: 0 };
const EMPTY_SAVE_STATE: SaveState = { status: "idle", message: "" };
const EMPTY_REFRESH_STATE: RefreshState = { status: "idle", message: "" };
const EMPTY_INSTALL_STATE: InstallState = { status: "idle", message: "" };

const TABS: ReadonlyArray<{ id: TuiTab; label: string; short: string }> = [
  { id: "dashboard", label: "Dashboard", short: "Dash" },
  { id: "chat", label: "Chat", short: "Chat" },
  { id: "config", label: "Config", short: "Config" },
  { id: "agents", label: "Agents", short: "Agents" },
  { id: "runs", label: "Runs", short: "Runs" }
];

const CONFIG_FIELDS: ReadonlyArray<{ key: ConfigField; label: string }> = [
  { key: "plannerHarness", label: "Planner harness" },
  { key: "plannerModel", label: "Planner model" },
  { key: "workerHarness", label: "Worker harness" },
  { key: "workerModel", label: "Worker model" },
  { key: "permissionPolicy", label: "Permission policy" },
  { key: "maxConcurrency", label: "Max concurrency" }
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
  managementController
}: ATeamAppProps): React.JSX.Element {
  const state = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot
  );
  const { exit } = useApp();
  const { stdin } = useStdin();
  const { columns, rows } = useWindowSize();
  const clickRegistrations = useRef(new Map<string, ClickRegistration>());
  const displayCwd = cwd ?? state.cwd;
  const [activeTab, setActiveTab] = useState<TuiTab>("dashboard");
  const [management, setManagement] = useState<TuiManagementSnapshot>(() =>
    fallbackManagementSnapshot(store.getSnapshot())
  );
  const [selectedConfigField, setSelectedConfigField] = useState(0);
  const [saveState, setSaveState] = useState<SaveState>(EMPTY_SAVE_STATE);
  const [refreshState, setRefreshState] =
    useState<RefreshState>(EMPTY_REFRESH_STATE);
  const [installState, setInstallState] =
    useState<InstallState>(EMPTY_INSTALL_STATE);
  const [selectedAgentIndex, setSelectedAgentIndex] = useState(0);
  const [configDirty, setConfigDirty] = useState(false);
  const [editingModelField, setEditingModelField] = useState<
    "plannerModel" | "workerModel" | null
  >(null);
  const [modelDraft, setModelDraft] = useState("");
  const [composer, setComposer] = useState<ComposerState>(EMPTY_COMPOSER);
  const [scrollOffset, setScrollOffset] = useState(0);
  const composerRef = useRef(composer);
  const quittingRef = useRef(false);
  const mountedRef = useRef(true);
  const previousBusyRef = useRef(state.busy);

  const registerClick = useCallback<RegisterClick>(
    (id, ref, onClick) => {
      clickRegistrations.current.set(id, { ref, onClick });
      return () => {
        clickRegistrations.current.delete(id);
      };
    },
    []
  );

  useEffect(() => {
    const handleData = (chunk: Buffer | string): void => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const click of parseMouseClicks(text)) {
        for (const registration of clickRegistrations.current.values()) {
          const element = registration.ref.current;
          if (!element) continue;
          const metrics = measureElement(element as never);
          if (
            click.x >= metrics.x &&
            click.x < metrics.x + metrics.width &&
            click.y >= metrics.y &&
            click.y < metrics.y + metrics.height
          ) {
            registration.onClick();
            break;
          }
        }
      }
    };
    stdin.on("data", handleData);
    return () => {
      stdin.off("data", handleData);
    };
  }, [stdin]);

  const transcriptLimit = Math.max(4, Math.min(16, rows - 20));
  const visibleTranscript = useMemo(
    () => getVisibleTranscript(state.transcript, transcriptLimit, scrollOffset),
    [state.transcript, transcriptLimit, scrollOffset]
  );
  const hiddenOlder =
    state.transcript.length > visibleTranscript.length + scrollOffset;
  const hiddenNewer = scrollOffset > 0;

  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    []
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

  useEffect(() => {
    if (previousBusyRef.current && !state.busy) {
      void refreshManagement();
    }
    previousBusyRef.current = state.busy;
  }, [refreshManagement, state.busy]);

  const switchTab = useCallback((tab: TuiTab): void => {
    setActiveTab(tab);
    if (tab !== "chat") setScrollOffset(0);
  }, []);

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
    store.cancelActiveRun("Exiting ATeam");
    onExit?.();
    exit();
  }, [exit, onExit, store]);

  const submit = useCallback(
    (raw: string): void => {
      const goal = raw.trim();
      updateComposer(() => EMPTY_COMPOSER);
      if (goal.length === 0) return;

      if (goal.startsWith("/")) {
        executeSlashCommand(goal, state, store, quit, switchTab);
        return;
      }
      if (state.busy) {
        store.addSystemMessage(
          "Planner is busy. Press Ctrl+C to cancel the current run."
        );
        return;
      }

      const controller = store.beginUserTurn(goal);
      void runGoal(goal, controller.signal)
        .then((result) => {
          store.completeRun(result.summary, result.status);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) {
            store.completeRun("Run cancelled.", "cancelled");
            return;
          }
          store.failRun(error);
        });
    },
    [quit, runGoal, state, store, switchTab, updateComposer]
  );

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

  usePaste(
    (text) => {
      if (activeTab !== "chat" || state.permissionModal) return;
      updateComposer((current) => {
        const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        return insertText(current, normalized);
      });
    },
    { isActive: activeTab === "chat" && state.permissionModal === null }
  );

  useInput((input, key) => {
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

    // Ctrl+C is reserved for cancellation/exit. In legacy terminals Ctrl+1
    // and Ctrl+3 can be indistinguishable from Ctrl+A/C, so numbered tab
    // shortcuts are recognized when the terminal reports them distinctly
    // (for example, through the Kitty keyboard protocol).
    if (key.ctrl && input.toLowerCase() === "c") {
      if (state.busy) {
        store.cancelActiveRun();
      } else {
        quit();
      }
      return;
    }

    const canUseQuitShortcut =
      activeTab !== "chat" || composerRef.current.draft.length === 0;
    if (canUseQuitShortcut && (key.escape || input === "q")) {
      quit();
      return;
    }

    const canSwitchWithBracket =
      activeTab !== "chat" || composerRef.current.draft.length === 0;
    if (canSwitchWithBracket && input === "[") {
      switchTab(cycleTab(activeTab, -1));
      return;
    }
    if (canSwitchWithBracket && input === "]") {
      switchTab(cycleTab(activeTab, 1));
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
      updateComposer((current) => insertText(current, "\n"));
      return;
    }

    if (key.pageUp) {
      setScrollOffset((offset) =>
        Math.min(
          Math.max(0, state.transcript.length - transcriptLimit),
          offset + transcriptLimit
        )
      );
      return;
    }
    if (key.pageDown) {
      setScrollOffset((offset) => Math.max(0, offset - transcriptLimit));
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
      updateComposer((current) => deleteText(current, key.backspace));
      return;
    }

    if (key.leftArrow) {
      updateComposer((current) => ({
        ...current,
        cursor: Math.max(0, current.cursor - 1)
      }));
      return;
    }
    if (key.rightArrow) {
      updateComposer((current) => ({
        ...current,
        cursor: Math.min(current.draft.length, current.cursor + 1)
      }));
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
      updateComposer((current) => insertText(current, input));
    }
  });

  const wide = columns >= 100;
  const statusColor = runStatusColor(state.runStatus);
  const busyLabel = state.busy ? "working" : "ready";

  const terminalHeight = process.stdout.isTTY ? Math.max(1, rows) : undefined;
  return (
    <Box
      flexDirection="column"
      width="100%"
      {...(terminalHeight === undefined ? {} : { height: terminalHeight })}
      paddingX={1}
    >
      <Header
        state={state}
        snapshot={management}
        cwd={displayCwd}
        columns={columns}
        activeTab={activeTab}
        statusColor={statusColor}
        busyLabel={busyLabel}
        registerClick={registerClick}
        onSwitchTab={switchTab}
      />

      {activeTab === "dashboard" ? (
        <DashboardPage snapshot={management} wide={wide} />
      ) : null}
      {activeTab === "chat" ? (
        <ChatPage
          state={state}
          composer={composer}
          visibleTranscript={visibleTranscript}
          hiddenOlder={hiddenOlder}
          hiddenNewer={hiddenNewer}
          wide={wide}
        />
      ) : null}
      {activeTab === "config" ? (
        <ConfigPage
          snapshot={management}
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

      {state.permissionModal ? (
        <PermissionModal state={state.permissionModal} />
      ) : null}

      <Footer
        activeTab={activeTab}
        state={state}
        columns={columns}
        refreshState={refreshState}
        registerClick={registerClick}
        onQuit={quit}
      />
    </Box>
  );
}

export const TuiApp = ATeamApp;

export async function runTui(options: RunTuiOptions): Promise<void> {
  const { store, cwd, runGoal, close, managementController } = options;
  const useFullscreen = process.stdout.isTTY === true;
  if (useFullscreen) {
    process.stdout.write("\u001B[?1049h\u001B[?25l\u001B[?1000h\u001B[?1006h\u001B[H\u001B[2J\u001B[3J");
  }

  const instance = render(
    <ATeamApp
      store={store}
      cwd={cwd}
      runGoal={runGoal}
      {...(managementController ? { managementController } : {})}
    />,
    {
      exitOnCtrlC: false,
      patchConsole: true
    }
  );

  try {
    await instance.waitUntilExit();
  } finally {
    store.cancelActiveRun("TUI closed");
    try {
      if (close) await close();
    } finally {
      instance.unmount();
      if (useFullscreen) {
        process.stdout.write("\u001B[?1000l\u001B[?1006l\u001B[?25h\u001B[?1049l");
      }
    }
  }
}

function Header({
  state,
  snapshot,
  cwd,
  columns,
  activeTab,
  statusColor,
  busyLabel,
  registerClick,
  onSwitchTab
}: {
  state: TuiState;
  snapshot: TuiManagementSnapshot;
  cwd: string;
  columns: number;
  activeTab: TuiTab;
  statusColor: string;
  busyLabel: string;
  registerClick: RegisterClick;
  onSwitchTab: (tab: TuiTab) => void;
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
          <Text bold color="cyan">
            ATeam-TUI
          </Text>
          <Text dimColor>
            {wide ? " · unified agent team workbench" : ` · ${activeTab}`}
          </Text>
        </Box>
        <Text color={statusColor} bold>
          {statusIcon(state.runStatus)} {state.runStatus} · {busyLabel}
        </Text>
      </Box>

      <Box marginTop={1}>
        {TABS.map((tab) => {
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
                  ? { color: "black", backgroundColor: "cyan" }
                  : { dimColor: true })}
                bold={selected}
              >
                {` ${label} `}
              </Text>
            </Clickable>
          );
        })}
      </Box>

      <Box justifyContent="space-between">
        <Text dimColor wrap="truncate-middle">
          cwd: {cwd} · planner:{" "}
          <Text color="white">{snapshot.plannerHarness}</Text> · worker:{" "}
          <Text color="white">{snapshot.workerHarness}</Text>
        </Text>
        <Text dimColor>[ / ] switch · q quit · Ctrl+R refresh</Text>
      </Box>
    </Box>
  );
}

function DashboardPage({
  snapshot,
  wide
}: {
  snapshot: TuiManagementSnapshot;
  wide: boolean;
}): React.JSX.Element {
  const installed = snapshot.agents.filter((agent) => agent.installed).length;
  const unavailable = snapshot.agents.length - installed;
  const recentRuns = snapshot.runs.slice(0, 5);

  return (
    <Box flexDirection="column" marginTop={1}>
      <Box flexDirection={wide ? "row" : "column"}>
        <Panel title="Configuration" width={wide ? "50%" : "100%"}>
          <Text wrap="truncate-middle">
            <Text dimColor>file </Text>
            <Text color="white">{snapshot.configPath}</Text>
          </Text>
          <Text>
            <Text dimColor>planner </Text>
            <Text color="cyan">{snapshot.plannerHarness}</Text>
            <Text dimColor> · worker </Text>
            <Text color="magenta">{snapshot.workerHarness}</Text>
          </Text>
          <Text>
            <Text dimColor>permissions </Text>
            {snapshot.permissionPolicy}
            <Text dimColor> · concurrency </Text>
            {snapshot.maxConcurrency}
          </Text>
        </Panel>

        <Panel
          title="Team health"
          width={wide ? "50%" : "100%"}
          marginLeft={wide ? 1 : 0}
          marginTop={wide ? 0 : 1}
        >
          <Text>
            <Text color={unavailable === 0 ? "green" : "yellow"}>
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

      <Panel title="Recent runs" marginTop={1}>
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
  composer,
  visibleTranscript,
  hiddenOlder,
  hiddenNewer,
  wide
}: {
  state: TuiState;
  composer: ComposerState;
  visibleTranscript: TuiState["transcript"];
  hiddenOlder: boolean;
  hiddenNewer: boolean;
  wide: boolean;
}): React.JSX.Element {
  return (
    <Box flexDirection="column">
      <Box
        marginTop={1}
        flexDirection="column"
        borderStyle="round"
        borderColor="gray"
        paddingX={1}
      >
        <Box justifyContent="space-between">
          <Text bold color="cyan">
            Conversation
          </Text>
          <Text dimColor>
            {hiddenOlder ? "PgUp older" : "latest"}
            {hiddenNewer ? " · PgDn newer" : ""}
          </Text>
        </Box>
        {visibleTranscript.length === 0 ? (
          <Text dimColor>
            Ask the planner for a goal. Only the planner is addressable.
          </Text>
        ) : (
          visibleTranscript.map((entry) => (
            <TranscriptRow key={entry.id} entry={entry} />
          ))
        )}
      </Box>

      <Box flexDirection={wide ? "row" : "column"} marginTop={1}>
        <Panel title="Task graph" width={wide ? "50%" : "100%"}>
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

      <Box
        marginTop={1}
        flexDirection="column"
        borderStyle="round"
        borderColor={state.busy ? "yellow" : "cyan"}
        paddingX={1}
      >
        <Box>
          <Text bold color={state.busy ? "yellow" : "cyan"}>
            planner ›{" "}
          </Text>
          <ComposerView composer={composer} />
        </Box>
        <Text dimColor wrap="truncate-end">
          Enter send · Ctrl+J newline · Ctrl+C{" "}
          {state.busy ? "cancel" : "quit"} · PgUp/PgDn scroll · /help
        </Text>
      </Box>
    </Box>
  );
}

function ConfigPage({
  snapshot,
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
  selectedIndex: number;
  saveState: SaveState;
  dirty: boolean;
  hasController: boolean;
  registerClick: RegisterClick;
  onSave: () => void;
  editingModelField: "plannerModel" | "workerModel" | null;
  modelDraft: string;
}): React.JSX.Element {
  return (
    <Box
      marginTop={1}
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
      paddingX={1}
    >
      <Box justifyContent="space-between">
        <Text bold color="cyan">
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
              {...(selected ? { color: "cyan" } : {})}
              wrap="truncate-middle"
            >
              {selected ? "›" : " "} {field.label.padEnd(20)}
              <Text dimColor>◂ </Text>
              <Text bold>
                {field.key === editingModelField
                  ? `${modelDraft}█`
                  : configValue(snapshot, field.key)}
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
        <Text color={ready === agents.length ? "green" : "yellow"}>
          {ready}/{agents.length} ready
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

function Footer({
  activeTab,
  state,
  columns,
  refreshState,
  registerClick,
  onQuit
}: {
  activeTab: TuiTab;
  state: TuiState;
  columns: number;
  refreshState: RefreshState;
  registerClick: RegisterClick;
  onQuit: () => void;
}): React.JSX.Element {
  let hint: string;
  switch (activeTab) {
    case "chat":
      hint = state.busy
        ? "Planner is coordinating the team · Ctrl+C cancel · [ / ] switch · q quit"
        : "Planner ready · Ctrl+J newline · PgUp/PgDn scroll · [ / ] switch · q quit";
      break;
    case "config":
      hint = "↑/↓ fields · ←/→ values · Ctrl+S save · [ / ] switch · q quit";
      break;
    default:
      hint = activeTab === "agents"
        ? "↑/↓ select · i install · u update · I install all · [ / ] switch · q quit"
        : "Ctrl+R refresh · [ / ] switch · Esc/q quit";
  }

  return (
    <Box justifyContent="space-between" marginTop={1}>
      <Text color={refreshState.status === "error" ? "red" : "gray"}>
        {refreshState.message || hint}
      </Text>
      <Box>
        <Text dimColor>{columns > 0 ? `${columns} cols · ` : ""}</Text>
        <Clickable id="footer-quit" registerClick={registerClick} onClick={onQuit}>
          <Text color="black" backgroundColor="red" bold>
            {" Quit "}
          </Text>
        </Clickable>
      </Box>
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
  useEffect(() => registerClick(id, ref, onClick), [id, onClick, registerClick]);
  return <Box ref={ref as React.Ref<never>}>{children}</Box>;
}

function Panel({
  title,
  children,
  width = "100%",
  marginLeft = 0,
  marginTop = 0
}: {
  title: string;
  children: React.ReactNode;
  width?: number | `${number}%`;
  marginLeft?: number;
  marginTop?: number;
}): React.JSX.Element {
  return (
    <Box
      width={width}
      marginLeft={marginLeft}
      marginTop={marginTop}
      flexDirection="column"
      borderStyle="round"
      borderColor="gray"
      paddingX={1}
    >
      <Text bold color="cyan">
        {title}
      </Text>
      {children}
    </Box>
  );
}

function AgentRow({
  agent,
  selected
}: {
  agent: TuiAgentStatus;
  selected: boolean;
}): React.JSX.Element {
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text wrap="truncate-middle">
        {selected ? <Text color="cyan">› </Text> : "  "}
        <Text color={agent.installed ? "green" : "red"}>
          {agent.installed ? "✓" : "✗"}
        </Text>{" "}
        <Text bold {...(selected ? { color: "cyan" } : {})}>
          {agent.id}
        </Text>{" "}
        <Text dimColor>
          {agent.name} · {agent.protocol}
          {agent.installable ? " · installable" : ""}
        </Text>
      </Text>
      <Text dimColor wrap="truncate-middle">
        {agent.command}
      </Text>
      {agent.installCommand ? (
        <Text dimColor wrap="truncate-middle">
          install: {agent.installCommand}
        </Text>
      ) : null}
      {agent.updateCommand ? (
        <Text dimColor wrap="truncate-middle">
          update: {agent.updateCommand}
        </Text>
      ) : null}
      {agent.error ? (
        <Text color="red" wrap="truncate-middle">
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

function TranscriptRow({
  entry
}: {
  entry: TuiState["transcript"][number];
}): React.JSX.Element {
  const presentation = transcriptPresentation(entry.kind);
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={presentation.color} bold>
        {presentation.label}
        {entry.taskId ? ` · ${entry.taskId}` : ""}
      </Text>
      <Text wrap="wrap">{entry.text}</Text>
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
  composer
}: {
  composer: ComposerState;
}): React.JSX.Element {
  if (composer.draft.length === 0) {
    return (
      <Text dimColor>
        Describe a goal… <Text inverse> </Text>
      </Text>
    );
  }

  const before = composer.draft.slice(0, composer.cursor);
  const after = composer.draft.slice(composer.cursor);
  return (
    <Text wrap="wrap">
      {before}
      <Text inverse> </Text>
      {after}
    </Text>
  );
}

function executeSlashCommand(
  commandLine: string,
  state: TuiState,
  store: TuiStore,
  quit: () => void,
  switchTab: (tab: TuiTab) => void
): void {
  const [command = "", ...args] = commandLine.trim().split(/\s+/);
  switch (command.toLowerCase()) {
    case "/new":
      store.resetConversation();
      store.addSystemMessage("Started a new conversation.");
      return;
    case "/status":
      store.addSystemMessage(statusText(state));
      return;
    case "/workers":
      store.addSystemMessage(workersText(state));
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
    case "/help":
      store.addSystemMessage(helpText());
      return;
    case "/quit":
    case "/exit":
      quit();
      return;
    default:
      store.addSystemMessage(
        `Unknown command: ${command}${args.length > 0 ? ` ${args.join(" ")}` : ""}. Type /help for commands.`
      );
  }
}

function statusText(state: TuiState): string {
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
    `Tasks: ${completed}/${state.tasks.length} completed, ${running} running, ${failed} failed`,
    `Workers: ${state.workers.length}`,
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

function helpText(): string {
  return [
    "Commands: /new, /status, /workers, /help, /quit",
    "Navigate: /dashboard, /chat, /config, /agents, /runs",
    "Tabs: Ctrl+1..5, Tab, Shift+Tab.",
    "Enter sends the goal to the planner.",
    "Ctrl+J inserts a newline.",
    "Ctrl+R refreshes management data.",
    "Ctrl+C cancels while busy; otherwise it exits.",
    "PageUp/PageDown scrolls the conversation.",
    "Permission dialog: ↑/↓ select, Enter confirm, Esc cancel."
  ].join("\n");
}

function getVisibleTranscript(
  transcript: TuiState["transcript"],
  limit: number,
  offset: number
): TuiState["transcript"] {
  const end = Math.max(0, transcript.length - offset);
  const start = Math.max(0, end - limit);
  return transcript.slice(start, end);
}

function transcriptPresentation(kind: TuiState["transcript"][number]["kind"]): {
  label: string;
  color: string;
} {
  switch (kind) {
    case "user":
      return { label: "you", color: "white" };
    case "planner":
      return { label: "planner", color: "cyan" };
    case "worker":
      return { label: "worker", color: "magenta" };
    case "system":
      return { label: "system", color: "yellow" };
    case "error":
      return { label: "error", color: "red" };
  }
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
    runs: []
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
    maxConcurrency: snapshot.maxConcurrency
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
  field: ConfigField
): string {
  if (field === "plannerModel" || field === "workerModel") {
    return snapshot[field].trim().length > 0 ? snapshot[field] : "default";
  }
  return String(snapshot[field]);
}

function cycleTab(current: TuiTab, delta: number): TuiTab {
  const index = TABS.findIndex((tab) => tab.id === current);
  return TABS[wrapIndex(index + delta, TABS.length)]?.id ?? current;
}

function wrapIndex(index: number, length: number): number {
  return ((index % length) + length) % length;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function insertText(current: ComposerState, text: string): ComposerState {
  return {
    draft:
      current.draft.slice(0, current.cursor) +
      text +
      current.draft.slice(current.cursor),
    cursor: current.cursor + text.length
  };
}

function deleteText(current: ComposerState, backspace: boolean): ComposerState {
  if (current.cursor === 0 && backspace) return current;
  if (current.cursor === current.draft.length && !backspace) return current;
  const from = backspace ? current.cursor - 1 : current.cursor;
  const to = backspace ? current.cursor : current.cursor + 1;
  return {
    draft: current.draft.slice(0, from) + current.draft.slice(to),
    cursor: backspace ? current.cursor - 1 : current.cursor
  };
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

export function parseMouseClicks(input: string): MouseClick[] {
  const clicks: MouseClick[] = [];
  const pattern = /\u001B\[<(\d+);(\d+);(\d+)([Mm])/g;
  for (const match of input.matchAll(pattern)) {
    const button = Number(match[1]);
    const column = Number(match[2]);
    const row = Number(match[3]);
    const eventType = match[4];
    if (eventType === "M" && Number.isInteger(button) && (button & 3) === 0) {
      clicks.push({ x: column - 1, y: row - 1 });
    }
  }
  return clicks;
}
