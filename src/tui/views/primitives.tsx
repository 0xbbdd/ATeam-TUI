import { Box, Text } from "ink";
import { useLayoutEffect, useRef } from "react";
import { DARK_THEME, type TuiThemePalette } from "../theme.js";
import type { TuiMemoryScope } from "../management.js";
import type { TuiState, TuiTask } from "../store.js";

export type TuiWorkbenchPanel = "sessions" | "files" | "terminal";
export type TuiWorkbenchFocus = "main" | TuiWorkbenchPanel | "plugin";
export type TuiWorkbenchPanelState = Record<TuiWorkbenchPanel, boolean>;

export interface TuiViewport {
  columns: number;
  rows: number;
}

export interface SaveState {
  status: "idle" | "saving" | "saved" | "error";
  message: string;
}

export interface RefreshState {
  status: "idle" | "refreshing" | "error";
  message: string;
}

export interface InstallState {
  status: "idle" | "installing" | "installed" | "error";
  message: string;
}

export interface PluginActionState {
  status: "idle" | "working" | "done" | "error";
  message: string;
}

export interface MemoryActionState {
  status: "idle" | "working" | "done" | "error";
  message: string;
}

export type MemoryScopeFilter = "all" | TuiMemoryScope;

export interface ClickRegistration {
  ref: React.RefObject<unknown>;
  onClick: () => void;
}

export type RegisterClick = (
  id: string,
  ref: React.RefObject<unknown>,
  onClick: () => void
) => () => void;

export const EMPTY_SAVE_STATE: SaveState = { status: "idle", message: "" };
export const EMPTY_REFRESH_STATE: RefreshState = { status: "idle", message: "" };
export const EMPTY_INSTALL_STATE: InstallState = { status: "idle", message: "" };
export const EMPTY_PLUGIN_ACTION_STATE: PluginActionState = {
  status: "idle",
  message: ""
};
export const EMPTY_MEMORY_ACTION_STATE: MemoryActionState = {
  status: "idle",
  message: ""
};

export const MIN_TUI_COLUMNS = 80;
export const MIN_TUI_ROWS = 24;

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

export function Clickable({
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
  useLayoutEffect(
    () => registerClick(id, ref, onClick),
    [id, onClick, registerClick]
  );
  return <Box ref={ref as React.Ref<never>}>{children}</Box>;
}

export function Panel({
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

export function taskStatusPresentation(status: TuiTask["status"]): {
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

export function runPresentation(status: string): {
  icon: string;
  color: string;
} {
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

export function runStatusColor(status: TuiState["runStatus"]): string {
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

export function statusIcon(status: TuiState["runStatus"]): string {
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

export function wrapIndex(index: number, length: number): number {
  return ((index % length) + length) % length;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function unique(values: string[]): string[] {
  return [...new Set(values)];
}
