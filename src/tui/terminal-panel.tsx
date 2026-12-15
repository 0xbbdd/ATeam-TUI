import { Box, Text, measureElement, useInput, useStdin } from "ink";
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
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const draftRef = useRef("");
  const focusCallbackRef = useRef(onFocus);
  focusCallbackRef.current = onFocus;
  const closeCallbackRef = useRef(onClose);
  closeCallbackRef.current = onClose;

  const updateDraft = (update: (current: string) => string): void => {
    const next = update(draftRef.current);
    draftRef.current = next;
    setDraft(next);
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
      for (const click of parseMouseClicks(value)) {
        if (isClickInside(closeRef.current, click)) {
          closeCallbackRef.current();
          return;
        }
        if (isClickInside(panelRef.current, click)) {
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
      if (input.startsWith("\u001B[<")) return;
      if (key.ctrl) {
        const lower = input.toLowerCase();
        if (lower === "b" || lower === "o" || lower === "t") {
          return;
        }
      }
      if (key.ctrl && input.toLowerCase() === "l") {
        controller.clear();
        setNotice("Terminal cleared");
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
        const command = draftRef.current;
        updateDraft(() => "");
        if (command.trim().length === 0) {
          setNotice(null);
          return;
        }
        const accepted = controller.write(`${command}\n`);
        setNotice(accepted ? `sent: ${command}` : "Shell is not running");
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

  const panelHeight = Math.max(5, Math.floor(height));
  const panelWidth =
    typeof width === "number" ? Math.max(12, Math.floor(width)) : 80;
  const innerWidth = Math.max(8, panelWidth - 2);
  const outputRows = Math.max(1, panelHeight - INPUT_AND_STATUS_ROWS);
  const outputLines = visibleOutputLines(
    snapshot.output,
    outputRows,
    innerWidth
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
          <Box ref={closeRef as React.Ref<never>}>
            <Text color={focused ? "cyan" : "gray"} bold>
              {" × "}
            </Text>
            <Text dimColor>Ctrl+W</Text>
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

      <Box>
        <Text color={focused ? "cyan" : "gray"} bold>
          {"❯ "}
        </Text>
        <Text>{truncateTail(draft, Math.max(4, innerWidth - 2))}</Text>
        <Text inverse> </Text>
      </Box>

      <WorkbenchPaneFooter
        {...(notice?.startsWith("Shell") ? { color: "red" } : {})}
      >
        {truncateHead(
          notice ??
            `${status.detail} · Enter run · Ctrl+L clear · Esc blur · Ctrl+W close`,
          innerWidth
        )}
      </WorkbenchPaneFooter>
    </Box>
  );
}

function visibleOutputLines(
  output: string,
  limit: number,
  maxWidth: number
): string[] {
  if (output.length === 0) return [];
  const lines = output.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.slice(-limit).map((line) => truncateTail(line, maxWidth));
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

interface TerminalMouseClick {
  x: number;
  y: number;
}

function parseMouseClicks(input: string): TerminalMouseClick[] {
  const clicks: TerminalMouseClick[] = [];
  const pattern = /\u001B\[<(\d+);(\d+);(\d+)([Mm])/g;
  for (const match of input.matchAll(pattern)) {
    const button = Number(match[1]);
    if (
      match[4] === "M" &&
      Number.isInteger(button) &&
      (button & 64) === 0 &&
      (button & 3) === 0
    ) {
      clicks.push({ x: Number(match[2]) - 1, y: Number(match[3]) - 1 });
    }
  }
  return clicks;
}

function isClickInside(element: unknown, click: TerminalMouseClick): boolean {
  if (!element) return false;
  try {
    const metrics = measureElement(element as never);
    if (metrics.width <= 0 || metrics.height <= 0) return false;
    return (
      click.x >= metrics.x &&
      click.x < metrics.x + metrics.width &&
      click.y >= metrics.y &&
      click.y < metrics.y + metrics.height
    );
  } catch {
    return false;
  }
}
