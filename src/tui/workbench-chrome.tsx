import { Box, Text, measureElement } from "ink";
import type { ReactNode } from "react";

export interface WorkbenchMousePoint {
  x: number;
  y: number;
}

export interface WorkbenchMouseEvent extends WorkbenchMousePoint {
  kind: "click" | "wheel-up" | "wheel-down";
}

export interface ElementBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Parse SGR (`ESC [ < btn ; col ; row M/m`) and legacy X10 (`ESC [ M cb cx cy`)
 * mouse sequences into zero-based terminal coordinates, distinguishing left
 * clicks from scroll-wheel events.
 */
export function parseWorkbenchMouseEvents(input: string): WorkbenchMouseEvent[] {
  const events: WorkbenchMouseEvent[] = [];
  const sgrPattern = /\u001B\[<(\d+);(\d+);(\d+)([Mm])/g;
  for (const match of input.matchAll(sgrPattern)) {
    const button = Number(match[1]);
    const column = Number(match[2]);
    const row = Number(match[3]);
    const eventType = match[4];
    if (eventType !== "M" || !Number.isInteger(button)) continue;
    const x = column - 1;
    const y = row - 1;
    if ((button & 64) !== 0) {
      events.push({
        kind: (button & 1) === 0 ? "wheel-up" : "wheel-down",
        x,
        y
      });
    } else if ((button & 32) === 0 && (button & 3) === 0) {
      events.push({ kind: "click", x, y });
    }
  }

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
    } else if ((cb & 32) === 0 && (cb & 3) === 0) {
      events.push({ kind: "click", x, y });
    }
  }

  return events;
}

export function getElementBounds(element: unknown): ElementBounds | null {
  if (!element) return null;
  try {
    const metrics = measureElement(element as never);
    if (metrics.width <= 0 || metrics.height <= 0) return null;
    return metrics;
  } catch {
    return null;
  }
}

export function isPointInside(
  element: unknown,
  point: WorkbenchMousePoint
): boolean {
  const bounds = getElementBounds(element);
  if (!bounds) return false;
  return (
    point.x >= bounds.x &&
    point.x < bounds.x + bounds.width &&
    point.y >= bounds.y &&
    point.y < bounds.y + bounds.height
  );
}

export interface WorkbenchPaneHeaderProps {
  title: string;
  meta?: string;
  focused: boolean;
  width: number;
  showRule?: boolean;
  actions?: ReactNode;
}

/** Flat Codex-style pane header: text strip, muted controls, one rule. */
export function WorkbenchPaneHeader({
  title,
  meta,
  focused,
  width: _width,
  showRule = true,
  actions
}: WorkbenchPaneHeaderProps): React.JSX.Element {
  return (
    <Box flexDirection="column" flexShrink={0}>
      <Box height={1} justifyContent="space-between">
        <Box flexShrink={1}>
          <Text bold color={focused ? "cyan" : "white"}>
            {title}
          </Text>
          {meta ? (
            <Text dimColor wrap="truncate-middle">
              {" "}
              {meta}
            </Text>
          ) : null}
        </Box>
        {actions ? <Box flexShrink={0}>{actions}</Box> : null}
      </Box>
      {showRule ? (
        <Box
          height={1}
          width="100%"
          borderStyle="single"
          borderColor="gray"
          borderTop={false}
          borderLeft={false}
          borderRight={false}
          borderBottom
        />
      ) : null}
    </Box>
  );
}

/** One-line, muted pane footer used for status/help text. */
export function WorkbenchPaneFooter({
  children,
  color
}: {
  children: ReactNode;
  color?: string;
}): React.JSX.Element {
  return (
    <Box height={1} flexShrink={0}>
      <Text {...(color ? { color } : {})} dimColor={color === undefined}>
        {children}
      </Text>
    </Box>
  );
}

export function truncateTail(value: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (value.length <= maxWidth) return value;
  if (maxWidth === 1) return "…";
  return `…${value.slice(-(maxWidth - 1))}`;
}

export function truncateHead(value: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (value.length <= maxWidth) return value;
  if (maxWidth === 1) return "…";
  return `${value.slice(0, maxWidth - 1)}…`;
}
