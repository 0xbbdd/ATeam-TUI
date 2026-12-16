import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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
import { SqliteRunStore } from "../storage/store.js";
import { createTuiStore, runTui } from "../tui/index.js";
import { createFileController } from "./file-controller.js";
import { createManagementController } from "./management.js";
import {
  checkPluginUpdatesText,
  pinLocalPluginText,
  pluginListText,
  reloadPluginsText,
  rollbackLocalPluginText,
  setLocalPluginEnabled,
  setPluginAutoUpdateText,
  unpinLocalPluginText,
  updateLocalPluginsText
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

  plugin
    .command("check")
    .description("check local plugins for available updates")
    .action(async () => {
      process.stdout.write(`${await checkPluginUpdatesText()}\n`);
    });

  plugin
    .command("update")
    .argument("[id]", "plugin id to update (omit to update all)")
    .option("-f, --force", "override version pin or reinstall same version", false)
    .description("update one or all local plugins")
    .action(async (id: string | undefined, opts: { force?: boolean }) => {
      process.stdout.write(
        `${await updateLocalPluginsText(id, { force: opts.force === true })}\n`
      );
    });

  plugin
    .command("rollback")
    .argument("<id>", "plugin id")
    .description("roll back a local plugin to its previous backup")
    .action(async (id: string) => {
      process.stdout.write(`${await rollbackLocalPluginText(id)}\n`);
    });

  plugin
    .command("pin")
    .argument("<id>", "plugin id")
    .argument("[version]", "SemVer version to pin (defaults to current)")
    .description("pin a local plugin version to prevent updates")
    .action(async (id: string, version: string | undefined) => {
      process.stdout.write(`${await pinLocalPluginText(id, version)}\n`);
    });

  plugin
    .command("unpin")
    .argument("<id>", "plugin id")
    .description("remove version pin from a local plugin")
    .action(async (id: string) => {
      process.stdout.write(`${await unpinLocalPluginText(id)}\n`);
    });

  plugin
    .command("auto-update")
    .argument("[mode]", "on | off | status")
    .option("--interval <minutes>", "check interval in minutes")
    .option("--apply", "automatically install compatible updates")
    .option("--notify-only", "only check and notify without auto-installing")
    .description("configure automatic plugin update checks")
    .action(
      async (
        mode: string | undefined,
        opts: { interval?: string; apply?: boolean; notifyOnly?: boolean }
      ) => {
        const patch: {
          enabled?: boolean;
          intervalMinutes?: number;
          autoApply?: boolean;
        } = {};
        if (mode === "on") patch.enabled = true;
        else if (mode === "off") patch.enabled = false;
        else if (mode !== undefined && mode !== "status") {
          throw new Error(`Invalid auto-update mode "${mode}". Use on, off, or status.`);
        }
        if (opts.interval !== undefined) {
          patch.intervalMinutes = Number(opts.interval);
        }
        if (opts.apply) patch.autoApply = true;
        if (opts.notifyOnly) patch.autoApply = false;
        process.stdout.write(`${await setPluginAutoUpdateText(patch)}\n`);
      }
    );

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
      pluginHost.startAutoUpdater();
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
        pluginHost,
        summarizeContext: async (input) => {
          const config = readGlobalConfig(configPath);
          const runtime = createRuntime({
            cwd: input.cwd,
            config,
            events: { emit: () => undefined },
            databasePath: globalDatabasePath(),
            workspaceRoot: join(ateamHome(), "workspaces"),
            pluginRegistry
          });
          try {
            return await runtime.summarizeContext(input);
          } finally {
            await runtime.close();
          }
        }
      });
      const fileController = createFileController(cwd);
      const terminalController = new TuiTerminalController({ cwd });

      // Crash recovery on startup (delivery watermarks): mark previously
      // interrupted runs cleanly as failed (never silently re-executing) and
      // report any completed-but-undelivered runs once.
      try {
        const recoveryStore = new SqliteRunStore(globalDatabasePath());
        try {
          const recovered = recoveryStore.recoverInterruptedRuns();
          if (recovered.interruptedRuns.length > 0) {
            store.addSystemMessage(
              `Recovered ${recovered.interruptedRuns.length} interrupted run(s) from a previous exit (marked failed, not auto-restarted).`
            );
          }
          for (const run of recovered.undeliveredCompletedRuns) {
            recoveryStore.markRunDelivered(run.id);
            store.addSystemMessage(
              `Delivered completed run ${run.id.slice(0, 8)} (${run.goal.slice(0, 60)}): ${run.summary?.slice(0, 180) ?? "completed"}`
            );
          }
        } finally {
          recoveryStore.close();
        }
      } catch {
        // Non-fatal: startup recovery must never block launching the TUI.
      }

      const harnessStderrLogPath = join(ateamHome(), "runs", "harness-stderr.log");
      let stderrDirReady = false;
      const onHarnessStderr = (harnessId: string, chunk: string): void => {
        if (!chunk) return;
        try {
          if (!stderrDirReady) {
            mkdirSync(dirname(harnessStderrLogPath), { recursive: true });
            stderrDirReady = true;
          }
          appendFileSync(
            harnessStderrLogPath,
            `[${new Date().toISOString()}] [${harnessId}] ${chunk}`
          );
        } catch {
          // Never write child harness stderr directly onto the fullscreen TUI.
        }
      };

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
          pluginRegistry,
          onHarnessStderr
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

      const onWorkerMessage = async (input: {
        taskId: string;
        role: import("../protocol/team.js").AgentRole;
        title: string;
        message: string;
        history: ReadonlyArray<{ kind: string; text: string }>;
        signal: AbortSignal;
        onText: (chunk: string) => void;
      }): Promise<string> => {
        const config = readGlobalConfig(configPath);
        const runtime = createRuntime({
          cwd,
          config,
          events: { emit: () => undefined },
          databasePath: globalDatabasePath(),
          workspaceRoot: join(ateamHome(), "workspaces"),
          pluginRegistry,
          onHarnessStderr
        });
        try {
          return await runtime.messageWorker({
            ...input,
            cwd
          });
        } finally {
          await runtime.close();
        }
      };

      const onBtwObserve = async (input: {
        question: string;
        sessionSummary: string;
        signal: AbortSignal;
        onText: (chunk: string) => void;
      }): Promise<string> => {
        const config = readGlobalConfig(configPath);
        const runtime = createRuntime({
          cwd,
          config,
          events: { emit: () => undefined },
          databasePath: globalDatabasePath(),
          workspaceRoot: join(ateamHome(), "workspaces"),
          pluginRegistry,
          onHarnessStderr
        });
        try {
          return await runtime.observeSession({
            ...input,
            cwd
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
          onWorkerMessage,
          onBtwObserve,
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
