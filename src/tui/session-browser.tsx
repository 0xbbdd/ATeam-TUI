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

export interface SessionBrowserWorker {
  readonly taskId: string;
  readonly title: string;
  readonly role: string;
  readonly status: string;
  readonly kind: "worker" | "observer" | "reviewer";
  readonly messageCount: number;
  readonly stalled?: boolean;
  readonly durationLabel?: string;
}

export interface SessionBrowserProps {
  runs: readonly TuiRunSummary[];
  activeRunId?: string | null;
  taskGroupWorkers?: readonly SessionBrowserWorker[];
  activeWorkerTaskId?: string | null;
  focused: boolean;
  height?: number;
  width?: number;
  onOpenRun: (run: TuiRunSummary) => void;
  onSelectWorker?: (taskId: string) => void;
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

type BrowserTreeItem =
  | {
      readonly kind: "group";
      readonly key: string;
      readonly run: TuiRunSummary;
      readonly workerCount: number;
      readonly rows: 2;
    }
  | {
      readonly kind: "worker";
      readonly key: string;
      readonly worker: SessionBrowserWorker;
      readonly isLast: boolean;
      readonly rows: 1;
    };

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
 * A left-dock Task Group & Session browser. Each session acts as a Task Group
 * rooted at its Planner conversation, with spawned Workers and /btw observers
 * nested underneath for direct one-click communication.
 */
export function SessionBrowser({
  runs,
  activeRunId,
  taskGroupWorkers = [],
  activeWorkerTaskId = null,
  focused,
  height = 12,
  width = 36,
  onOpenRun,
  onSelectWorker,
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

  const items = useMemo<BrowserTreeItem[]>(() => {
    const out: BrowserTreeItem[] = [];
    const activeGroupId = activeRunId ?? runs[0]?.id ?? null;
    let attachedWorkers = false;

    for (const run of runs) {
      const isHostGroup =
        taskGroupWorkers.length > 0 &&
        !attachedWorkers &&
        (activeGroupId === null || run.id === activeGroupId);
      out.push({
        kind: "group",
        key: `group:${run.id}`,
        run,
        workerCount: isHostGroup ? taskGroupWorkers.length : 0,
        rows: 2
      });
      if (isHostGroup) {
        attachedWorkers = true;
        taskGroupWorkers.forEach((worker, idx) => {
          out.push({
            kind: "worker",
            key: `worker:${worker.taskId}`,
            worker,
            isLast: idx === taskGroupWorkers.length - 1,
            rows: 1
          });
        });
      }
    }

    // If workers exist before a persisted session is listed, attach them directly.
    if (!attachedWorkers && taskGroupWorkers.length > 0) {
      taskGroupWorkers.forEach((worker, idx) => {
        out.push({
          kind: "worker",
          key: `worker:${worker.taskId}`,
          worker,
          isLast: idx === taskGroupWorkers.length - 1,
          rows: 1
        });
      });
    }
    return out;
  }, [activeRunId, runs, taskGroupWorkers]);

  const activeItemIndex = useMemo(() => {
    if (activeWorkerTaskId) {
      const workerIdx = items.findIndex(
        (item) =>
          item.kind === "worker" && item.worker.taskId === activeWorkerTaskId
      );
      if (workerIdx >= 0) return workerIdx;
    }
    if (activeRunId != null) {
      return items.findIndex(
        (item) => item.kind === "group" && item.run.id === activeRunId
      );
    }
    return -1;
  }, [activeRunId, activeWorkerTaskId, items]);

  useEffect(() => {
    setSelectedIndex((current) => {
      if (items.length === 0) return 0;
      if (activeItemIndex >= 0) return activeItemIndex;
      return Math.min(current, items.length - 1);
    });
  }, [activeItemIndex, items.length]);

  const safeHeight = Math.max(3, height);
  const safeWidth = Math.max(12, width);
  const innerWidth = Math.max(6, safeWidth - 3);
  const availableRows = Math.max(2, safeHeight - 4);

  const visibleSlice = useMemo(() => {
    if (items.length === 0) {
      return { start: 0, entries: [] as BrowserTreeItem[] };
    }
    const clampedSelected = Math.max(0, Math.min(items.length - 1, selectedIndex));
    let start = 0;
    // Scroll window to keep clampedSelected visible within availableRows.
    const rowsBefore = (from: number, toInclusive: number): number => {
      let total = 0;
      for (let i = from; i <= toInclusive; i += 1) {
        total += items[i]?.rows ?? 1;
      }
      return total;
    };
    while (
      start < clampedSelected &&
      rowsBefore(start, clampedSelected) > availableRows
    ) {
      start += 1;
    }
    const entries: BrowserTreeItem[] = [];
    let usedRows = 0;
    for (let i = start; i < items.length; i += 1) {
      const item = items[i]!;
      if (entries.length > 0 && usedRows + item.rows > availableRows) break;
      entries.push(item);
      usedRows += item.rows;
    }
    return { start, entries };
  }, [availableRows, items, selectedIndex]);

  const onFocusRef = useRef(onFocus);
  onFocusRef.current = onFocus;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onOpenRunRef = useRef(onOpenRun);
  onOpenRunRef.current = onOpenRun;
  const onSelectWorkerRef = useRef(onSelectWorker);
  onSelectWorkerRef.current = onSelectWorker;
  const onNewSessionRef = useRef(onNewSession);
  onNewSessionRef.current = onNewSession;
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const mouseStateRef = useRef({
    items,
    visibleEntries: visibleSlice.entries,
    visibleStart: visibleSlice.start
  });
  mouseStateRef.current = {
    items,
    visibleEntries: visibleSlice.entries,
    visibleStart: visibleSlice.start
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
            const total = mouseStateRef.current.items.length;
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
          const { visibleEntries, visibleStart } = mouseStateRef.current;
          const relY = event.y - listBounds.y;
          let cursorY = 0;
          let clickedOffset = -1;
          for (let i = 0; i < visibleEntries.length; i += 1) {
            const h = visibleEntries[i]!.rows;
            if (relY >= cursorY && relY < cursorY + h) {
              clickedOffset = i;
              break;
            }
            cursorY += h;
          }
          onFocusRef.current();
          if (clickedOffset >= 0) {
            const clickedItem = visibleEntries[clickedOffset];
            setSelectedIndex(visibleStart + clickedOffset);
            if (clickedItem?.kind === "group") {
              onOpenRunRef.current(clickedItem.run);
            } else if (clickedItem?.kind === "worker") {
              onSelectWorkerRef.current?.(clickedItem.worker.taskId);
            }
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
          Math.min(Math.max(0, items.length - 1), current + 1)
        );
        return;
      }
      if (key.return) {
        const selected = items[selectedIndex];
        if (selected?.kind === "group") {
          onOpenRun(selected.run);
        } else if (selected?.kind === "worker") {
          onSelectWorker?.(selected.worker.taskId);
        }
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
        const selected = items[selectedIndex];
        if (selected?.kind === "group") onDeleteSession(selected.run);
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
      borderColor="gray"
      borderTop={false}
      borderBottom={false}
      borderLeft={false}
      borderRight
      paddingRight={1}
      overflow="hidden"
    >
      <WorkbenchPaneHeader
        title="Sessions"
        meta={
          taskGroupWorkers.length > 0
            ? `${runs.length} · ${taskGroupWorkers.length}w`
            : `${runs.length}`
        }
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

      {items.length === 0 ? (
        <Box flexDirection="column" paddingTop={1}>
          <Text color="gray">No sessions yet.</Text>
          <Text dimColor>Start a run from Chat.</Text>
        </Box>
      ) : (
        <Box ref={listRef as React.Ref<never>} flexDirection="column">
          {visibleSlice.entries.map((item, offset) => {
            const index = visibleSlice.start + offset;
            const selected = index === selectedIndex;

            if (item.kind === "worker") {
              const { worker, isLast } = item;
              const active = worker.taskId === activeWorkerTaskId;
              const presentation = runStatusPresentation(worker.status);
              const branch = isLast ? "└─" : "├─";
              const icon =
                worker.stalled
                  ? "⚠"
                  : worker.kind === "observer"
                    ? "◎"
                    : worker.kind === "reviewer"
                      ? "◈"
                      : presentation.icon;
              const durationText = worker.stalled
                ? `stalled${worker.durationLabel ? ` ${worker.durationLabel}` : ""}`
                : (worker.durationLabel ?? "");
              const durationReserve = durationText.length > 0 ? durationText.length + 1 : 0;
              const baseLabel =
                worker.kind === "observer"
                  ? worker.title
                  : `${worker.role} · ${worker.title}`;
              const label = truncateHead(
                baseLabel,
                Math.max(4, innerWidth - 6 - durationReserve)
              );
              const iconColor =
                worker.stalled
                  ? "yellow"
                  : worker.kind === "observer"
                    ? "magenta"
                    : worker.kind === "reviewer"
                      ? "cyan"
                      : presentation.color;
              return (
                <Box
                  key={item.key}
                  height={1}
                  width="100%"
                  justifyContent="space-between"
                  {...(selected
                    ? { backgroundColor: focused ? ("blue" as const) : ("gray" as const) }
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
                    {selected ? "›" : " "} {branch}{" "}
                    <Text
                      {...(selected
                        ? { color: "black" }
                        : { color: iconColor })}
                    >
                      {icon}
                    </Text>{" "}
                    {label}
                  </Text>
                  {durationText.length > 0 ? (
                    <Box flexShrink={0} marginLeft={1}>
                      <Text
                        {...(selected
                          ? { color: "black" as const }
                          : { dimColor: true })}
                      >
                        {durationText}
                      </Text>
                    </Box>
                  ) : null}
                </Box>
              );
            }

            const { run, workerCount } = item;
            const active =
              run.id === activeRunId && activeWorkerTaskId === null;
            const presentation = runStatusPresentation(run.status);
            const marker = selected
              ? "›"
              : workerCount > 0
                ? "▾"
                : active
                  ? "●"
                  : " ";
            const goal = truncateHead(
              run.goal.trim() || "(untitled session)",
              Math.max(4, innerWidth - 3)
            );
            const groupBadge =
              workerCount > 0 ? ` · ${workerCount}w` : "";
            const meta = truncateHead(
              `${presentation.label} · ${formatRunTime(run.createdAt)} · ${run.id}${groupBadge}`,
              Math.max(4, innerWidth - 2)
            );
            return (
              <Box
                key={item.key}
                flexDirection="column"
                height={2}
                width="100%"
                {...(selected
                  ? { backgroundColor: focused ? ("blue" as const) : ("gray" as const) }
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
                  {marker}{" "}
                  <Text
                    {...(selected
                      ? { color: "black" }
                      : { color: presentation.color })}
                  >
                    {presentation.icon}
                  </Text>{" "}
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
