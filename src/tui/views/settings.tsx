import { Box, Text } from "ink";
import {
  THEME_MODES,
  formatThemeLabel,
  type TuiThemePalette,
  type TuiThemeState
} from "../theme.js";
import type {
  TuiAgentStatus,
  TuiManagementSnapshot,
  TuiManagementUpdate,
  TuiMemoryRecord,
  TuiPermissionPolicy,
  TuiPluginAutoUpdateConfig,
  TuiPluginStatus,
  TuiRoleTemplateSummary,
  TuiRunSummary,
  TuiTab
} from "../management.js";
import type { TuiState } from "../store.js";
import {
  Clickable,
  Panel,
  agentIconPresentation,
  runPresentation,
  statusIcon,
  unique,
  wrapIndex,
  type InstallState,
  type MemoryActionState,
  type MemoryScopeFilter,
  type PluginActionState,
  type RegisterClick,
  type SaveState
} from "./primitives.js";

export type SettingsTab = Exclude<TuiTab, "chat">;
export type ConfigField = keyof TuiManagementUpdate;

export const MEMORY_SCOPE_FILTERS: ReadonlyArray<MemoryScopeFilter> = [
  "all",
  "project",
  "global",
  "session",
  "role"
];

export const SETTINGS_TABS: ReadonlyArray<{
  id: SettingsTab;
  label: string;
  short: string;
}> = [
  { id: "dashboard", label: "Dashboard", short: "Dash" },
  { id: "config", label: "Config", short: "Config" },
  { id: "agents", label: "Agents", short: "Agents" },
  { id: "runs", label: "Runs", short: "Runs" },
  { id: "plugins", label: "Plugins", short: "Plug" },
  { id: "memory", label: "Memory", short: "Mem" },
  { id: "roles", label: "Roles", short: "Roles" }
];

export const CONFIG_FIELDS: ReadonlyArray<{ key: ConfigField; label: string }> =
  [
    { key: "plannerHarness", label: "Planner harness" },
    { key: "plannerModel", label: "Planner model" },
    { key: "workerHarness", label: "Worker harness" },
    { key: "workerModel", label: "Worker model" },
    { key: "permissionPolicy", label: "Permission policy" },
    { key: "maxConcurrency", label: "Max concurrency" },
    { key: "theme", label: "Theme" }
  ];

export const PERMISSION_POLICIES: ReadonlyArray<TuiPermissionPolicy> = [
  "ask",
  "allow",
  "deny",
  "safe"
];

export function SettingsHeader({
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
                  ? {
                      color: palette.selectionFg,
                      backgroundColor: palette.selectionBg
                    }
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
            <Text color={palette.text}>{snapshot.plannerHarness}</Text> ·
            worker: <Text color={palette.text}>{snapshot.workerHarness}</Text>
          </Text>
        </Box>
        <Box flexShrink={0}>
          <Text dimColor>[ / ] switch · Esc Chat · Ctrl+R refresh</Text>
        </Box>
      </Box>
    </Box>
  );
}

export function DashboardPage({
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
        <Panel
          title="Configuration"
          width={wide ? "50%" : "100%"}
          palette={palette}
        >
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

export function ConfigPage({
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

export function AgentsPage({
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

export function AgentRow({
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
        <Text
          wrap="truncate-end"
          {...(selected ? { color: "black" as const } : {})}
        >
          {selected ? "› " : "  "}
          <Text color={selected ? "black" : visual.color} bold>
            {visual.icon}
          </Text>{" "}
          <Text bold>{agent.id}</Text>
          <Text dimColor={!selected}>
            {" "}
            · {agent.name} · {agent.protocol}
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
        <Text color="red" wrap="truncate-end">
          {"  "}
          {agent.error}
        </Text>
      ) : null}
    </Box>
  );
}

export function RunsPage({ runs }: { runs: TuiRunSummary[] }): React.JSX.Element {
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

export function RunRow({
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

export function PluginsPage({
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
  const pinLabel = selectedPlugin?.pinnedVersion ? " Unpin " : " Pin ";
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
      <Text dimColor>
        ● loaded · ○ disabled · ✗ error · ↑ update · 📌 pinned
      </Text>
    </Box>
  );
}

export function PluginRow({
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

export function MemoryPage({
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
            New {scopeFilter === "all" ? "project" : scopeFilter} memory (Enter
            save · Esc cancel):
          </Text>
          <Text>
            {"› "}
            {draft}█
          </Text>
        </Box>
      ) : null}

      {memories.length === 0 ? (
        <Text dimColor>
          No memories stored
          {scopeFilter === "all" ? "" : ` in scope "${scopeFilter}"`}. Press n
          or use /remember in Chat.
        </Text>
      ) : (
        (() => {
          const pageSize = 12;
          const start = Math.max(0, selectedIndex - pageSize + 1);
          return memories.slice(start, start + pageSize).map((memory, index) => (
            <MemoryRow
              key={memory.id}
              memory={memory}
              selected={start + index === selectedIndex}
            />
          ));
        })()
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

export function MemoryRow({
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
        <Text
          dimColor={!selected}
          {...(selected ? { color: "black" as const } : {})}
        >
          {" "}
          {memory.id.slice(0, 12)}
        </Text>
      </Box>
    </Box>
  );
}

export function RolesPage({
  roles,
  configuredMcpServers,
  selectedIndex,
  actionState,
  registerClick,
  onSelectIndex,
  onSaveProject,
  onSaveGlobal,
  onDeleteSelected,
  onRefresh
}: {
  roles: TuiRoleTemplateSummary[];
  configuredMcpServers: string[];
  selectedIndex: number;
  actionState: MemoryActionState;
  registerClick: RegisterClick;
  onSelectIndex: (index: number) => void;
  onSaveProject: () => void;
  onSaveGlobal: () => void;
  onDeleteSelected: () => void;
  onRefresh: () => void;
}): React.JSX.Element {
  const selected = roles[selectedIndex];
  const ephemeralCount = roles.filter((r) => r.scope === "ephemeral").length;
  const customCount = roles.filter(
    (r) => r.scope === "workspace" || r.scope === "user" || r.scope === "plugin"
  ).length;

  return (
    <Box flexDirection="column" flexGrow={1}>
      <Panel
        title={`Agent Role Templates (${roles.length} total · ${customCount} custom · ${ephemeralCount} ephemeral)`}
      >
        <Box justifyContent="space-between" marginBottom={1}>
          <Text dimColor>
            ↑/↓ select · s project · g global · d delete · r refresh
          </Text>
          <Box flexShrink={0}>
            <Clickable
              id="roles-save-project"
              registerClick={registerClick}
              onClick={onSaveProject}
            >
              <Text color="green" bold>
                {" [s Save] "}
              </Text>
            </Clickable>
            <Clickable
              id="roles-save-global"
              registerClick={registerClick}
              onClick={onSaveGlobal}
            >
              <Text color="cyan" bold>
                {" [g Global] "}
              </Text>
            </Clickable>
            <Clickable
              id="roles-delete"
              registerClick={registerClick}
              onClick={onDeleteSelected}
            >
              <Text color="red" bold>
                {" [d Del] "}
              </Text>
            </Clickable>
            <Clickable
              id="roles-refresh"
              registerClick={registerClick}
              onClick={onRefresh}
            >
              <Text color="yellow">{" [r Ref] "}</Text>
            </Clickable>
          </Box>
        </Box>

        {actionState.message ? (
          <Box marginBottom={1}>
            <Text
              color={
                actionState.status === "error"
                  ? "red"
                  : actionState.status === "working"
                    ? "yellow"
                    : "green"
              }
            >
              {actionState.message}
            </Text>
          </Box>
        ) : null}

        {roles.length === 0 ? (
          <Text dimColor>No role templates loaded.</Text>
        ) : (
          <Box flexDirection="column">
            {(() => {
              const pageSize = 10;
              const start = Math.max(0, selectedIndex - pageSize + 1);
              return roles.slice(start, start + pageSize).map((role, index) => {
                const actualIndex = start + index;
                const isSelected = actualIndex === selectedIndex;
                const scopeColor =
                  role.scope === "ephemeral"
                    ? "magenta"
                    : role.scope === "workspace"
                      ? "green"
                      : role.scope === "user"
                        ? "cyan"
                        : role.scope === "plugin"
                          ? "yellow"
                          : "gray";
                return (
                  <Clickable
                    key={role.id}
                    id={`role-row-${role.id}`}
                    registerClick={registerClick}
                    onClick={() => onSelectIndex(actualIndex)}
                  >
                    <Box
                      justifyContent="space-between"
                      {...(isSelected ? { backgroundColor: "blue" as const } : {})}
                    >
                      <Text
                        wrap="truncate-end"
                        {...(isSelected ? { color: "black" as const } : {})}
                      >
                        {isSelected ? "› " : "  "}
                        <Text bold color={isSelected ? "black" : "white"}>
                          {role.id}
                        </Text>{" "}
                        <Text color={isSelected ? "black" : scopeColor}>
                          [{role.scope}]
                        </Text>{" "}
                        {role.description}
                      </Text>
                      <Box flexShrink={0}>
                        <Text
                          dimColor={!isSelected}
                          {...(isSelected ? { color: "black" as const } : {})}
                        >
                          {" "}
                          {role.defaultWorkspace}
                          {role.mcpServers.length > 0
                            ? ` · mcp:${role.mcpServers.length}`
                            : ""}
                        </Text>
                      </Box>
                    </Box>
                  </Clickable>
                );
              });
            })()}
          </Box>
        )}

        {selected ? (
          <Box
            flexDirection="column"
            marginTop={1}
            borderStyle="single"
            borderColor="gray"
            paddingX={1}
          >
            <Text bold color="cyan">
              {selected.name} ({selected.id}) · {selected.scope}
              {selected.extends ? ` · extends ${selected.extends}` : ""} · kind:{" "}
              {selected.kind}
            </Text>
            <Text>
              Workspace: <Text bold>{selected.defaultWorkspace}</Text> · Peers:{" "}
              {selected.canMessagePeers ? "enabled" : "disabled"}
              {selected.harness ? ` · Harness: ${selected.harness}` : ""}
              {selected.model ? ` · Model: ${selected.model}` : ""}
            </Text>
            <Text>
              MCP Servers:{" "}
              <Text color="yellow">
                {selected.mcpServers.length > 0
                  ? selected.mcpServers.join(", ")
                  : "(none)"}
              </Text>
              {configuredMcpServers.length > 0
                ? ` (available: ${configuredMcpServers.join(", ")})`
                : ""}
            </Text>
            <Text>
              Tools — Allow:{" "}
              <Text color="green">
                {selected.allowedTools && selected.allowedTools.length > 0
                  ? selected.allowedTools.join(", ")
                  : "(any)"}
              </Text>{" "}
              · Deny:{" "}
              <Text color="red">
                {selected.deniedTools && selected.deniedTools.length > 0
                  ? selected.deniedTools.join(", ")
                  : "(none)"}
              </Text>
            </Text>
            <Text wrap="truncate-end">Persona: {selected.persona}</Text>
            {selected.sourcePath ? (
              <Text dimColor wrap="truncate-end">
                File: {selected.sourcePath}
              </Text>
            ) : null}
          </Box>
        ) : null}
      </Panel>
    </Box>
  );
}

export function fallbackManagementSnapshot(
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
    roles: [],
    configuredMcpServers: [],
    runs: [],
    sessions: [],
    memories: [],
    pluginRoot: "~/.ateam/plugins",
    plugins: []
  };
}

export function managementUpdate(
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

export function adjustManagement(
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

export function cycleHarness(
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

export function cycleValue<T extends string>(
  values: ReadonlyArray<T>,
  current: T,
  delta: number
): T {
  if (values.length === 0) return current;
  const index = values.indexOf(current);
  if (index < 0) return values[0] ?? current;
  return values[wrapIndex(index + delta, values.length)] ?? current;
}

export function configValue(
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

export function cycleSettingsTab(
  current: SettingsTab,
  delta: number
): SettingsTab {
  const index = SETTINGS_TABS.findIndex((tab) => tab.id === current);
  return (
    SETTINGS_TABS[wrapIndex(index + delta, SETTINGS_TABS.length)]?.id ?? current
  );
}
