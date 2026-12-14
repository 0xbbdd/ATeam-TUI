import {
  checkHarness,
  installHarness,
  mergeHarnesses,
  updateHarness,
  type HarnessInstallResult
} from "../adapters/index.js";
import type { HarnessDescriptor } from "../adapters/types.js";
import type { PluginRegistry } from "../plugins/index.js";
import {
  globalDatabasePath,
  readGlobalConfig,
  writeGlobalConfig
} from "../config/index.js";
import type { AgentBinding, TeamConfig } from "../config/schema.js";
import type { WorkerRole } from "../config/schema.js";
import { SqliteRunStore } from "../storage/store.js";
import type {
  TuiAgentStatus,
  TuiManagementController,
  TuiManagementSnapshot,
  TuiManagementUpdate,
  TuiPermissionPolicy
} from "../tui/index.js";

export interface ManagementControllerOptions {
  configPath: string;
  databasePath?: string;
  pluginRegistry?: PluginRegistry;
  install?: (descriptor: HarnessDescriptor) => Promise<HarnessInstallResult>;
  update?: (descriptor: HarnessDescriptor) => Promise<HarnessInstallResult>;
}

export function createManagementController(
  options: ManagementControllerOptions
): TuiManagementController {
  const databasePath = options.databasePath ?? globalDatabasePath();
  const install = options.install ?? installHarness;
  const update = options.update ?? updateHarness;
  const allHarnesses = (config: TeamConfig): HarnessDescriptor[] => {
    const pluginHarnesses =
      options.pluginRegistry?.list("harness").map((item) => item.descriptor) ?? [];
    return mergeHarnesses([...config.harnesses, ...pluginHarnesses]);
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

    return {
      configPath: options.configPath,
      plannerHarness: config.planner.harness,
      plannerModel: config.planner.model ?? "",
      workerHarness: config.defaultWorker.harness,
      workerModel: config.defaultWorker.model ?? "",
      permissionPolicy: toTuiPermissionPolicy(config.permissions.defaultPolicy),
      maxConcurrency: config.orchestration.maxConcurrency,
      agents,
      runs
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
    }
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
