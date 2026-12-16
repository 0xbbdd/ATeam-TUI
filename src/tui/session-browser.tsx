import { Box, Text, useInput, useStdin } from "ink";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { TuiRunSummary } from "./management.js";
import {
  WorkbenchPaneFooter,
  WorkbenchPaneHeader,
  getElementBounds,
  isPointInside,
  parseWorkbenchMouseEvents,
  truncateHead
} from "./workbench-chrome.js";

export type { TuiRunSummary } from "./management.js";

export interface SessionBrowserProps {
  runs: readonly TuiRunSummary[];
  activeRunId?: string | null;
  focused: boolean;
  height?: number;
  width?: number;
  onOpenRun: (run: TuiRunSummary) => void;
  onFocus: () => void;
  onClose: () => void;
  onRefresh?: () => void;
  onBlur?: () => void;
  onNewSession?: () => void;
  onDeleteSession?: (run: TuiRunSummary) => void;
}

export interface RunStatusPresentation {
  icon: string;
  label: string;
  color: string;
}

/**
 * Compact, deterministic time label for a session row. Relative labels are
 * used for recent runs and month/day labels for older runs.
 */
export function formatRunTime(
  createdAt: string,
  now: Date = new Date()
): string {
  const timestamp = Date.parse(createdAt);
  if (!Number.isFinite(timestamp)) return "--";

  const elapsedMs = Math.max(0, now.getTime() - timestamp);
  const elapsedMinutes = Math.floor(elapsedMs / 60_000);
  if (elapsedMinutes < 1) return "now";
  if (elapsedMinutes < 60) return `${elapsedMinutes}m`;

  const elapsedHours = Math.floor(elapsedMinutes / 60);
  if (elapsedHours < 24) return `${elapsedHours}h`;

  const elapsedDays = Math.floor(elapsedHours / 24);
  if (elapsedDays < 7) return `${elapsedDays}d`;

  const date = new Date(timestamp);
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${month}-${day}`;
}

export function runStatusPresentation(status: string): RunStatusPresentation {
  switch (status.toLowerCase()) {
    case "completed":
      return { icon: "✓", label: "completed", color: "green" };
    case "failed":
      return { icon: "✗", label: "failed", color: "red" };
    case "cancelled":
    case "canceled":
      return { icon: "−", label: "cancelled", color: "yellow" };
    case "running":
    case "executing":
    case "planning":
      return { icon: "◐", label: status.toLowerCase(), color: "cyan" };
    default:
      return { icon: "○", label: status.toLowerCase() || "unknown", color: "gray" };
  }
}

export function truncateText(
  value: string,
  maxWidth: number,
  position: "end" | "middle" = "end"
): string {
  if (maxWidth <= 0) return "";
  if (value.length <= maxWidth) return value;
  if (maxWidth === 1) return "…";

  if (position === "middle") {
    const leftWidth = Math.ceil((maxWidth - 1) / 2);
    const rightWidth = Math.floor((maxWidth - 1) / 2);
    const right = rightWidth > 0 ? value.slice(-rightWidth) : "";
    return `${value.slice(0, leftWidth)}…${right}`;
  }

  return `${value.slice(0, maxWidth - 1)}…`;
}

/**
 * A left-dock session browser. It owns only selection and presentation; all
 * run opening, refresh, focus, and close behavior is delegated to the host.
 */
export function SessionBrowser({
  runs,
  activeRunId,
  focused,
  height = 12,
  width = 36,
  onOpenRun,
  onFocus,
  onClose,
  onRefresh,
  onBlur,
  onNewSession,
  onDeleteSession
}: SessionBrowserProps): React.JSX.Element {
  const { stdin } = useStdin();
  const panelRef = useRef<unknown>(null);
  const closeRef = useRef<unknown>(null);
  const newSessionRef = useRef<unknown>(null);
  const refreshRef = useRef<unknown>(null);
  const listRef = useRef<unknown>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const previousFocusedRef = useRef(false);
  const activeIndex = useMemo(
    () =>
      activeRunId == null
        ? -1
        : runs.findIndex((run) => run.id === activeRunId),
    [activeRunId, runs]
  );

  useEffect(() => {
    setSelectedIndex((current) => {
      if (runs.length === 0) return 0;
      if (activeIndex >= 0) return activeIndex;
      return Math.min(current, runs.length - 1);
    });
  }, [activeIndex, runs.length]);

  const safeHeight = Math.max(3, height);
  const safeWidth = Math.max(12, width);
  const innerWidth = Math.max(6, safeWidth - 3);
  const rowHeight = 2;
  const visibleCount = Math.max(1, Math.floor((safeHeight - 4) / rowHeight));
  const visibleStart = Math.max(
    0,
    Math.min(
      Math.max(0, selectedIndex - Math.floor((visibleCount - 1) / 2)),
      Math.max(0, runs.length - visibleCount)
    )
  );
  const visibleRuns = runs.slice(visibleStart, visibleStart + visibleCount);

  const onFocusRef = useRef(onFocus);
  onFocusRef.current = onFocus;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onOpenRunRef = useRef(onOpenRun);
  onOpenRunRef.current = onOpenRun;
  const onNewSessionRef = useRef(onNewSession);
  onNewSessionRef.current = onNewSession;
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const mouseStateRef = useRef({
    runs,
    visibleRuns,
    visibleStart,
    rowHeight
  });
  mouseStateRef.current = {
    runs,
    visibleRuns,
    visibleStart,
    rowHeight
  };

  useLayoutEffect(() => {
    if (focused && !previousFocusedRef.current) onFocusRef.current();
    previousFocusedRef.current = focused;
  }, [focused]);

  useEffect(() => {
    const handleData = (chunk: Buffer | string): void => {
      const value = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const event of parseWorkbenchMouseEvents(value)) {
        if (event.kind === "wheel-up" || event.kind === "wheel-down") {
          if (isPointInside(panelRef.current, event)) {
            const total = mouseStateRef.current.runs.length;
            if (total > 0) {
              const delta = event.kind === "wheel-up" ? -1 : 1;
              setSelectedIndex((current) =>
                Math.max(0, Math.min(total - 1, current + delta))
              );
            }
          }
          continue;
        }
        if (isPointInside(closeRef.current, event)) {
          onCloseRef.current();
          return;
        }
        if (onNewSessionRef.current && isPointInside(newSessionRef.current, event)) {
          onNewSessionRef.current();
          return;
        }
        if (onRefreshRef.current && isPointInside(refreshRef.current, event)) {
          onFocusRef.current();
          onRefreshRef.current();
          return;
        }
        const listBounds = getElementBounds(listRef.current);
        if (
          listBounds &&
          event.x >= listBounds.x &&
          event.x < listBounds.x + listBounds.width &&
          event.y >= listBounds.y &&
          event.y < listBounds.y + listBounds.height
        ) {
          const { visibleRuns: currentVisible, visibleStart: start, rowHeight: step } =
            mouseStateRef.current;
          const rowOffset = Math.floor((event.y - listBounds.y) / step);
          const clickedRun = currentVisible[rowOffset];
          onFocusRef.current();
          if (clickedRun) {
            setSelectedIndex(start + rowOffset);
            onOpenRunRef.current(clickedRun);
          }
          return;
        }
        if (isPointInside(panelRef.current, event)) {
          onFocusRef.current();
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
      if (key.upArrow) {
        setSelectedIndex((current) => Math.max(0, current - 1));
        return;
      }
      if (key.downArrow) {
        setSelectedIndex((current) =>
          Math.min(Math.max(0, runs.length - 1), current + 1)
        );
        return;
      }
      if (key.return) {
        const selectedRun = runs[selectedIndex];
        if (selectedRun) onOpenRun(selectedRun);
        return;
      }
      if (key.escape) {
        // Blur is a dock-level concern. Escape must never close the app here.
        onBlur?.();
        return;
      }
      if (key.ctrl || key.meta) return;

      const command = input.toLowerCase();
      if (command === "n" && onNewSession) {
        onNewSession();
        return;
      }
      if (command === "d" && onDeleteSession) {
        const selectedRun = runs[selectedIndex];
        if (selectedRun) onDeleteSession(selectedRun);
        return;
      }
      if (command === "r") {
        onRefresh?.();
        return;
      }
      if (command === "c") {
        onClose();
      }
    },
    { isActive: focused }
  );

  const controls = [
    "↑/↓",
    "Enter",
    ...(onNewSession ? ["n new"] : []),
    ...(onDeleteSession ? ["d del"] : []),
    ...(onRefresh ? ["r"] : []),
    "c",
    ...(onBlur ? ["Esc"] : [])
  ].join(" · ");

  return (
    <Box
      ref={panelRef as React.Ref<never>}
      flexDirection="column"
      width={safeWidth}
      height={safeHeight}
      borderStyle="single"
      borderColor={focused ? "gray" : "gray"}
      borderTop={false}
      borderBottom={false}
      borderLeft={false}
      borderRight
      paddingRight={1}
      overflow="hidden"
    >
      <WorkbenchPaneHeader
        title="Sessions"
        meta={`${runs.length}`}
        focused={focused}
        width={innerWidth}
        actions={
          <Box>
            {onNewSession ? (
              <Box ref={newSessionRef as React.Ref<never>}>
                <Text color={focused ? "cyan" : "gray"} bold>
                  {" + "}
                </Text>
              </Box>
            ) : null}
            {onRefresh ? (
              <Box ref={refreshRef as React.Ref<never>}>
                <Text dimColor>{"↻ "}</Text>
              </Box>
            ) : null}
            <Box ref={closeRef as React.Ref<never>}>
              <Text color={focused ? "cyan" : "gray"} bold>
                {" × "}
              </Text>
            </Box>
          </Box>
        }
      />

      {runs.length === 0 ? (
        <Box flexDirection="column" paddingTop={1}>
          <Text color="gray">No sessions yet.</Text>
          <Text dimColor>Start a run from Chat.</Text>
        </Box>
      ) : (
        <Box ref={listRef as React.Ref<never>} flexDirection="column">
          {visibleRuns.map((run, offset) => {
            const index = visibleStart + offset;
            const selected = index === selectedIndex;
            const active = run.id === activeRunId;
            const presentation = runStatusPresentation(run.status);
            const marker = selected ? "›" : active ? "●" : " ";
            const goal = truncateHead(
              run.goal.trim() || "(untitled session)",
              Math.max(4, innerWidth - 3)
            );
            const meta = truncateHead(
              `${presentation.label} · ${formatRunTime(run.createdAt)} · ${run.id}`,
              Math.max(4, innerWidth - 2)
            );
            return (
              <Box
                key={run.id}
                flexDirection="column"
                height={rowHeight}
                width="100%"
                {...(selected
                  ? { backgroundColor: focused ? "blue" as const : "gray" as const }
                  : {})}
              >
                <Text
                  wrap="truncate-end"
                  bold={selected || active}
                  {...(selected
                    ? { color: "black" as const }
                    : active
                      ? { color: "cyan" as const }
                      : {})}
                >
                  {marker} <Text {...(selected ? { color: "black" } : { color: presentation.color })}>{presentation.icon}</Text>{" "}
                  {goal}
                </Text>
                <Text
                  wrap="truncate-end"
                  {...(selected
                    ? { color: "black" as const }
                    : { dimColor: true as const })}
                >
                  {"   "}
                  {meta}
                </Text>
              </Box>
            );
          })}
        </Box>
      )}

      <Box flexGrow={1} />
      <WorkbenchPaneFooter>{truncateHead(controls, innerWidth)}</WorkbenchPaneFooter>
    </Box>
  );

}
