import { join, resolve } from "node:path";
import { Command } from "commander";
import { checkHarness, mergeHarnesses } from "../adapters/index.js";
import {
  ateamHome,
  ensureGlobalConfig,
  globalConfigPath,
  globalDatabasePath,
  readGlobalConfig
} from "../config/index.js";
import {
  PluginHost,
  createBuiltinPlugins
} from "../plugins/index.js";
import { createRuntime } from "../runtime.js";
import { createTuiStore, runTui } from "../tui/index.js";
import { createFileController } from "./file-controller.js";
import { createManagementController } from "./management.js";
import {
  pluginListText,
  reloadPluginsText,
  setLocalPluginEnabled
} from "./plugins.js";
import { TuiTerminalController } from "./terminal-controller.js";
import {
  createPermissionHandler,
  permissionModeFromConfig
} from "./permissions.js";

const VERSION = "0.6.0";

export async function runCli(argv: string[] = process.argv): Promise<void> {
  const program = new Command();

  const plugin = program
    .command("plugin")
    .description("manage trusted local plugins");

  plugin
    .command("list")
    .description("list local plugins and load status")
    .action(async () => {
      process.stdout.write(`${await pluginListText()}\n`);
    });

  plugin
    .command("enable")
    .argument("<id>", "plugin id")
    .description("enable a local plugin")
    .action(async (id: string) => {
      process.stdout.write(`${await setLocalPluginEnabled(id, true)}\n`);
    });

  plugin
    .command("disable")
    .argument("<id>", "plugin id")
    .description("disable a local plugin")
    .action(async (id: string) => {
      process.stdout.write(`${await setLocalPluginEnabled(id, false)}\n`);
    });

  plugin
    .command("reload")
    .description("validate and reload local plugins")
    .action(async () => {
      process.stdout.write(`${await reloadPluginsText()}\n`);
    });

  program
    .name("ateam")
    .description("ATeam-TUI unified planner-worker agent workbench")
    .version(VERSION)
    .option("--cwd <path>", "project working directory", process.cwd())
    .option("--config <path>", "global config file", globalConfigPath())
    .action(async () => {
      const options = program.opts<{ cwd: string; config: string }>();
      const configPath = resolve(options.config);
      const cwd = resolve(options.cwd);
      const ensured = ensureGlobalConfig(configPath);

      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        process.stdout.write(
          [
            "ATeam-TUI requires an interactive terminal.",
            `Config: ${ensured.configPath}`,
            `Planner: ${ensured.config.planner.harness}`,
            `Workers: ${ensured.config.defaultWorker.harness}`,
            ""
          ].join("\n")
        );
        return;
      }

      const pluginHost = new PluginHost({
        root: join(ateamHome(), "plugins"),
        builtins: createBuiltinPlugins()
      });
      await pluginHost.load();
      const pluginRegistry = pluginHost.registry;
      const configuredHarnesses = mergeHarnesses([
        ...ensured.config.harnesses,
        ...pluginRegistry.list("harness").map((item) => item.descriptor)
      ]);
      const planner = configuredHarnesses.find(
        (harness) => harness.id === ensured.config.planner.harness
      );
      const store = createTuiStore({
        cwd,
        plannerHarness: ensured.config.planner.harness,
        protocolVersion: planner?.protocol ?? "acp-v1"
      });
      const management = createManagementController({
        configPath,
        databasePath: globalDatabasePath(),
        pluginHost
      });
      const fileController = createFileController(cwd);
      const terminalController = new TuiTerminalController({ cwd });

      const runGoal = async (
        goal: string,
        signal: AbortSignal,
        sessionId?: string
      ) => {
        const config = readGlobalConfig(configPath);
        const permissionHandler = async (
          request: Parameters<ReturnType<typeof createPermissionHandler>>[0]
        ) => {
          const current = readGlobalConfig(configPath);
          return createPermissionHandler(
            permissionModeFromConfig(current.permissions),
            {
              cwd,
              config: current.permissions,
              ask: async (nextRequest) => store.permissionHandler(nextRequest)
            }
          )(request);
        };
        const runtime = createRuntime({
          cwd,
          config,
          events: store.events,
          permissionHandler,
          databasePath: globalDatabasePath(),
          workspaceRoot: join(ateamHome(), "workspaces"),
          pluginRegistry
        });
        try {
          const activeSession = runtime.sessions.ensureSession(
            sessionId ?? store.getSnapshot().sessionId ?? undefined,
            cwd,
            goal
          );
          store.setSession(activeSession.id, activeSession.title);
          return await runtime.orchestrator.run(goal, cwd, {
            signal,
            sessionId: activeSession.id
          });
        } finally {
          await runtime.close();
        }
      };

      try {
        await runTui({
          store,
          cwd,
          runGoal,
          managementController: management,
          fileController,
          terminalController,
          pluginRegistry
        });
      } finally {
        await pluginHost.dispose();
      }
    });

  await program.parseAsync(argv);
}

export function plannerHealth(
  configPath: string
): { installed: boolean; message: string } {
  const config = readGlobalConfig(configPath);
  const planner = mergeHarnesses(config.harnesses).find(
    (harness) => harness.id === config.planner.harness
  );
  if (!planner) {
    return {
      installed: false,
      message: `Planner harness "${config.planner.harness}" is not configured`
    };
  }
  const health = checkHarness(planner);
  return {
    installed: health.installed,
    message: health.installed
      ? `${planner.name} is ready`
      : health.error ?? `${planner.name} is unavailable`
  };
}
