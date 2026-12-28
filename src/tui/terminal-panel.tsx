import { Box, Text, useInput, useStdin } from "ink";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore
} from "react";
import type {
  TuiTerminalController,
  TuiTerminalSnapshot,
  TuiTerminalStatus
} from "../cli/terminal-controller.js";
import {
  WorkbenchPaneFooter,
  WorkbenchPaneHeader,
  isPointInside,
  parseWorkbenchMouseEvents,
  truncateHead,
  truncateTail
} from "./workbench-chrome.js";

export interface TerminalPanelProps {
  focused: boolean;
  height?: number;
  width?: number | `${number}%`;
  controller: TuiTerminalController;
  onFocus: () => void;
  onBlur?: () => void;
  onClose: () => void;
}

const DEFAULT_HEIGHT = 10;
const DEFAULT_WIDTH = "100%" as const;
const INPUT_AND_STATUS_ROWS = 4;
const MAX_COMMAND_CHARS = 8_192;

/**
 * A compact Codex-style terminal drawer. The panel starts its controller while
 * focused and tears down both input subscriptions and the shell when it blurs
 * or unmounts. The parent owns visibility and handles onClose.
 */
export function TerminalPanel({
  focused,
  height = DEFAULT_HEIGHT,
  width = DEFAULT_WIDTH,
  controller,
  onFocus,
  onBlur,
  onClose
}: TerminalPanelProps): React.JSX.Element {
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot
  );
  const { stdin } = useStdin();
  const panelRef = useRef<unknown>(null);
  const closeRef = useRef<unknown>(null);
  const clearRef = useRef<unknown>(null);
  const restartRef = useRef<unknown>(null);
  const scrollBottomRef = useRef<unknown>(null);
  const runRef = useRef<unknown>(null);
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [scrollOffset, setScrollOffset] = useState(0);
  const draftRef = useRef("");
  const focusCallbackRef = useRef(onFocus);
  focusCallbackRef.current = onFocus;
  const closeCallbackRef = useRef(onClose);
  closeCallbackRef.current = onClose;

  const panelHeight = Math.max(5, Math.floor(height));
  const panelWidth =
    typeof width === "number" ? Math.max(12, Math.floor(width)) : 80;
  const innerWidth = Math.max(8, panelWidth - 2);
  const outputRows = Math.max(1, panelHeight - INPUT_AND_STATUS_ROWS);
  const allOutputLines = splitOutputLines(snapshot.output);
  const maxScrollOffset = Math.max(0, allOutputLines.length - outputRows);
  const clampedScrollOffset = Math.min(scrollOffset, maxScrollOffset);
  const outputLines = visibleOutputLines(
    allOutputLines,
    outputRows,
    clampedScrollOffset,
    innerWidth
  );
  const maxScrollOffsetRef = useRef(maxScrollOffset);
  maxScrollOffsetRef.current = maxScrollOffset;

  const updateDraft = (update: (current: string) => string): void => {
    const next = update(draftRef.current);
    draftRef.current = next;
    setDraft(next);
  };

  const submitCommand = (): void => {
    const command = draftRef.current;
    updateDraft(() => "");
    setScrollOffset(0);
    if (command.trim().length === 0) {
      setNotice(null);
      return;
    }
    if (
      snapshot.status !== "running" &&
      snapshot.status !== "starting"
    ) {
      controller.start();
    }
    const accepted = controller.write(`${command}\n`);
    setNotice(accepted ? `sent: ${command}` : "Shell is not running");
  };

  const clearTerminal = (): void => {
    controller.clear();
    setScrollOffset(0);
    setNotice("Terminal cleared");
  };

  const restartTerminal = (): void => {
    controller.stop();
    controller.start();
    setScrollOffset(0);
    setNotice("Shell restarted");
  };

  const actionsRef = useRef({
    submitCommand,
    clearTerminal,
    restartTerminal
  });
  actionsRef.current = {
    submitCommand,
    clearTerminal,
    restartTerminal
  };

  useLayoutEffect(() => {
    if (!focused) return;
    focusCallbackRef.current();
  }, [focused]);

  useEffect(() => {
    if (!focused) return;
    controller.start();
    return () => {
      controller.stop();
    };
  }, [controller, focused]);

  useEffect(() => {
    const handleData = (chunk: Buffer | string): void => {
      const value = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const event of parseWorkbenchMouseEvents(value)) {
        if (event.kind === "wheel-up" || event.kind === "wheel-down") {
          if (isPointInside(panelRef.current, event)) {
            const delta = event.kind === "wheel-up" ? 3 : -3;
            setScrollOffset((current) =>
              Math.max(0, Math.min(maxScrollOffsetRef.current, current + delta))
            );
          }
          continue;
        }
        if (isPointInside(closeRef.current, event)) {
          closeCallbackRef.current();
          return;
        }
        if (isPointInside(clearRef.current, event)) {
          focusCallbackRef.current();
          actionsRef.current.clearTerminal();
          return;
        }
        if (isPointInside(restartRef.current, event)) {
          focusCallbackRef.current();
          actionsRef.current.restartTerminal();
          return;
        }
        if (isPointInside(scrollBottomRef.current, event)) {
          focusCallbackRef.current();
          setScrollOffset(0);
          return;
        }
        if (isPointInside(runRef.current, event)) {
          focusCallbackRef.current();
          actionsRef.current.submitCommand();
          return;
        }
        if (isPointInside(panelRef.current, event)) {
          focusCallbackRef.current();
          return;
        }
      }
    };
    stdin.on("data", handleData);
    return () => {
      stdin.off("data", handleData);
    };
  }, [stdin]);

  useInput(
    (input, key) => {
      if (key.ctrl) {
        const lower = input.toLowerCase();
        if (lower === "b" || lower === "o" || lower === "t") {
          return;
        }
      }
      if (key.ctrl && input.toLowerCase() === "l") {
        clearTerminal();
        return;
      }

      if (key.ctrl && input.toLowerCase() === "w") {
        onClose();
        return;
      }

      if (key.escape) {
        onBlur?.();
        return;
      }

      if (key.return) {
        submitCommand();
        return;
      }

      if (key.backspace || key.delete) {
        updateDraft((current) => current.slice(0, -1));
        return;
      }

      if (input.length > 0 && !key.ctrl && !key.meta) {
        updateDraft((current) =>
          `${current}${input.replace(/[\r\n]+/g, "")}`.slice(
            0,
            MAX_COMMAND_CHARS
          )
        );
      }
    },
    { isActive: focused }
  );

  const status = terminalStatus(snapshot);
  const statusMeta = `${status.icon} ${status.label} · ${snapshot.cwd}`;

  return (
    <Box
      ref={panelRef as React.Ref<never>}
      flexDirection="column"
      width={width}
      height={panelHeight}
      paddingX={1}
      overflow="hidden"
    >
      <WorkbenchPaneHeader
        title="Terminal"
        meta={statusMeta}
        focused={focused}
        width={innerWidth}
        actions={
          <Box>
            {clampedScrollOffset > 0 ? (
              <Box ref={scrollBottomRef as React.Ref<never>}>
                <Text color="yellow" bold>
                  {` ↑${clampedScrollOffset} ↓ `}
                </Text>
              </Box>
            ) : null}
            <Box ref={clearRef as React.Ref<never>}>
              <Text dimColor>{"Clear "}</Text>
            </Box>
            <Box ref={restartRef as React.Ref<never>}>
              <Text dimColor>{"↻ "}</Text>
            </Box>
            <Box ref={closeRef as React.Ref<never>}>
              <Text color={focused ? "cyan" : "gray"} bold>
                {" × "}
              </Text>
            </Box>
          </Box>
        }
      />

      <Box flexDirection="column" flexGrow={1} overflow="hidden">
        {outputLines.length === 0 ? (
          <Text dimColor>Interactive shell ready. Type a command below.</Text>
        ) : (
          outputLines.map((line, index) => (
            <Text key={`${index}:${line}`} wrap="truncate-end">
              {line.length === 0 ? " " : line}
            </Text>
          ))
        )}
      </Box>

      <Box justifyContent="space-between">
        <Box flexShrink={1}>
          <Text color={focused ? "cyan" : "gray"} bold>
            {"❯ "}
          </Text>
          <Text>{truncateTail(draft, Math.max(4, innerWidth - 9))}</Text>
          <Text inverse> </Text>
        </Box>
        <Box ref={runRef as React.Ref<never>} flexShrink={0}>
          <Text
            {...(draft.trim().length > 0
              ? { color: "cyan" as const, bold: true }
              : { dimColor: true as const })}
          >
            {" ⏎ Run"}
          </Text>
        </Box>
      </Box>

      <WorkbenchPaneFooter
        {...(notice?.startsWith("Shell") && !notice.includes("restarted")
          ? { color: "red" }
          : {})}
      >
        {truncateHead(
          notice ??
            `${status.detail} · Enter run · wheel scroll · Ctrl+L clear · Esc blur · Ctrl+W close`,
          innerWidth
        )}
      </WorkbenchPaneFooter>
    </Box>
  );
}

function splitOutputLines(output: string): string[] {
  if (output.length === 0) return [];
  const lines = output.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function visibleOutputLines(
  lines: readonly string[],
  limit: number,
  scrollOffset: number,
  maxWidth: number
): string[] {
  if (lines.length === 0) return [];
  const end = Math.max(0, lines.length - scrollOffset);
  const start = Math.max(0, end - limit);
  return lines.slice(start, end).map((line) => truncateHead(line, maxWidth));
}

function terminalStatus(snapshot: TuiTerminalSnapshot): {
  icon: string;
  label: string;
  color: string;
  detail: string;
} {
  const status: TuiTerminalStatus = snapshot.status;
  switch (status) {
    case "idle":
      return {
        icon: "○",
        label: "idle",
        color: "gray",
        detail: "Terminal is waiting to start"
      };
    case "starting":
      return {
        icon: "◌",
        label: "starting",
        color: "yellow",
        detail: "Starting interactive shell…"
      };
    case "running":
      return {
        icon: "●",
        label: "running",
        color: "green",
        detail: "Shell process is running"
      };
    case "exited": {
      const exit = exitDescription(snapshot);
      return {
        icon: snapshot.exitCode === 0 ? "✓" : "✗",
        label: `exited ${exit}`,
        color: snapshot.exitCode === 0 ? "gray" : "red",
        detail: `Shell exited ${exit}`
      };
    }
    case "stopped":
      return {
        icon: "■",
        label: "stopped",
        color: "gray",
        detail: "Shell process stopped"
      };
    case "error":
      return {
        icon: "✗",
        label: "error",
        color: "red",
        detail: snapshot.error ?? "Shell failed to start"
      };
  }
}

function exitDescription(snapshot: TuiTerminalSnapshot): string {
  if (snapshot.exitCode !== null) return `code ${snapshot.exitCode}`;
  if (snapshot.exitSignal !== null) return `signal ${snapshot.exitSignal}`;
  return "without a status";
}
