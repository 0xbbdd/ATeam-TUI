import {
  formatThemeLabel,
  isThemeMode,
  type TuiThemeMode,
  type TuiThemeState
} from "./theme.js";
import type {
  TuiManagementController,
  TuiManagementSnapshot,
  TuiMemoryKind,
  TuiMemoryScope,
  TuiRoleCreateInput,
  TuiTab
} from "./management.js";
import type { TuiState, TuiStore } from "./store.js";
import type { PluginRegistry } from "../plugins/index.js";
import {
  buildFallbackSemanticSummary,
  estimateMessageTokens,
  estimateTokens,
  formatTokenCount
} from "../session/index.js";
import type { ScheduleSnapshot } from "./scheduler.js";
import type { GoalModeState } from "./goal.js";
import type { ActiveActorInfo } from "./views/chat.js";
import {
  errorMessage,
  oneLine,
  type TuiWorkbenchPanel
} from "./views/primitives.js";

export interface SlashCommandHandlers {
  triggerSteer: (text: string) => void;
  runBtwObserver: (question: string) => void;
  selectWorkerSession: (taskId: string) => void;
  returnToPlanner: () => void;
  selectPluginTheme: (name: string | null) => void;
  runScheduleCommand: (rawArgs: string) => string;
  runGoalCommand: (rawArgs: string) => string;
  stopGoalMode: () => void;
  getScheduleSnapshot: () => ScheduleSnapshot;
  getGoalMode: () => GoalModeState | null;
}

export async function executeSlashCommand(
  commandLine: string,
  state: TuiState,
  store: TuiStore,
  cwd: string,
  quit: () => void,
  switchTab: (tab: TuiTab) => void,
  openSettings: () => void,
  togglePanel: (panel: TuiWorkbenchPanel) => void,
  themeState: TuiThemeState,
  applyTheme: (theme: TuiThemeMode) => Promise<TuiThemeState>,
  handlers: SlashCommandHandlers,
  managementController?: TuiManagementController,
  onManagementUpdate?: (snapshot: TuiManagementSnapshot) => void,
  pluginRegistry?: PluginRegistry
): Promise<void> {
  const [command = "", ...args] = commandLine.trim().split(/\s+/);
  switch (command.toLowerCase()) {
    case "/steer":
    case "/s": {
      handlers.triggerSteer(args.join(" "));
      return;
    }
    case "/queue": {
      const sub = args[0]?.trim().toLowerCase();
      if (sub === "clear" || sub === "reset") {
        const cleared = store.clearQueuedPrompts();
        store.addSystemMessage(
          cleared > 0
            ? `Cleared ${cleared} queued prompt${cleared === 1 ? "" : "s"}.`
            : "Prompt queue is already empty."
        );
        return;
      }
      if (args.length > 0) {
        const queuedText = args.join(" ").trim();
        if (queuedText.length > 0) {
          store.enqueuePrompt(queuedText, "queue");
          store.addSystemMessage(
            `⇥ Queued for after current turn: ${queuedText}`
          );
          return;
        }
      }
      const queued = store.getSnapshot().queuedPrompts;
      if (queued.length === 0) {
        store.addSystemMessage("Prompt queue is empty.");
        return;
      }
      store.addSystemMessage(
        [
          `Queued prompts (${queued.length}):`,
          ...queued.map(
            (item, idx) =>
              `  ${idx + 1}. ${item.mode === "steer" ? "[steer] " : "[queue] "}${item.text}`
          ),
          "Press Tab while busy to queue; use /queue clear to empty."
        ].join("\n")
      );
      return;
    }
    case "/btw": {
      handlers.runBtwObserver(args.join(" "));
      return;
    }
    case "/schedule":
    case "/cron": {
      const rest = commandLine.trim().slice(command.length).trim();
      const message = handlers.runScheduleCommand(rest);
      store.addSystemMessage(message);
      return;
    }
    case "/goal": {
      const rest = commandLine.trim().slice(command.length).trim();
      const message = handlers.runGoalCommand(rest);
      store.addSystemMessage(message);
      return;
    }
    case "/board":
    case "/topology": {
      const sub = (args[0] ?? "status").trim().toLowerCase();
      if (sub === "withdraw" || sub === "rm" || sub === "clear") {
        const claimId = args[1]?.trim();
        if (!claimId) {
          store.addSystemMessage("Usage: /board withdraw <claimId> [reason]");
          return;
        }
        const reason = args.slice(2).join(" ").trim() || "Withdrawn via /board";
        const ok = store.withdrawBoardClaim(claimId, reason);
        store.addSystemMessage(
          ok
            ? `Withdrew claim "${claimId}" from Shared Board.`
            : `Active claim "${claimId}" not found.`
        );
        return;
      }
      store.addSystemMessage(formatBoardAndTopologyText(store.getSnapshot()));
      return;
    }
    case "/worker": {
      const taskId = args[0]?.trim();
      const workers = store.getSnapshot().workerSessions;
      if (!taskId) {
        if (workers.length === 0) {
          store.addSystemMessage(
            "No worker sessions in the active task group yet."
          );
          return;
        }
        store.addSystemMessage(
          [
            `Task group workers (${workers.length}):`,
            ...workers.map(
              (worker) =>
                `  ${worker.taskId} · ${worker.role} [${worker.status}] — ${worker.title}`
            ),
            "Use /worker <taskId> or click a worker in Sessions (Ctrl+B) to chat directly."
          ].join("\n")
        );
        return;
      }
      handlers.selectWorkerSession(taskId);
      return;
    }
    case "/planner": {
      handlers.returnToPlanner();
      return;
    }
    case "/theme": {
      const requested = args[0]?.trim().toLowerCase();
      const pluginThemes = pluginRegistry?.list("theme") ?? [];
      if (!requested) {
        const extra =
          pluginThemes.length > 0
            ? ` · Plugin themes: ${pluginThemes.map((t) => t.name).join(", ")}.`
            : "";
        store.addSystemMessage(
          `Theme: ${formatThemeLabel(themeState.mode, themeState.resolved)}. Options: system, dark, light.${extra}`
        );
        return;
      }
      const matchedPluginTheme = pluginThemes.find(
        (item) =>
          item.name.toLowerCase() === requested ||
          item.id.toLowerCase() === requested
      );
      if (matchedPluginTheme) {
        handlers.selectPluginTheme(matchedPluginTheme.name);
        store.addSystemMessage(
          `Theme set to plugin theme "${matchedPluginTheme.label ?? matchedPluginTheme.name}".`
        );
        return;
      }
      if (!isThemeMode(requested)) {
        const choices = [
          "system",
          "dark",
          "light",
          ...pluginThemes.map((t) => t.name)
        ].join(" | ");
        store.addSystemMessage(
          `Invalid theme "${requested}". Use: /theme ${choices}`
        );
        return;
      }
      try {
        handlers.selectPluginTheme(null);
        const next = await applyTheme(requested);
        store.addSystemMessage(
          `Theme set to ${formatThemeLabel(next.mode, next.resolved)}.`
        );
      } catch (error: unknown) {
        store.addSystemMessage(
          `Failed to update theme: ${errorMessage(error)}`
        );
      }
      return;
    }
    case "/new":
      handlers.stopGoalMode();
      store.resetConversation();
      store.addSystemMessage("Started a new conversation.");
      return;
    case "/compact": {
      if (state.busy) {
        store.addSystemMessage(
          "Cannot compact context while a run is active. Wait for it to finish or press Ctrl+C."
        );
        return;
      }
      const focus = args.join(" ").trim() || undefined;
      if (managementController?.compactSession && state.sessionId) {
        store.addSystemMessage(
          focus
            ? `Compacting session context (focus: ${focus})…`
            : "Compacting session context…"
        );
        try {
          const result = await managementController.compactSession({
            sessionId: state.sessionId,
            ...(focus ? { focus } : {})
          });
          onManagementUpdate?.(result.snapshot);
          const updatedMeta = result.snapshot.sessions?.find(
            (item) => item.id === result.sessionId
          );
          store.setContextCompaction(
            result.summary || null,
            updatedMeta?.compactedUpToSeq ??
              state.compactedMessages + result.compactedCount
          );
          if (pluginRegistry) {
            void pluginRegistry
              .runHooks("session/compact", {
                sessionId: result.sessionId,
                focus,
                summary: result.summary,
                tokensBefore: result.tokensBefore,
                tokensAfter: result.tokensAfter,
                strategy: result.strategy
              })
              .catch(() => undefined);
          }
          if (result.strategy === "noop") {
            store.addSystemMessage(
              `Context is already compact (~${formatTokenCount(result.tokensAfter)} tokens).`
            );
            return;
          }
          const savedPct =
            result.tokensBefore > 0
              ? Math.round((result.savedTokens / result.tokensBefore) * 100)
              : 0;
          const modeLabel =
            result.strategy === "llm"
              ? "LLM semantic summary"
              : "structured summary";
          const preview = result.summary.split("\n").slice(0, 6).join("\n");
          store.addSystemMessage(
            [
              `Compacted ${result.compactedCount} messages via ${modeLabel}: ${formatTokenCount(result.tokensBefore)} → ${formatTokenCount(result.tokensAfter)} tokens (saved ${formatTokenCount(result.savedTokens)}, ${savedPct}%).`,
              ...(preview ? ["", preview] : [])
            ].join("\n")
          );
        } catch (error: unknown) {
          store.addSystemMessage(
            `Context compaction failed: ${errorMessage(error)}`
          );
        }
        return;
      }

      // In-memory compaction when no persisted session is active yet.
      const conversational = state.transcript.filter(
        (entry) =>
          entry.kind === "user" ||
          entry.kind === "planner" ||
          entry.kind === "error"
      );
      const alreadyCompacted = Math.min(
        state.compactedMessages,
        conversational.length
      );
      const uncompacted = conversational.slice(alreadyCompacted);
      if (uncompacted.length === 0) {
        store.addSystemMessage("No conversation messages to compact yet.");
        return;
      }
      const keepRecent = Math.min(
        2,
        Math.max(1, Math.floor(uncompacted.length / 3))
      );
      const toCompact =
        uncompacted.length > keepRecent
          ? uncompacted.slice(0, uncompacted.length - keepRecent)
          : uncompacted;
      const tokensBefore =
        (state.contextSummary ? estimateTokens(state.contextSummary) : 0) +
        uncompacted.reduce(
          (sum, entry) =>
            sum +
            estimateMessageTokens({
              kind: entry.kind,
              content: entry.text,
              ...(entry.taskId ? { taskId: entry.taskId } : {})
            }),
          0
        );
      const nextSummary = buildFallbackSemanticSummary(
        state.contextSummary,
        toCompact.map((entry, idx) => ({
          id: entry.id,
          sessionId: state.sessionId ?? "memory",
          runId: state.runId,
          seq: alreadyCompacted + idx + 1,
          kind: entry.kind,
          taskId: entry.taskId ?? null,
          content: entry.text,
          createdAt: entry.createdAt
        })),
        1_200
      );
      const retained = uncompacted.slice(toCompact.length);
      const tokensAfter =
        estimateTokens(nextSummary) +
        retained.reduce(
          (sum, entry) =>
            sum +
            estimateMessageTokens({
              kind: entry.kind,
              content: entry.text,
              ...(entry.taskId ? { taskId: entry.taskId } : {})
            }),
          0
        );
      const savedTokens = Math.max(0, tokensBefore - tokensAfter);
      const savedPct =
        tokensBefore > 0 ? Math.round((savedTokens / tokensBefore) * 100) : 0;
      store.setContextCompaction(
        nextSummary,
        alreadyCompacted + toCompact.length
      );
      store.addSystemMessage(
        `Compacted ${toCompact.length} messages via structured summary: ${formatTokenCount(tokensBefore)} → ${formatTokenCount(tokensAfter)} tokens (saved ${formatTokenCount(savedTokens)}, ${savedPct}%).`
      );
      return;
    }
    case "/sessions":
      togglePanel("sessions");
      return;
    case "/files":
      togglePanel("files");
      return;
    case "/terminal":
      togglePanel("terminal");
      return;
    case "/status":
      store.addSystemMessage(
        statusText(state, handlers.getScheduleSnapshot(), handlers.getGoalMode())
      );
      return;
    case "/workers":
      store.addSystemMessage(workersText(state));
      return;
    case "/settings":
      openSettings();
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
    case "/plugins":
      if (args[0]?.toLowerCase() === "status") {
        store.addSystemMessage(pluginHelpText(pluginRegistry));
      } else {
        switchTab("plugins");
      }
      return;
    case "/memory":
    case "/memories":
      switchTab("memory");
      return;
    case "/remember": {
      if (!managementController?.addMemory) {
        store.addSystemMessage("Memory storage is not connected.");
        return;
      }
      const parsed = parseRememberArgs(args, cwd, state.sessionId);
      if (parsed.content.length === 0) {
        store.addSystemMessage(
          "Usage: /remember [--global|--session] [--pref|--decision|--lesson] <memory text>"
        );
        return;
      }
      try {
        const next = await managementController.addMemory(parsed);
        onManagementUpdate?.(next);
        store.addSystemMessage(
          `Remembered [${parsed.scope}/${parsed.kind}]: ${parsed.content}`
        );
      } catch (error: unknown) {
        store.addSystemMessage(
          `Failed to save memory: ${errorMessage(error)}`
        );
      }
      return;
    }
    case "/forget": {
      const targetId = args[0]?.trim();
      if (!targetId) {
        store.addSystemMessage("Usage: /forget <memory-id>");
        return;
      }
      if (!managementController?.deleteMemory) {
        store.addSystemMessage("Memory storage is not connected.");
        return;
      }
      try {
        const next = await managementController.deleteMemory(targetId);
        onManagementUpdate?.(next);
        store.addSystemMessage(`Forgot memory ${targetId}.`);
      } catch (error: unknown) {
        store.addSystemMessage(
          `Failed to delete memory: ${errorMessage(error)}`
        );
      }
      return;
    }
    case "/roles": {
      if (args.length === 0) {
        switchTab("roles");
        return;
      }
      // Fall through to /role subcommand handler when arguments are provided.
    }
    // eslint-disable-next-line no-fallthrough
    case "/role": {
      if (!managementController) {
        store.addSystemMessage("Role management is not connected.");
        return;
      }
      const sub = (args[0] ?? "list").trim().toLowerCase();
      if (sub === "list" || sub === "ls") {
        try {
          const snapshot = await managementController.refresh();
          onManagementUpdate?.(snapshot);
          const roles = snapshot.roles ?? [];
          if (roles.length === 0) {
            store.addSystemMessage("No role templates loaded.");
            return;
          }
          store.addSystemMessage(
            [
              `Agent Role Templates (${roles.length}):`,
              ...roles.map((r) => {
                const extras: string[] = [r.scope, r.defaultWorkspace];
                if (r.extends) extras.push(`extends:${r.extends}`);
                if (r.mcpServers.length > 0) extras.push(`mcp:${r.mcpServers.join(",")}`);
                if (r.allowedTools && r.allowedTools.length > 0) {
                  extras.push(`allow:${r.allowedTools.join(",")}`);
                }
                if (r.deniedTools && r.deniedTools.length > 0) {
                  extras.push(`deny:${r.deniedTools.join(",")}`);
                }
                return `  ${r.id} [${extras.join(" · ")}] — ${r.description}`;
              }),
              "Use /role show <id>, /role save <id> [--global], /role create <id> [opts] <persona>, /role delete <id>, or /roles for Settings UI."
            ].join("\n")
          );
        } catch (error: unknown) {
          store.addSystemMessage(`Failed to list roles: ${errorMessage(error)}`);
        }
        return;
      }
      if (sub === "show" || sub === "info") {
        const targetId = args[1]?.trim();
        if (!targetId) {
          store.addSystemMessage("Usage: /role show <id>");
          return;
        }
        try {
          const snapshot = await managementController.refresh();
          onManagementUpdate?.(snapshot);
          const role = (snapshot.roles ?? []).find((r) => r.id === targetId);
          if (!role) {
            store.addSystemMessage(`Role "${targetId}" not found.`);
            return;
          }
          store.addSystemMessage(
            [
              `Role: ${role.name} (${role.id})`,
              `Scope: ${role.scope}${role.sourcePath ? ` (${role.sourcePath})` : ""} · Kind: ${role.kind}${role.extends ? ` · Extends: ${role.extends}` : ""}`,
              `Workspace: ${role.defaultWorkspace} · Peers: ${role.canMessagePeers ? "yes" : "no"}${role.harness ? ` · Harness: ${role.harness}` : ""}${role.model ? ` · Model: ${role.model}` : ""}`,
              `MCP Servers: ${role.mcpServers.length > 0 ? role.mcpServers.join(", ") : "(none)"}`,
              `Allowed Tools: ${role.allowedTools && role.allowedTools.length > 0 ? role.allowedTools.join(", ") : "(any)"}`,
              `Denied Tools: ${role.deniedTools && role.deniedTools.length > 0 ? role.deniedTools.join(", ") : "(none)"}`,
              `When to use: ${role.whenToUse}`,
              `Persona: ${role.persona}`,
              ...(role.constraints.length > 0
                ? ["Constraints:", ...role.constraints.map((c) => `  - ${c}`)]
                : []),
              ...(role.checklist.length > 0
                ? ["Checklist:", ...role.checklist.map((c) => `  - ${c}`)]
                : [])
            ].join("\n")
          );
        } catch (error: unknown) {
          store.addSystemMessage(`Failed to inspect role: ${errorMessage(error)}`);
        }
        return;
      }
      if (sub === "save") {
        const rest = args.slice(1);
        const isGlobal = rest.includes("--global") || rest.includes("--user");
        const targetId = rest.find((tok) => !tok.startsWith("--"))?.trim();
        if (!targetId) {
          store.addSystemMessage("Usage: /role save <id> [--global]");
          return;
        }
        if (!managementController.saveRole) {
          store.addSystemMessage("Role persistence is not connected.");
          return;
        }
        try {
          const scope = isGlobal ? "user" : "workspace";
          const next = await managementController.saveRole(targetId, scope);
          onManagementUpdate?.(next);
          const saved = (next.roles ?? []).find((r) => r.id === targetId);
          store.addSystemMessage(
            `Saved role "${targetId}" to ${scope}${saved?.sourcePath ? ` (${saved.sourcePath})` : ""}.`
          );
        } catch (error: unknown) {
          store.addSystemMessage(`Failed to save role: ${errorMessage(error)}`);
        }
        return;
      }
      if (sub === "delete" || sub === "rm") {
        const rest = args.slice(1);
        const targetScope = rest.includes("--global") || rest.includes("--user")
          ? "user"
          : rest.includes("--ephemeral")
            ? "ephemeral"
            : rest.includes("--project") || rest.includes("--workspace")
              ? "workspace"
              : undefined;
        const targetId = rest.find((tok) => !tok.startsWith("--"))?.trim();
        if (!targetId) {
          store.addSystemMessage("Usage: /role delete <id> [--global|--project|--ephemeral]");
          return;
        }
        if (!managementController.deleteRole) {
          store.addSystemMessage("Role deletion is not connected.");
          return;
        }
        try {
          const next = await managementController.deleteRole(targetId, targetScope);
          onManagementUpdate?.(next);
          store.addSystemMessage(`Deleted role "${targetId}".`);
        } catch (error: unknown) {
          store.addSystemMessage(`Failed to delete role: ${errorMessage(error)}`);
        }
        return;
      }
      if (sub === "create" || sub === "new") {
        if (!managementController.createRole) {
          store.addSystemMessage("Role creation is not connected.");
          return;
        }
        const parsed = parseRoleCreateArgs(args.slice(1));
        if (!parsed) {
          store.addSystemMessage(
            "Usage: /role create <id> [--extends worker|researcher|reviewer] [--workspace readonly|shared|isolated] [--tools a,b] [--deny x,y] [--mcp s1,s2] [--harness h] [--model m] [--global|--ephemeral] <persona>"
          );
          return;
        }
        try {
          const next = await managementController.createRole(parsed);
          onManagementUpdate?.(next);
          store.addSystemMessage(
            `Created role "${parsed.id}" (${parsed.scope ?? "workspace"}, extends ${parsed.extends ?? "worker"}).`
          );
        } catch (error: unknown) {
          store.addSystemMessage(`Failed to create role: ${errorMessage(error)}`);
        }
        return;
      }
      store.addSystemMessage(
        "Usage: /role [list | show <id> | create <id> [opts] <persona> | save <id> [--global] | delete <id>]"
      );
      return;
    }
    case "/help":
      store.addSystemMessage(helpText(pluginRegistry));
      return;
    case "/quit":
    case "/exit":
      quit();
      return;
    default: {
      const pluginCommand = pluginRegistry
        ?.list("command")
        .find((candidate) => candidate.name === command.slice(1));
      if (pluginCommand) {
        try {
          const result = await pluginCommand.execute(args.join(" "));
          store.addSystemMessage(
            formatPluginCommandResult(pluginCommand.name, result)
          );
        } catch (error: unknown) {
          store.addSystemMessage(
            `Plugin command ${pluginCommand.name} failed: ${errorMessage(error)}`
          );
        }
        return;
      }
      store.addSystemMessage(
        `Unknown command: ${command}${args.length > 0 ? ` ${args.join(" ")}` : ""}. Type /help for commands.`
      );
    }
  }
}

export async function applyPluginGoalHooks(
  goal: string,
  cwd: string,
  pluginRegistry?: PluginRegistry
): Promise<string> {
  if (!pluginRegistry) return goal;
  const payload = await pluginRegistry.runHooks<{ goal: string; cwd: string }>(
    "tui/goal.submitted",
    { goal, cwd }
  );
  return typeof payload?.goal === "string" && payload.goal.trim().length > 0
    ? payload.goal.trim()
    : goal;
}

export function formatPluginCommandResult(
  name: string,
  result: unknown
): string {
  if (typeof result === "string" && result.trim().length > 0) return result;
  if (result === undefined || result === null) {
    return `Plugin command ${name} completed.`;
  }
  try {
    return `${name}: ${JSON.stringify(result)}`.slice(0, 8_000);
  } catch {
    return `Plugin command ${name} completed.`;
  }
}

export function pluginHelpText(pluginRegistry?: PluginRegistry): string {
  if (!pluginRegistry) return "No plugin registry is connected.";
  const panels = pluginRegistry.list("panel");
  const commands = pluginRegistry.list("command");
  const tools = pluginRegistry.list("tool");
  const harnesses = pluginRegistry.list("harness");
  const themes = pluginRegistry.list("theme");
  const renderers = pluginRegistry.list("renderer");
  return [
    `Plugins: ${panels.length} panels · ${commands.length} commands · ${tools.length} tools · ${harnesses.length} harnesses · ${themes.length} themes · ${renderers.length} renderers`,
    commands.length > 0
      ? `Commands: ${commands.map((command) => `/${command.name}`).join(", ")}`
      : "No plugin commands loaded.",
    panels.length > 0
      ? `Panels: ${panels.map((panel) => `${panel.title} (${panel.location})`).join(", ")}`
      : "No plugin panels loaded.",
    ...(themes.length > 0
      ? [`Themes: ${themes.map((theme) => theme.name).join(", ")}`]
      : []),
    "Use the plugin pane buttons in the header; Ctrl+W or Esc closes the active pane."
  ].join("\n");
}

export function formatBoardAndTopologyText(state: TuiState): string {
  const board = state.sharedBoard;
  const tree = state.recruitmentTree;
  const retired = new Set(state.retiredTasks);
  const lines: string[] = [];

  const activeWorkers = state.workers.filter(
    (w) => w.status === "running" || w.status === "assigned"
  ).length;
  lines.push(
    `Team Topology: ${state.workers.length} total (${activeWorkers} active · ${retired.size} retired · ${tree.length} recruited)`
  );
  if (tree.length > 0) {
    for (const edge of tree) {
      const tag = retired.has(edge.taskId) ? " [retired]" : "";
      lines.push(
        `  ${"  ".repeat(Math.max(0, edge.depth - 1))}${edge.parentTaskId} → ${edge.taskId} (${edge.role}, depth ${edge.depth})${tag}: ${edge.title}`
      );
    }
  } else {
    lines.push("  (no dynamic recruitment edges yet)");
  }

  if (!board) {
    lines.push("Shared Board: idle (no claims or notes in this run).");
    return lines.join("\n");
  }

  lines.push(
    `Shared Board: ${board.activeClaims.length} active claims (${board.withdrawnClaimCount} withdrawn) · ${board.activeNotes.length} active notes (${board.supersededNoteCount} superseded)`
  );
  if (board.activeClaims.length > 0) {
    lines.push("Active Claims:");
    for (const claim of board.activeClaims) {
      const filesPart =
        claim.files.length > 0 ? ` [${claim.files.join(", ")}]` : "";
      lines.push(
        `  - ${claim.id} (${claim.ownerTaskId}) ${claim.scope}${filesPart}: ${claim.summary}`
      );
    }
    lines.push("Tip: /board withdraw <claimId> to release an erroneous claim.");
  }
  if (board.activeNotes.length > 0) {
    lines.push("Curated Notes:");
    for (const note of board.activeNotes.slice(-10)) {
      lines.push(
        `  - [${note.kind}] ${note.topic} (${note.authorTaskId}): ${oneLine(note.content).slice(0, 140)}`
      );
    }
  }
  return lines.join("\n");
}

export function statusText(
  state: TuiState,
  schedules?: ScheduleSnapshot,
  goalMode?: GoalModeState | null
): string {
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
    ...(state.budget?.limitUSD !== undefined
      ? [
          `Budget: $${state.budget.spentUSD.toFixed(2)} / $${state.budget.limitUSD.toFixed(2)}`
        ]
      : []),
    `Tasks: ${completed}/${state.tasks.length} completed, ${running} running, ${failed} failed`,
    `Workers: ${state.workers.length}`,
    ...(goalMode
      ? [
          `Goal Mode: ${goalMode.status} (round ${goalMode.currentRound}/${goalMode.maxRounds}) — ${oneLine(goalMode.objective).slice(0, 64)}`
        ]
      : []),
    ...(schedules && schedules.activeCount > 0
      ? [
          `Schedules: ${schedules.activeCount} active (${schedules.jobs.length} total)`
        ]
      : []),
    `Planner: ${state.plannerHarness} · ${state.protocolVersion}`
  ].join("\n");
}

export function workersText(state: TuiState): string {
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

export function buildBtwSessionSnapshot(
  state: TuiState,
  activeActor: ActiveActorInfo | null,
  elapsedLabel: string
): string {
  const lines: string[] = [];
  lines.push(
    `Run status: ${state.runStatus}${state.busy ? " (busy)" : " (idle)"}${
      state.busy ? ` · elapsed ${elapsedLabel}` : ""
    }`
  );
  if (activeActor) {
    lines.push(
      `Active actor: ${activeActor.roleLabel} — ${activeActor.detail}`
    );
  }
  if (state.sessionTitle || state.sessionId) {
    lines.push(
      `Task group: ${state.sessionTitle ?? "(untitled)"} (${state.sessionId ?? state.runId ?? "local"})`
    );
  }
  if (state.queuedPrompts.length > 0) {
    lines.push(
      `Queued prompts (${state.queuedPrompts.length}): ${state.queuedPrompts
        .map((item) => `${item.mode === "steer" ? "[steer] " : ""}${item.text}`)
        .join(" | ")}`
    );
  }
  if (state.tasks.length > 0) {
    lines.push("Tasks:");
    for (const task of state.tasks) {
      lines.push(`- ${task.id} [${task.status}] (${task.role}): ${task.title}`);
    }
  }
  if (state.workers.length > 0) {
    lines.push("Workers:");
    for (const worker of state.workers) {
      const snippet = oneLine(worker.recentOutput).slice(0, 220);
      lines.push(
        `- ${worker.taskId} [${worker.status}${worker.stalled ? " · STALLED" : ""}] (${worker.role}): ${worker.title}${
          worker.stallReason ? ` | stall: ${worker.stallReason}` : ""
        }${snippet ? ` | recent: ${snippet}` : ""}`
      );
    }
  }
  const recentMessages = state.transcript.slice(-6);
  if (recentMessages.length > 0) {
    lines.push("Recent conversation:");
    for (const entry of recentMessages) {
      lines.push(`- [${entry.kind}] ${oneLine(entry.text).slice(0, 220)}`);
    }
  }
  return lines.join("\n");
}

export function buildLocalBtwFallback(
  question: string,
  state: TuiState,
  activeActor: ActiveActorInfo | null,
  elapsedLabel: string
): string {
  const completed = state.tasks.filter(
    (task) => task.status === "completed"
  ).length;
  const running = state.tasks.filter(
    (task) => task.status === "running" || task.status === "assigned"
  );
  const parts: string[] = [
    activeActor
      ? `${activeActor.roleLabel} is active (${activeActor.detail}, ${elapsedLabel}).`
      : `Session is ${state.runStatus}${state.busy ? ` (${elapsedLabel})` : ""}.`
  ];
  if (state.tasks.length > 0) {
    parts.push(
      `Tasks: ${completed}/${state.tasks.length} done${
        running.length > 0
          ? `; running: ${running.map((t) => `${t.id}(${t.role})`).join(", ")}`
          : ""
      }.`
    );
  }
  if (state.queuedPrompts.length > 0) {
    parts.push(`Queued prompts: ${state.queuedPrompts.length}.`);
  }
  const latestWorker = state.workers.find(
    (worker) =>
      worker.status === "running" && worker.recentOutput.trim().length > 0
  );
  if (latestWorker) {
    parts.push(
      `${latestWorker.taskId} recent: ${oneLine(latestWorker.recentOutput).slice(0, 140)}`
    );
  }
  if (question && parts.length === 1 && state.tasks.length === 0) {
    parts.push(`Question: ${question}`);
  }
  return parts.join(" ");
}

export function helpText(pluginRegistry?: PluginRegistry): string {
  const pluginCommands = pluginRegistry?.list("command") ?? [];
  return [
    "Commands: /new, /compact [focus], /role [list|show|create|save|delete], /board [withdraw <id>], /goal [opts] <obj>, /schedule <spec> <prompt>, /steer <text>, /queue [text|clear], /btw [q], /worker [id], /planner, /status, /workers, /remember, /forget, /theme, /settings, /help, /quit",
    ...(pluginCommands.length > 0
      ? [
          `Plugin commands: ${pluginCommands.map((command) => `/${command.name}`).join(", ")}`
        ]
      : []),
    'Goal & Schedule: /goal [--max N] [--verify "<cmd>"] <obj> (pause/resume/stop) · /schedule in|at|every|cron (list/pause/resume/run/cancel).',
    "Settings: /settings, /dashboard, /config, /agents, /roles, /runs, /plugins, /memory ([ / ] switch, Esc Chat).",
    "Busy: Enter steers (after current tool call) · Tab queues (after turn) · /btw observes without interrupting.",
    "Task Groups: Ctrl+B Sessions shows nested workers; click or /worker <id> to chat directly (/planner returns).",
    "Editing: Ctrl+A/E start/end · Ctrl+U/K kill · Ctrl+W word · Ctrl+D/H del · Ctrl+J newline.",
    "Docks & Nav: Ctrl+B sessions · Ctrl+O files · Ctrl+T terminal · Ctrl+R refresh · PgUp/PgDn scroll.",
    "Control: Ctrl+C cancels while busy (otherwise exits) · Permission dialog: ↑/↓ select, Enter confirm, Esc cancel."
  ].join("\n");
}

export function parseRememberArgs(
  args: readonly string[],
  cwd: string,
  sessionId: string | null
): {
  scope: TuiMemoryScope;
  scopeKey: string;
  kind: TuiMemoryKind;
  content: string;
} {
  let scope: TuiMemoryScope = "project";
  let kind: TuiMemoryKind = "fact";
  const words: string[] = [];

  for (const arg of args) {
    if (arg === "--global") {
      scope = "global";
    } else if (arg === "--session") {
      scope = "session";
    } else if (arg === "--project") {
      scope = "project";
    } else if (arg === "--pref" || arg === "--preference") {
      kind = "preference";
    } else if (arg === "--decision") {
      kind = "decision";
    } else if (arg === "--lesson") {
      kind = "lesson";
    } else {
      words.push(arg);
    }
  }

  const scopeKey =
    scope === "global" ? "" : scope === "session" ? (sessionId ?? cwd) : cwd;

  return {
    scope,
    scopeKey,
    kind,
    content: words.join(" ").trim()
  };
}

export function parseRoleCreateArgs(
  args: readonly string[]
): TuiRoleCreateInput | null {
  const id = args[0]?.trim().toLowerCase();
  if (!id || id.startsWith("--")) return null;

  let extendsRole: string | undefined;
  let defaultWorkspace: "readonly" | "shared" | "isolated" | undefined;
  let allowedTools: string[] | undefined;
  let deniedTools: string[] | undefined;
  let mcpServers: string[] | undefined;
  let harness: string | undefined;
  let model: string | undefined;
  let scope: "workspace" | "user" | "ephemeral" = "workspace";
  const words: string[] = [];

  for (let i = 1; i < args.length; i += 1) {
    const token = args[i] ?? "";
    const next = args[i + 1];
    if (token === "--global" || token === "--user") {
      scope = "user";
    } else if (token === "--ephemeral") {
      scope = "ephemeral";
    } else if (
      token === "--workspace" &&
      (next === "readonly" || next === "shared" || next === "isolated")
    ) {
      defaultWorkspace = next;
      i += 1;
    } else if (token === "--project" || token === "--workspace") {
      scope = "workspace";
    } else if (token === "--extends" && next) {
      extendsRole = next.trim().toLowerCase();
      i += 1;
    } else if (
      token === "--workspace-mode" &&
      (next === "readonly" || next === "shared" || next === "isolated")
    ) {
      defaultWorkspace = next;
      i += 1;
    } else if (
      token === "--ws" &&
      (next === "readonly" || next === "shared" || next === "isolated")
    ) {
      defaultWorkspace = next;
      i += 1;
    } else if (token === "--tools" && next) {
      allowedTools = next
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean);
      i += 1;
    } else if (token === "--deny" && next) {
      deniedTools = next
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean);
      i += 1;
    } else if (token === "--mcp" && next) {
      mcpServers = next
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean);
      i += 1;
    } else if (token === "--harness" && next) {
      harness = next.trim();
      i += 1;
    } else if (token === "--model" && next) {
      model = next.trim();
      i += 1;
    } else {
      words.push(token);
    }
  }

  const persona = words.join(" ").trim();
  if (!persona) return null;

  return {
    id,
    persona,
    description: persona.slice(0, 180),
    ...(extendsRole ? { extends: extendsRole } : {}),
    ...(defaultWorkspace ? { defaultWorkspace } : {}),
    ...(allowedTools && allowedTools.length > 0 ? { allowedTools } : {}),
    ...(deniedTools && deniedTools.length > 0 ? { deniedTools } : {}),
    ...(mcpServers && mcpServers.length > 0 ? { mcpServers } : {}),
    ...(harness ? { harness } : {}),
    ...(model ? { model } : {}),
    scope
  };
}
