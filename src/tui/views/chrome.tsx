import { Box, Text } from "ink";
import { Component, type ErrorInfo, type ReactNode } from "react";
import type { TuiThemePalette } from "../theme.js";
import type { TuiManagementSnapshot, TuiTab } from "../management.js";
import type { TuiState } from "../store.js";
import type { PanelContribution } from "../../plugins/index.js";
import { formatTokenCount } from "../../session/index.js";
import type { ActiveActorInfo } from "./chat.js";
import {
  Clickable,
  statusIcon,
  type RefreshState,
  type RegisterClick,
  type TuiWorkbenchFocus,
  type TuiWorkbenchPanel,
  type TuiWorkbenchPanelState
} from "./primitives.js";

export const DOCK_BUTTONS: ReadonlyArray<{
  id: TuiWorkbenchPanel;
  label: string;
  short: string;
}> = [
  { id: "sessions", label: "Sessions", short: "Sess" },
  { id: "files", label: "Files", short: "Files" },
  { id: "terminal", label: "Terminal", short: "Term" }
];

export function ChatHeader({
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
                    ? {
                        color: palette.selectionFg,
                        backgroundColor: palette.selectionBg
                      }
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

export function Footer({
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
    hint =
      "Sessions focused · ↑/↓ select · Enter open · r refresh · c close · Esc main";
  } else if (focusArea === "files") {
    hint =
      "Files focused · ↑/↓ browse · Enter open · e edit · Ctrl+S save · q close";
  } else if (focusArea === "terminal") {
    hint =
      "Terminal focused · type command · Enter run · Ctrl+L clear · Ctrl+W close · Esc main";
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
        hint =
          activeTab === "agents"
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
            {formatTokenCount(contextUsage.budgetTokens)} (
            {contextUsage.utilizationPct}%) ·{" "}
          </Text>
        ) : null}
        <Text dimColor>
          {columns > 0 ? `${columns} cols · ` : ""}
          {activeTab === "chat" ? `${openCount} docks · ` : ""}
        </Text>
        <Clickable
          id="footer-quit"
          registerClick={registerClick}
          onClick={onQuit}
        >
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

export class DockErrorBoundary extends Component<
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

export function PluginDockPanel({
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

export function UnavailableDock({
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
      <Text dimColor>
        This panel is available to the TUI host but no {title.toLowerCase()}{" "}
        controller was provided.
      </Text>
    </Box>
  );
}

export function PermissionModal({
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
