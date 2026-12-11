import {
  Box,
  Text,
  render,
  useApp,
  useInput,
  usePaste,
  useWindowSize
} from "ink";
import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react";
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
}

export interface RunTuiOptions {
  store: TuiStore;
  cwd: string;
  runGoal: TuiRunGoal;
  close?: () => void | Promise<void>;
}

interface ComposerState {
  draft: string;
  cursor: number;
}

const EMPTY_COMPOSER: ComposerState = { draft: "", cursor: 0 };

export function ATeamApp({
  store,
  runGoal,
  cwd,
  onExit
}: ATeamAppProps): React.JSX.Element {
  const state = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot
  );
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  const [composer, setComposer] = useState<ComposerState>(EMPTY_COMPOSER);
  const [scrollOffset, setScrollOffset] = useState(0);
  const composerRef = useRef(composer);
  const quittingRef = useRef(false);

  const transcriptLimit = Math.max(4, Math.min(16, rows - 18));
  const visibleTranscript = useMemo(
    () => getVisibleTranscript(state.transcript, transcriptLimit, scrollOffset),
    [state.transcript, transcriptLimit, scrollOffset]
  );
  const hiddenOlder = state.transcript.length > visibleTranscript.length + scrollOffset;
  const hiddenNewer = scrollOffset > 0;
  const displayCwd = cwd ?? state.cwd;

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
        executeSlashCommand(goal, state, store, quit);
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
    [quit, runGoal, state, store, updateComposer]
  );

  usePaste(
    (text) => {
      if (state.permissionModal) return;
      updateComposer((current) => {
        const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        return insertText(current, normalized);
      });
    },
    { isActive: state.permissionModal === null }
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

    if (key.ctrl && input.toLowerCase() === "c") {
      if (state.busy) {
        store.cancelActiveRun();
      } else {
        quit();
      }
      return;
    }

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

  return (
    <Box flexDirection="column" width="100%" paddingX={1}>
      <Header
        state={state}
        cwd={displayCwd}
        statusColor={statusColor}
        busyLabel={busyLabel}
      />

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
        <Box
          flexGrow={1}
          width={wide ? "50%" : "100%"}
          flexDirection="column"
          borderStyle="round"
          borderColor="gray"
          paddingX={1}
        >
          <Text bold color="cyan">
            Task graph
          </Text>
          {state.tasks.length === 0 ? (
            <Text dimColor>No plan yet.</Text>
          ) : (
            state.tasks.map((task) => <TaskRow key={task.id} task={task} />)
          )}
        </Box>
        <Box
          flexGrow={1}
          width={wide ? "50%" : "100%"}
          flexDirection="column"
          borderStyle="round"
          borderColor="gray"
          paddingX={1}
          marginLeft={wide ? 1 : 0}
          marginTop={wide ? 0 : 1}
        >
          <Text bold color="cyan">
            Workers
          </Text>
          {state.workers.length === 0 ? (
            <Text dimColor>Workers appear here after planning.</Text>
          ) : (
            state.workers.map((worker) => (
              <WorkerRow key={worker.taskId} worker={worker} />
            ))
          )}
        </Box>
      </Box>

      {state.permissionModal ? (
        <PermissionModal state={state.permissionModal} />
      ) : null}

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
          Enter send · Ctrl+J newline · Ctrl+C {state.busy ? "cancel" : "quit"} ·
          PgUp/PgDn scroll · /help
        </Text>
      </Box>

      <Box justifyContent="space-between" marginTop={0}>
        <Text dimColor>
          {state.busy
            ? "Planner is coordinating the team. Cancel with Ctrl+C."
            : "Planner ready. Workers are managed automatically."}
        </Text>
        <Text dimColor>{columns > 0 ? `${columns} cols` : ""}</Text>
      </Box>
    </Box>
  );
}

export const TuiApp = ATeamApp;

export async function runTui(options: RunTuiOptions): Promise<void> {
  const { store, cwd, runGoal, close } = options;
  const instance = render(<ATeamApp store={store} cwd={cwd} runGoal={runGoal} />, {
    exitOnCtrlC: false,
    patchConsole: true
  });

  try {
    await instance.waitUntilExit();
  } finally {
    store.cancelActiveRun("TUI closed");
    try {
      if (close) await close();
    } finally {
      instance.unmount();
    }
  }
}

function Header({
  state,
  cwd,
  statusColor,
  busyLabel
}: {
  state: TuiState;
  cwd: string;
  statusColor: string;
  busyLabel: string;
}): React.JSX.Element {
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
            ATeam
          </Text>
          <Text dimColor> · planner-worker orchestration</Text>
        </Box>
        <Text color={statusColor} bold>
          {statusIcon(state.runStatus)} {state.runStatus} · {busyLabel}
        </Text>
      </Box>
      <Text dimColor wrap="truncate-middle">
        cwd: {cwd}
      </Text>
      <Text dimColor>
        planner: <Text color="white">{state.plannerHarness}</Text> · protocol:{" "}
        <Text color="white">{state.protocolVersion}</Text>
        {state.runId ? ` · run: ${state.runId}` : ""}
      </Text>
    </Box>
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
  const title = state.request.toolCall.title ?? state.request.toolCall.name ?? "Tool request";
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
  quit: () => void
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
    "Enter sends the goal to the planner.",
    "Ctrl+J inserts a newline.",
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
