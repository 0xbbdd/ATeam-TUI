import {
  checkHarness,
  installHarness,
  mergeHarnesses,
  updateHarness,
  type HarnessInstallResult
} from "../adapters/index.js";
import type { HarnessDescriptor } from "../adapters/types.js";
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
  install?: (descriptor: HarnessDescriptor) => Promise<HarnessInstallResult>;
  update?: (descriptor: HarnessDescriptor) => Promise<HarnessInstallResult>;
}

export function createManagementController(
  options: ManagementControllerOptions
): TuiManagementController {
  const databasePath = options.databasePath ?? globalDatabasePath();
  const install = options.install ?? installHarness;
  const update = options.update ?? updateHarness;

  const refresh = async (): Promise<TuiManagementSnapshot> => {
    const config = readGlobalConfig(options.configPath);
    const harnesses = mergeHarnesses(config.harnesses);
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
        reviewer: withOptionalModel(
          {
            ...(config.reviewer ?? { harness: update.workerHarness }),
            harness: update.workerHarness
          },
          update.workerModel
        ),
        workers: Object.fromEntries(
          Object.keys(config.workers).map((role) => [
            role,
            withOptionalModel(
              {
                ...(config.workers[role as WorkerRole] ?? {}),
                harness: update.workerHarness
              },
              update.workerModel
            )
          ])
        ) as TeamConfig["workers"],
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
      const harness = mergeHarnesses(config.harnesses).find(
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
      const harness = mergeHarnesses(config.harnesses).find(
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
      const missing = mergeHarnesses(config.harnesses).filter(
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
  if (model.trim().length > 0) return { ...binding, model };
  const { model: _model, ...rest } = binding;
  return rest;
}
