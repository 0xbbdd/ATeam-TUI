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
  discoverPluginPackages,
  readPluginState,
  setPluginEnabled,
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
import { SqliteRunStore } from "../storage/store.js";
import type {
  TuiAgentStatus,
  TuiManagementController,
  TuiManagementSnapshot,
  TuiManagementUpdate,
  TuiPermissionPolicy,
  TuiPluginStatus
} from "../tui/index.js";

export interface ManagementControllerOptions {
  configPath: string;
  databasePath?: string;
  pluginHost?: PluginHost;
  pluginRegistry?: PluginRegistry;
  pluginRoot?: string;
  install?: (descriptor: HarnessDescriptor) => Promise<HarnessInstallResult>;
  update?: (descriptor: HarnessDescriptor) => Promise<HarnessInstallResult>;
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
  const allHarnesses = (config: TeamConfig): HarnessDescriptor[] => {
    const pluginHarnesses =
      pluginRegistry?.list("harness").map((item) => item.descriptor) ?? [];
    return mergeHarnesses([...config.harnesses, ...pluginHarnesses]);
  };
  const readPluginsSnapshot = async (): Promise<{
    pluginRoot: string;
    plugins: TuiPluginStatus[];
  }> => {
    if (options.pluginHost) {
      const snapshot = options.pluginHost.snapshot ?? (await options.pluginHost.load());
      return {
        pluginRoot: snapshot.root,
        plugins: snapshot.plugins.map(toTuiPluginStatus)
      };
    }
    const root = resolvePluginRoot();
    const discovery = await discoverPluginPackages(root);
    const state = await readPluginState(root);
    const disabled = new Set(state.disabled);
    const plugins: TuiPluginStatus[] = [
      ...discovery.plugins.map((plugin) => ({
        id: plugin.manifest.id,
        version: plugin.manifest.version,
        path: plugin.directory,
        builtin: false,
        enabled: !disabled.has(plugin.manifest.id),
        loaded: false,
        contributionCount: 0
      })),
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
    return { pluginRoot: root, plugins };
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
    } finally {
      store.close();
    }

    const pluginInfo = await readPluginsSnapshot();

    return {
      configPath: options.configPath,
      plannerHarness: config.planner.harness,
      plannerModel: config.planner.model ?? "",
      workerHarness: config.defaultWorker.harness,
      workerModel: config.defaultWorker.model ?? "",
      permissionPolicy: toTuiPermissionPolicy(config.permissions.defaultPolicy),
      maxConcurrency: config.orchestration.maxConcurrency,
      agents,
      runs,
      pluginRoot: pluginInfo.pluginRoot,
      plugins: pluginInfo.plugins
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
    }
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
    ...(plugin.error === null ? {} : { error: plugin.error })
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
