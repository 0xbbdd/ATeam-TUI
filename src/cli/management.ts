import { join } from "node:path";
import {
  checkHarness,
  installHarness,
  mergeHarnesses,
  updateHarness,
  type HarnessInstallResult
} from "../adapters/index.js";
import type { HarnessDescriptor } from "../adapters/types.js";
import {
  DEFAULT_PLUGIN_AUTO_UPDATE,
  checkAllPluginUpdates,
  discoverPluginPackages,
  pinPluginVersion,
  readPluginState,
  rollbackPlugin,
  setPluginAutoUpdate,
  setPluginEnabled,
  unpinPluginVersion,
  updateAllPlugins,
  updatePlugin,
  type PluginHost,
  type PluginRegistry,
  type PluginStatus
} from "../plugins/index.js";
import {
  ateamHome,
  globalDatabasePath,
  readGlobalConfig,
  writeGlobalConfig
} from "../config/index.js";
import type { AgentBinding, TeamConfig } from "../config/schema.js";
import { MemoryManager } from "../memory/manager.js";
import {
  RoleRegistry,
  mcpServerName,
  type RoleTemplate
} from "../orchestrator/roles.js";
import {
  SessionManager,
  type ContextSummarizer
} from "../session/index.js";
import { SqliteRunStore } from "../storage/store.js";
import type {
  TuiAgentStatus,
  TuiCompactSessionInput,
  TuiCompactSessionResult,
  TuiManagementController,
  TuiManagementSnapshot,
  TuiManagementUpdate,
  TuiMemoryInput,
  TuiMemoryRecord,
  TuiPermissionPolicy,
  TuiPluginAutoUpdateConfig,
  TuiPluginStatus,
  TuiRoleCreateInput,
  TuiRoleTemplateSummary,
  TuiSessionDetail,
  TuiSessionSummary,
  TuiThemeMode
} from "../tui/index.js";

export interface ManagementControllerOptions {
  configPath: string;
  cwd?: string;
  databasePath?: string;
  pluginHost?: PluginHost;
  pluginRegistry?: PluginRegistry;
  pluginRoot?: string;
  roleRegistry?: RoleRegistry;
  install?: (descriptor: HarnessDescriptor) => Promise<HarnessInstallResult>;
  update?: (descriptor: HarnessDescriptor) => Promise<HarnessInstallResult>;
  summarizeContext?: ContextSummarizer;
}

export function createManagementController(
  options: ManagementControllerOptions
): TuiManagementController {
  const databasePath = options.databasePath ?? globalDatabasePath();
  const install = options.install ?? installHarness;
  const update = options.update ?? updateHarness;
  const pluginRegistry = options.pluginHost?.registry ?? options.pluginRegistry;
  const resolvePluginRoot = (): string =>
    options.pluginHost?.root ?? options.pluginRoot ?? join(ateamHome(), "plugins");
  const roles =
    options.roleRegistry ??
    new RoleRegistry({
      cwd: options.cwd ?? process.cwd(),
      userHomeDir: ateamHome()
    });
  const registeredPluginRoleIds = new Set<string>();
  const syncRoles = (config: TeamConfig): RoleRegistry => {
    for (const [name, server] of Object.entries(config.mcpServers)) {
      roles.registerMcpServer(name, server);
    }
    const pluginRoles =
      pluginRegistry?.list("role").map((item) => item.template) ?? [];
    const nextPluginIds = new Set(pluginRoles.map((role) => role.id));
    for (const previousId of registeredPluginRoleIds) {
      if (!nextPluginIds.has(previousId)) {
        roles.unregisterPluginRole(previousId);
        registeredPluginRoleIds.delete(previousId);
      }
    }
    for (const pluginRole of pluginRoles) {
      roles.registerPluginRole(pluginRole);
      registeredPluginRoleIds.add(pluginRole.id);
    }
    roles.reloadFromDisk();
    return roles;
  };
  const allHarnesses = (config: TeamConfig): HarnessDescriptor[] => {
    const pluginHarnesses =
      pluginRegistry?.list("harness").map((item) => item.descriptor) ?? [];
    return mergeHarnesses([...config.harnesses, ...pluginHarnesses]);
  };
  const readPluginsSnapshot = async (): Promise<{
    pluginRoot: string;
    plugins: TuiPluginStatus[];
    pluginAutoUpdate: TuiPluginAutoUpdateConfig;
  }> => {
    if (options.pluginHost) {
      const snapshot = options.pluginHost.snapshot ?? (await options.pluginHost.load());
      const auto = snapshot.autoUpdate ?? options.pluginHost.autoUpdateConfig;
      return {
        pluginRoot: snapshot.root,
        plugins: snapshot.plugins.map(toTuiPluginStatus),
        pluginAutoUpdate: {
          enabled: auto.enabled,
          intervalMinutes: auto.intervalMinutes,
          autoApply: auto.autoApply,
          ...(auto.lastCheckedAt ? { lastCheckedAt: auto.lastCheckedAt } : {})
        }
      };
    }
    const root = resolvePluginRoot();
    const discovery = await discoverPluginPackages(root);
    const state = await readPluginState(root);
    const disabled = new Set(state.disabled);
    const auto = state.autoUpdate ?? DEFAULT_PLUGIN_AUTO_UPDATE;
    const plugins: TuiPluginStatus[] = [
      ...discovery.plugins.map((plugin) => {
        const record = state.records?.[plugin.manifest.id];
        const pinnedVersion =
          state.pinned?.[plugin.manifest.id] ?? record?.pinnedVersion;
        const availableVersion = record?.availableVersion;
        return {
          id: plugin.manifest.id,
          version: plugin.manifest.version,
          path: plugin.directory,
          builtin: false,
          enabled: !disabled.has(plugin.manifest.id),
          loaded: false,
          contributionCount: 0,
          ...(plugin.manifest.ateamVersion
            ? { ateamVersion: plugin.manifest.ateamVersion }
            : {}),
          sourceType: plugin.manifest.source?.type ?? ("none" as const),
          ...(pinnedVersion ? { pinnedVersion } : {}),
          ...(availableVersion ? { availableVersion, updatable: true } : {}),
          ...(record?.previousVersion
            ? { previousVersion: record.previousVersion }
            : {}),
          ...(record?.backupPath ? { rollbackAvailable: true } : {})
        };
      }),
      ...discovery.errors.map((error) => ({
        id: error.directory.split(/[\\/]/).at(-1) ?? error.directory,
        version: null,
        path: error.directory,
        builtin: false,
        enabled: true,
        loaded: false,
        contributionCount: 0,
        error: error.error
      }))
    ].sort((left, right) => left.id.localeCompare(right.id));
    return {
      pluginRoot: root,
      plugins,
      pluginAutoUpdate: {
        enabled: auto.enabled,
        intervalMinutes: auto.intervalMinutes,
        autoApply: auto.autoApply,
        ...(auto.lastCheckedAt ? { lastCheckedAt: auto.lastCheckedAt } : {})
      }
    };
  };

  const refresh = async (): Promise<TuiManagementSnapshot> => {
    const config = readGlobalConfig(options.configPath);
    const harnesses = allHarnesses(config);
    const agents: TuiAgentStatus[] = harnesses.map((harness) => {
      const health = checkHarness(harness);
      return {
        id: harness.id,
        name: harness.name,
        protocol: harness.protocol,
        installed: health.installed,
        command: [harness.command, ...harness.args].join(" "),
        updateAvailable: health.installed && harness.update !== undefined,
        installable: harness.install !== undefined,
        ...(harness.install === undefined
          ? {}
          : {
              installCommand: [
                harness.install.command,
                ...harness.install.args
              ].join(" ")
            }),
        updatable: harness.update !== undefined,
        ...(harness.update === undefined
          ? {}
          : {
              updateCommand: [
                harness.update.command,
                ...harness.update.args
              ].join(" ")
            }),
        ...(health.error === undefined ? {} : { error: health.error })
      };
    });
    const store = new SqliteRunStore(databasePath);
    let runs;
    let sessions: TuiSessionSummary[];
    let memories: TuiMemoryRecord[];
    try {
      runs = store
        .listRuns()
        .slice(-20)
        .reverse()
        .map((run) => ({
          id: run.id,
          status: run.status,
          goal: run.goal,
          createdAt: run.createdAt,
          ...(run.summary === null ? {} : { summary: run.summary }),
          cwd: run.cwd
        }));
      const sessionManager = new SessionManager(store);
      sessions = sessionManager.listSessions({ limit: 30 }).map((session) => {
        const sessionRuns = store.listRunsBySession(session.id);
        const latestRun = sessionRuns.at(-1);
        const messages = store.listSessionMessages(session.id);
        return {
          id: session.id,
          title: session.title,
          cwd: session.cwd,
          status: latestRun?.status ?? "idle",
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          ...(session.summary === null ? {} : { summary: session.summary }),
          compactedUpToSeq: session.compactedUpToSeq,
          messageCount: messages.length
        };
      });
      const memoryManager = new MemoryManager(store);
      memories = memoryManager.list({ limit: 60 }).map((memory) => ({
        id: memory.id,
        scope: memory.scope,
        scopeKey: memory.scopeKey,
        kind: memory.kind,
        memoryKey: memory.memoryKey,
        content: memory.content,
        tags: memory.tags,
        confidence: memory.confidence,
        updatedAt: memory.updatedAt,
        lastUsedAt: memory.lastUsedAt
      }));
    } finally {
      store.close();
    }

    const pluginInfo = await readPluginsSnapshot();
    const activeRoles = syncRoles(config);

    return {
      configPath: options.configPath,
      plannerHarness: config.planner.harness,
      plannerModel: config.planner.model ?? "",
      workerHarness: config.defaultWorker.harness,
      workerModel: config.defaultWorker.model ?? "",
      permissionPolicy: toTuiPermissionPolicy(config.permissions.defaultPolicy),
      maxConcurrency: config.orchestration.maxConcurrency,
      theme: config.ui.theme,
      agents,
      roles: activeRoles.list().map(toTuiRoleSummary),
      configuredMcpServers: activeRoles.listConfiguredMcpServers(),
      runs,
      sessions,
      memories,
      pluginRoot: pluginInfo.pluginRoot,
      plugins: pluginInfo.plugins,
      pluginAutoUpdate: pluginInfo.pluginAutoUpdate
    };
  };

  return {
    refresh,
    async save(update: TuiManagementUpdate): Promise<TuiManagementSnapshot> {
      const config = readGlobalConfig(options.configPath);
      const previousDefaultWorker = config.defaultWorker;
      const workerChanged =
        previousDefaultWorker.harness !== update.workerHarness ||
        (previousDefaultWorker.model ?? "") !== update.workerModel.trim();
      const updatedWorkers = Object.fromEntries(
        Object.entries(config.workers).map(([role, binding]) => {
          if (
            !workerChanged ||
            binding === undefined ||
            !matchesBinding(binding, previousDefaultWorker)
          ) {
            return [role, binding];
          }
          return [
            role,
            withOptionalModel(
              {
                ...binding,
                harness: update.workerHarness
              },
              update.workerModel
            )
          ];
        })
      ) as TeamConfig["workers"];
      const updatedReviewer =
        workerChanged &&
        config.reviewer !== undefined &&
        matchesBinding(config.reviewer, previousDefaultWorker)
          ? withOptionalModel(
              {
                ...config.reviewer,
                harness: update.workerHarness
              },
              update.workerModel
            )
          : config.reviewer;

      const next: TeamConfig = {
        ...config,
        planner: withOptionalModel(
          {
            ...config.planner,
            harness: update.plannerHarness
          },
          update.plannerModel
        ),
        defaultWorker: withOptionalModel(
          {
            ...config.defaultWorker,
            harness: update.workerHarness
          },
          update.workerModel
        ),
        ...(updatedReviewer === undefined ? {} : { reviewer: updatedReviewer }),
        workers: updatedWorkers,
        orchestration: {
          ...config.orchestration,
          maxConcurrency: update.maxConcurrency
        },
        permissions: {
          ...config.permissions,
          defaultPolicy: fromTuiPermissionPolicy(update.permissionPolicy)
        },
        ui: {
          ...config.ui,
          ...(update.theme === undefined ? {} : { theme: update.theme })
        }
      };
      writeGlobalConfig(next, options.configPath);
      return refresh();
    },
    async setTheme(theme: TuiThemeMode): Promise<TuiManagementSnapshot> {
      const config = readGlobalConfig(options.configPath);
      const next: TeamConfig = {
        ...config,
        ui: {
          ...config.ui,
          theme
        }
      };
      writeGlobalConfig(next, options.configPath);
      return refresh();
    },
    async installAgent(id: string): Promise<TuiManagementSnapshot> {
      const config = readGlobalConfig(options.configPath);
      const harness = allHarnesses(config).find(
        (candidate) => candidate.id === id
      );
      if (!harness) {
        throw new Error(`Unknown harness: ${id}`);
      }
      await install(harness);
      return refresh();
    },
    async updateAgent(id: string): Promise<TuiManagementSnapshot> {
      const config = readGlobalConfig(options.configPath);
      const harness = allHarnesses(config).find(
        (candidate) => candidate.id === id
      );
      if (!harness) {
        throw new Error(`Unknown harness: ${id}`);
      }
      await update(harness);
      return refresh();
    },
    async installAll(): Promise<TuiManagementSnapshot> {
      const config = readGlobalConfig(options.configPath);
      const missing = allHarnesses(config).filter(
        (harness) => !checkHarness(harness).installed && harness.install !== undefined
      );
      for (const harness of missing) {
        await install(harness);
      }
      return refresh();
    },
    async setPluginEnabled(
      id: string,
      enabled: boolean
    ): Promise<TuiManagementSnapshot> {
      const root = resolvePluginRoot();
      await setPluginEnabled(root, id, enabled);
      if (options.pluginHost) {
        await options.pluginHost.reload();
      }
      return refresh();
    },
    async reloadPlugins(): Promise<TuiManagementSnapshot> {
      if (options.pluginHost) {
        await options.pluginHost.reload();
      }
      return refresh();
    },
    async checkPluginUpdates(): Promise<TuiManagementSnapshot> {
      if (options.pluginHost) {
        await options.pluginHost.checkUpdates();
      } else {
        await checkAllPluginUpdates(resolvePluginRoot());
      }
      return refresh();
    },
    async updatePlugin(id: string): Promise<TuiManagementSnapshot> {
      if (options.pluginHost) {
        await options.pluginHost.updatePlugin(id);
      } else {
        await updatePlugin(resolvePluginRoot(), id);
      }
      return refresh();
    },
    async updateAllPlugins(): Promise<TuiManagementSnapshot> {
      if (options.pluginHost) {
        await options.pluginHost.updateAllPlugins();
      } else {
        await updateAllPlugins(resolvePluginRoot());
      }
      return refresh();
    },
    async rollbackPlugin(id: string): Promise<TuiManagementSnapshot> {
      if (options.pluginHost) {
        await options.pluginHost.rollbackPlugin(id);
      } else {
        await rollbackPlugin(resolvePluginRoot(), id);
      }
      return refresh();
    },
    async togglePluginPin(id: string): Promise<TuiManagementSnapshot> {
      const root = resolvePluginRoot();
      const state = await readPluginState(root);
      const isPinned = Boolean(state.pinned?.[id]);
      if (options.pluginHost) {
        if (isPinned) await options.pluginHost.unpinPlugin(id);
        else await options.pluginHost.pinPlugin(id);
      } else {
        if (isPinned) await unpinPluginVersion(root, id);
        else await pinPluginVersion(root, id);
      }
      return refresh();
    },
    async setPluginAutoUpdate(
      patch: Partial<
        Pick<TuiPluginAutoUpdateConfig, "enabled" | "intervalMinutes" | "autoApply">
      >
    ): Promise<TuiManagementSnapshot> {
      if (options.pluginHost) {
        await options.pluginHost.setAutoUpdate(patch);
      } else {
        await setPluginAutoUpdate(resolvePluginRoot(), patch);
      }
      return refresh();
    },
    async createSession(
      cwd: string,
      title?: string
    ): Promise<TuiSessionSummary> {
      const store = new SqliteRunStore(databasePath);
      try {
        const manager = new SessionManager(store);
        const created = manager.createSession(cwd, title);
        return {
          id: created.id,
          title: created.title,
          cwd: created.cwd,
          status: "idle",
          createdAt: created.createdAt,
          updatedAt: created.updatedAt,
          ...(created.summary === null ? {} : { summary: created.summary }),
          messageCount: 0
        };
      } finally {
        store.close();
      }
    },
    async loadSession(sessionId: string): Promise<TuiSessionDetail | null> {
      const store = new SqliteRunStore(databasePath);
      try {
        const manager = new SessionManager(store);
        const detail = manager.getSessionDetail(sessionId);
        if (!detail) return null;
        const latest = detail.runs.at(-1);
        return {
          session: {
            id: detail.session.id,
            title: detail.session.title,
            cwd: detail.session.cwd,
            status: latest?.status ?? "idle",
            createdAt: detail.session.createdAt,
            updatedAt: detail.session.updatedAt,
            ...(detail.session.summary === null
              ? {}
              : { summary: detail.session.summary }),
            compactedUpToSeq: detail.session.compactedUpToSeq,
            messageCount: detail.messages.length
          },
          messages: detail.messages.map((message) => ({
            id: message.id,
            kind: message.kind,
            content: message.content,
            createdAt: message.createdAt,
            taskId: message.taskId
          })),
          ...(latest ? { latestRun: { id: latest.id, status: latest.status } } : {})
        };
      } finally {
        store.close();
      }
    },
    async deleteSession(sessionId: string): Promise<TuiManagementSnapshot> {
      const store = new SqliteRunStore(databasePath);
      try {
        const manager = new SessionManager(store);
        manager.deleteSession(sessionId);
      } finally {
        store.close();
      }
      return refresh();
    },
    async compactSession(
      input: TuiCompactSessionInput
    ): Promise<TuiCompactSessionResult> {
      const store = new SqliteRunStore(databasePath);
      let result;
      try {
        const manager = new SessionManager(
          store,
          options.summarizeContext
            ? { summarizer: options.summarizeContext }
            : {}
        );
        result = await manager.compactSession(input.sessionId, {
          force: true,
          ...(input.focus ? { focus: input.focus } : {}),
          ...(input.keepRecent !== undefined
            ? { keepRecent: input.keepRecent }
            : {})
        });
      } finally {
        store.close();
      }
      const snapshot = await refresh();
      return {
        sessionId: result.sessionId,
        strategy: result.strategy,
        compactedCount: result.compactedCount,
        retainedCount: result.retainedCount,
        tokensBefore: result.tokensBefore,
        tokensAfter: result.tokensAfter,
        savedTokens: result.savedTokens,
        summary: result.summary,
        snapshot
      };
    },
    async addMemory(input: TuiMemoryInput): Promise<TuiManagementSnapshot> {
      const store = new SqliteRunStore(databasePath);
      try {
        const manager = new MemoryManager(store);
        manager.remember({
          scope: input.scope,
          ...(input.scopeKey === undefined ? {} : { scopeKey: input.scopeKey }),
          kind: input.kind,
          ...(input.memoryKey === undefined ? {} : { memoryKey: input.memoryKey }),
          content: input.content,
          ...(input.tags === undefined ? {} : { tags: input.tags })
        });
      } finally {
        store.close();
      }
      return refresh();
    },
    async deleteMemory(id: string): Promise<TuiManagementSnapshot> {
      const store = new SqliteRunStore(databasePath);
      try {
        const manager = new MemoryManager(store);
        manager.delete(id);
      } finally {
        store.close();
      }
      return refresh();
    },
    async createRole(input: TuiRoleCreateInput): Promise<TuiManagementSnapshot> {
      const config = readGlobalConfig(options.configPath);
      const activeRoles = syncRoles(config);
      const payload = {
        id: input.id,
        ...(input.name ? { name: input.name } : {}),
        ...(input.extends ? { extends: input.extends } : {}),
        ...(input.description ? { description: input.description } : {}),
        ...(input.whenToUse ? { whenToUse: input.whenToUse } : {}),
        persona: input.persona,
        ...(input.constraints ? { constraints: input.constraints } : {}),
        ...(input.checklist ? { checklist: input.checklist } : {}),
        ...(input.defaultWorkspace
          ? { defaultWorkspace: input.defaultWorkspace }
          : {}),
        ...(input.allowedTools ? { allowedTools: input.allowedTools } : {}),
        ...(input.deniedTools ? { deniedTools: input.deniedTools } : {}),
        ...(input.mcpServers ? { mcpServers: input.mcpServers } : {}),
        ...(input.harness || input.model
          ? {
              binding: {
                ...(input.harness ? { harness: input.harness } : {}),
                ...(input.model ? { model: input.model } : {})
              }
            }
          : {})
      };
      if (input.scope === "ephemeral") {
        activeRoles.registerEphemeral(payload);
      } else {
        activeRoles.saveRole(payload, input.scope ?? "workspace");
      }
      return refresh();
    },
    async saveRole(
      id: string,
      scope: "workspace" | "user"
    ): Promise<TuiManagementSnapshot> {
      const config = readGlobalConfig(options.configPath);
      const activeRoles = syncRoles(config);
      activeRoles.saveRole(id, scope);
      return refresh();
    },
    async deleteRole(
      id: string,
      scope?: "workspace" | "user" | "ephemeral"
    ): Promise<TuiManagementSnapshot> {
      const config = readGlobalConfig(options.configPath);
      const activeRoles = syncRoles(config);
      activeRoles.deleteRole(id, scope);
      return refresh();
    }
  };
}

function toTuiRoleSummary(template: RoleTemplate): TuiRoleTemplateSummary {
  return {
    id: template.id,
    name: template.name,
    ...(template.extends ? { extends: template.extends } : {}),
    kind: template.kind,
    description: template.description,
    whenToUse: template.whenToUse,
    persona: template.persona,
    constraints: [...template.constraints],
    checklist: [...template.checklist],
    defaultWorkspace: template.defaultWorkspace,
    ...(template.allowedTools
      ? { allowedTools: [...template.allowedTools] }
      : {}),
    ...(template.deniedTools ? { deniedTools: [...template.deniedTools] } : {}),
    mcpServers: template.mcpServers.map(mcpServerName),
    canMessagePeers: template.canMessagePeers,
    ...(template.binding?.harness ? { harness: template.binding.harness } : {}),
    ...(template.binding?.model ? { model: template.binding.model } : {}),
    scope: template.scope,
    ...(template.sourcePath ? { sourcePath: template.sourcePath } : {})
  };
}

function toTuiPluginStatus(plugin: PluginStatus): TuiPluginStatus {
  return {
    id: plugin.id,
    version: plugin.version,
    path: plugin.path,
    builtin: plugin.path === "builtin",
    enabled: plugin.enabled,
    loaded: plugin.loaded,
    contributionCount: plugin.contributionCount,
    ...(plugin.error === null ? {} : { error: plugin.error }),
    ...(plugin.ateamVersion ? { ateamVersion: plugin.ateamVersion } : {}),
    ...(plugin.sourceType ? { sourceType: plugin.sourceType } : {}),
    ...(plugin.pinnedVersion ? { pinnedVersion: plugin.pinnedVersion } : {}),
    ...(plugin.availableVersion
      ? { availableVersion: plugin.availableVersion }
      : {}),
    ...(plugin.previousVersion
      ? { previousVersion: plugin.previousVersion }
      : {}),
    ...(plugin.updatable ? { updatable: true } : {}),
    ...(plugin.rollbackAvailable ? { rollbackAvailable: true } : {})
  };
}

function toTuiPermissionPolicy(
  policy: TeamConfig["permissions"]["defaultPolicy"]
): TuiPermissionPolicy {
  return policy === "confirm" ? "ask" : policy;
}

function fromTuiPermissionPolicy(
  policy: TuiPermissionPolicy
): TeamConfig["permissions"]["defaultPolicy"] {
  return policy === "ask" ? "confirm" : policy;
}

function withOptionalModel(binding: AgentBinding, model: string): AgentBinding {
  const trimmed = model.trim();
  if (trimmed.length > 0) return { ...binding, model: trimmed };
  const { model: _model, ...rest } = binding;
  return rest;
}

function matchesBinding(left: AgentBinding, right: AgentBinding): boolean {
  return left.harness === right.harness && (left.model ?? "") === (right.model ?? "");
}
