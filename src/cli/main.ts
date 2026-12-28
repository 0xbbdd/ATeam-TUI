import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Command } from "commander";
import { mergeHarnesses } from "../adapters/index.js";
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
import type { ReviewPolicy } from "../orchestrator/contracts.js";
import type { WorkspaceMode } from "../protocol/team.js";
import { createRuntime } from "../runtime.js";
import { RoleRegistry } from "../orchestrator/roles.js";
import { SqliteRunStore } from "../storage/store.js";
import {
  createTuiStore,
  runTui,
  type GoalVerifyResult,
  type PersistedScheduleJob,
  type SchedulePersistence
} from "../tui/index.js";
import { createFileController } from "./file-controller.js";
import { runHeadlessGoal } from "./headless.js";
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
    .command("run")
    .argument("[prompt]", "goal or task prompt to execute headlessly")
    .description(
      "run a single headless orchestration turn (benchmarks, CI, batch evaluation)"
    )
    .option("-p, --prompt <text>", "prompt text (overrides positional argument)")
    .option("-f, --prompt-file <path>", "read prompt text from a UTF-8 file")
    .option("--cwd <path>", "project working directory")
    .option("--config <path>", "global config file")
    .option(
      "--permission <mode>",
      "non-interactive permission policy: allow | safe | deny",
      "allow"
    )
    .option(
      "--workspace <mode>",
      "forced workspace mode: shared | isolated | readonly",
      "shared"
    )
    .option("--planner <harness>", "override planner harness id")
    .option("--worker <harness>", "override worker harness id")
    .option("--reviewer <harness>", "override reviewer harness id")
    .option("--planner-model <model>", "override planner model")
    .option("--worker-model <model>", "override worker model")
    .option("--no-reviewer", "disable reviewer stage (useful for ablations)")
    .option(
      "--review-policy <policy>",
      "reviewer invocation policy: always | on_demand | never"
    )
    .option(
      "--fast-path",
      "skip redundant finalizer & on-demand review overhead on clean single-task runs",
      false
    )
    .option(
      "--direct-worker",
      "bypass Planner cold-start and execute a single bounded coder worker directly",
      false
    )
    .option(
      "--self-manage",
      "enable self-managing team mode (SharedBoard + bounded team_recruit/team_retire)",
      false
    )
    .option("--max-concurrency <n>", "override worker max concurrency")
    .option("--max-retries <n>", "override task max retries")
    .option("--timeout <seconds>", "hard run timeout in seconds")
    .option("--trace <path>", "write incremental JSONL trajectory to file")
    .option("--diff-out <path>", "write captured git diff patch to file")
    .option("--include-diff", "embed git diff in --json output", false)
    .option("--json", "print structured JSON result summary to stdout", false)
    .option(
      "--persist",
      "use persistent ~/.ateam database and memory instead of ephemeral isolation",
      false
    )
    .option(
      "--plugins",
      "load user plugins during headless run (disabled by default in ephemeral mode)",
      false
    )
    .option("-v, --verbose", "stream concise progress updates to stderr", false)
    .action(
      async (
        positionalPrompt: string | undefined,
        opts: {
          prompt?: string;
          promptFile?: string;
          cwd?: string;
          config?: string;
          permission: string;
          workspace: string;
          planner?: string;
          worker?: string;
          reviewer?: string | boolean;
          reviewPolicy?: string;
          fastPath?: boolean;
          directWorker?: boolean;
          selfManage?: boolean;
          plannerModel?: string;
          workerModel?: string;
          maxConcurrency?: string;
          maxRetries?: string;
          timeout?: string;
          trace?: string;
          diffOut?: string;
          includeDiff?: boolean;
          json?: boolean;
          persist?: boolean;
          plugins?: boolean;
          verbose?: boolean;
        }
      ) => {
        const globalOpts = program.opts<{ cwd: string; config: string }>();
        const cwd = resolve(opts.cwd ?? globalOpts.cwd ?? process.cwd());
        const explicitConfigPath =
          opts.config !== undefined
            ? resolve(opts.config)
            : program.getOptionValueSource("config") === "cli"
              ? resolve(globalOpts.config)
              : undefined;

        const promptText = await resolveHeadlessPrompt(
          opts.prompt ?? positionalPrompt,
          opts.promptFile
        );

        const permissionMode = parseHeadlessPermission(opts.permission);
        const workspaceMode = parseWorkspaceMode(opts.workspace);
        const timeoutSeconds =
          opts.timeout !== undefined
            ? parsePositiveInt(opts.timeout, "--timeout")
            : undefined;
        const maxConcurrency =
          opts.maxConcurrency !== undefined
            ? parsePositiveInt(opts.maxConcurrency, "--max-concurrency")
            : undefined;
        const maxRetries =
          opts.maxRetries !== undefined
            ? parseNonNegativeInt(opts.maxRetries, "--max-retries")
            : undefined;
        const disableReviewer = opts.reviewer === false;
        const reviewerHarness =
          typeof opts.reviewer === "string" ? opts.reviewer : undefined;
        const reviewPolicy =
          opts.reviewPolicy !== undefined
            ? parseReviewPolicy(opts.reviewPolicy)
            : undefined;

        const controller = new AbortController();
        const onSignal = (sig: NodeJS.Signals): void => {
          controller.abort(new Error(`Interrupted by ${sig}`));
        };
        process.once("SIGINT", onSignal);
        process.once("SIGTERM", onSignal);

        try {
          const result = await runHeadlessGoal({
            prompt: promptText,
            cwd,
            ...(explicitConfigPath ? { configPath: explicitConfigPath } : {}),
            permissionMode,
            workspaceMode,
            ephemeral: opts.persist !== true,
            loadPlugins: opts.plugins === true || opts.persist === true,
            ...(opts.planner ? { plannerHarness: opts.planner } : {}),
            ...(opts.worker ? { workerHarness: opts.worker } : {}),
            ...(reviewerHarness ? { reviewerHarness } : {}),
            ...(opts.plannerModel ? { plannerModel: opts.plannerModel } : {}),
            ...(opts.workerModel ? { workerModel: opts.workerModel } : {}),
            disableReviewer,
            ...(reviewPolicy !== undefined ? { reviewPolicy } : {}),
            ...(opts.fastPath ? { fastPath: true } : {}),
            ...(opts.directWorker ? { directWorker: true } : {}),
            ...(opts.selfManage ? { selfManage: true } : {}),
            ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
            ...(maxRetries !== undefined ? { maxRetries } : {}),
            ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
            ...(opts.trace ? { tracePath: opts.trace } : {}),
            ...(opts.diffOut ? { diffOutPath: opts.diffOut } : {}),
            captureDiff: Boolean(opts.diffOut || opts.includeDiff),
            includeDiffInSummary: opts.includeDiff === true,
            verbose: opts.verbose === true,
            signal: controller.signal
          });

          if (opts.json) {
            process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
          } else {
            const output = result.summary.trim();
            if (output.length > 0) {
              process.stdout.write(`${output}\n`);
            }
            if (result.error && result.status !== "completed") {
              process.stderr.write(`ateam run (${result.status}): ${result.error}\n`);
            }
          }
          process.exitCode = result.exitCode;
        } finally {
          process.off("SIGINT", onSignal);
          process.off("SIGTERM", onSignal);
        }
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
      const sharedRoleRegistry = new RoleRegistry({
        cwd,
        userHomeDir: ateamHome(),
        mcpServers: ensured.config.mcpServers,
        configRoles: ensured.config.roles,
        pluginRoles: pluginRegistry
          .list("role")
          .map((item) => item.template)
      });
      const management = createManagementController({
        configPath,
        cwd,
        databasePath: globalDatabasePath(),
        pluginHost,
        roleRegistry: sharedRoleRegistry,
        summarizeContext: async (input) => {
          const config = readGlobalConfig(configPath);
          const runtime = createRuntime({
            cwd: input.cwd,
            config,
            events: { emit: () => undefined },
            databasePath: globalDatabasePath(),
            workspaceRoot: join(ateamHome(), "workspaces"),
            pluginRegistry,
            roleRegistry: sharedRoleRegistry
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
        sessionId?: string,
        runOptions?: { readonly selfManage?: boolean }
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
          roleRegistry: sharedRoleRegistry,
          onHarnessStderr
        });
        store.attachSharedBoard(runtime.sharedBoard);
        try {
          const activeSession = runtime.sessions.ensureSession(
            sessionId ?? store.getSnapshot().sessionId ?? undefined,
            cwd,
            goal
          );
          store.setSession(activeSession.id, activeSession.title);
          return await runtime.orchestrator.run(goal, cwd, {
            signal,
            sessionId: activeSession.id,
            ...(runOptions?.selfManage ? { selfManage: true } : {})
          });
        } finally {
          store.attachSharedBoard(null);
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
          roleRegistry: sharedRoleRegistry,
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
          roleRegistry: sharedRoleRegistry,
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

      const runVerifyCommand = async (
        command: string,
        verifyCwd: string,
        signal: AbortSignal
      ): Promise<GoalVerifyResult> =>
        executeGoalVerifyCommand(command, verifyCwd, signal);

      const schedulePersistence = createFileSchedulePersistence(
        join(ateamHome(), "schedules.json")
      );

      try {
        await runTui({
          store,
          cwd,
          runGoal,
          onWorkerMessage,
          onBtwObserve,
          runVerifyCommand,
          schedulePersistence,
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

async function resolveHeadlessPrompt(
  inlinePrompt: string | undefined,
  promptFile: string | undefined
): Promise<string> {
  if (promptFile !== undefined) {
    const content = readFileSync(resolve(promptFile), "utf8").trim();
    if (content.length === 0) {
      throw new Error(`Prompt file is empty: ${promptFile}`);
    }
    return content;
  }
  if (inlinePrompt !== undefined && inlinePrompt.trim().length > 0) {
    return inlinePrompt.trim();
  }
  if (!process.stdin.isTTY) {
    const chunks: string[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    }
    const stdinText = chunks.join("").trim();
    if (stdinText.length > 0) {
      return stdinText;
    }
  }
  throw new Error(
    "Missing prompt. Pass [prompt], --prompt <text>, --prompt-file <path>, or pipe via stdin."
  );
}

function parseHeadlessPermission(value: string): "allow" | "safe" | "deny" {
  if (value === "allow" || value === "safe" || value === "deny") {
    return value;
  }
  throw new Error(
    `Invalid --permission "${value}". Expected allow, safe, or deny.`
  );
}

function parseWorkspaceMode(value: string): WorkspaceMode {
  if (value === "shared" || value === "isolated" || value === "readonly") {
    return value;
  }
  throw new Error(
    `Invalid --workspace "${value}". Expected shared, isolated, or readonly.`
  );
}

function parseReviewPolicy(value: string): ReviewPolicy {
  if (value === "always" || value === "on_demand" || value === "never") {
    return value;
  }
  throw new Error(
    `Invalid --review-policy "${value}". Expected always, on_demand, or never.`
  );
}

function parsePositiveInt(value: string, flag: string): number {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1) {
    throw new Error(`Invalid ${flag} "${value}". Expected a positive integer.`);
  }
  return num;
}

function parseNonNegativeInt(value: string, flag: string): number {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(`Invalid ${flag} "${value}". Expected a non-negative integer.`);
  }
  return num;
}

function createFileSchedulePersistence(filePath: string): SchedulePersistence {
  return {
    load(): PersistedScheduleJob[] {
      if (!existsSync(filePath)) return [];
      try {
        const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
        return Array.isArray(parsed) ? (parsed as PersistedScheduleJob[]) : [];
      } catch {
        return [];
      }
    },
    save(jobs: readonly PersistedScheduleJob[]): void {
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, `${JSON.stringify(jobs, null, 2)}\n`, "utf8");
    }
  };
}

function executeGoalVerifyCommand(
  command: string,
  cwd: string,
  signal: AbortSignal,
  timeoutMs = 300_000
): Promise<GoalVerifyResult> {
  return new Promise((resolveResult) => {
    if (signal.aborted) {
      resolveResult({ exitCode: 130, output: "Verification aborted." });
      return;
    }

    const shell = process.platform === "win32" ? "cmd" : "bash";
    const shellArgs =
      process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-lc", command];

    const child = spawn(shell, shellArgs, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32"
    });

    const killTree = (): void => {
      const pid = child.pid;
      if (pid === undefined) return;
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore"
        });
        return;
      }
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore already exited.
        }
      }
      const escalate = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // Ignore already exited.
          }
        }
      }, 300);
      escalate.unref?.();
    };

    const maxChars = 16_000;
    let output = "";
    const append = (chunk: Buffer | string): void => {
      output += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (output.length > maxChars) {
        output = output.slice(-maxChars);
      }
    };

    child.stdout?.on("data", append);
    child.stderr?.on("data", append);

    let settled = false;
    const finish = (exitCode: number, extraNote?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      const finalOut = extraNote
        ? `${output}${output.endsWith("\n") || output.length === 0 ? "" : "\n"}${extraNote}`
        : output;
      resolveResult({ exitCode, output: finalOut });
    };

    const onAbort = (): void => {
      killTree();
      finish(130, "Verification cancelled.");
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      killTree();
      finish(124, `Verification timed out after ${Math.round(timeoutMs / 1_000)}s.`);
    }, timeoutMs);
    timer.unref?.();

    child.on("error", (error) => {
      finish(1, `Failed to start verification command: ${error.message}`);
    });
    child.on("close", (code) => {
      finish(code ?? 1);
    });
  });
}
