import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import readline from "node:readline/promises";
import { Command } from "commander";
import YAML from "yaml";
import { AcpPermissionBroker } from "../acp/permission-broker.js";
import { serveAcpDual } from "../acp/server.js";
import { builtinHarnesses, checkHarness, mergeHarnesses } from "../adapters/index.js";
import {
  initProject,
  loadConfig
} from "../config/index.js";
import type { TeamConfig } from "../config/schema.js";
import { Orchestrator } from "../orchestrator/orchestrator.js";
import { SqliteRunStore } from "../storage/store.js";
import { NoopEventSink, createRuntime } from "../runtime.js";
import { createTuiStore, runTui } from "../tui/index.js";
import { ConsoleEventSink } from "./events.js";
import {
  createPermissionHandler,
  permissionModeFromConfig,
  promptForPermission,
  type PermissionMode
} from "./permissions.js";

const VERSION = "0.2.0";

export async function runCli(argv: string[] = process.argv): Promise<void> {
  const program = new Command();

  program
    .name("ateam")
    .description("Orchestrate coding-agent teams over the Agent Client Protocol")
    .version(VERSION)
    .option("--cwd <path>", "project working directory", process.cwd())
    .option("--config <path>", "explicit .ateam/team.yaml path");

  program
    .command("init")
    .description("Create .ateam/team.yaml and the project scaffold")
    .option("--force", "overwrite an existing config", false)
    .action((options: { force: boolean }) => {
      const parent = program.opts<{ cwd: string; config?: string }>();
      const result = initProject(parent.cwd, {
        force: options.force,
        ...(parent.config === undefined ? {} : { configPath: parent.config })
      });
      process.stdout.write(
        `${result.created ? "Created" : "Updated"} ${result.configPath}\n`
      );
      writePromptTemplates(parent.cwd);
      ensureGitignore(parent.cwd);
    });

  program
    .command("run")
    .description("Run one goal through a planner-worker team")
    .argument("<goal>", "goal for the planner")
    .option("--json", "emit orchestration events as JSON lines", false)
    .option("--permissions <mode>", "ask|allow|deny|safe")
    .action(async (goal: string, options: { json: boolean; permissions?: PermissionMode }) => {
      const parent = program.opts<{ cwd: string; config?: string }>();
      const { config } = loadProjectConfig(parent);
      assertPlannerHarnessAvailable(config, parent.cwd);
      const runtime = createRuntime({
        cwd: parent.cwd,
        config,
        events: new ConsoleEventSink(console, options.json),
        permissionHandler: createPermissionHandler(
          options.permissions ?? permissionModeFromConfig(config.permissions),
          { cwd: parent.cwd, config: config.permissions }
        )
      });
      const abort = new AbortController();
      const onSigint = (): void => abort.abort(new Error("Interrupted by user"));
      process.once("SIGINT", onSigint);
      try {
        const result = await runtime.orchestrator.run(goal, parent.cwd, {
          signal: abort.signal
        });
        if (options.json) {
          process.stdout.write(`${JSON.stringify(result)}\n`);
        }
        process.exitCode = result.status === "completed" ? 0 : 1;
      } finally {
        process.off("SIGINT", onSigint);
        await runtime.close();
      }
    });

  program
    .command("chat")
    .description("Talk only to the planner in an interactive session")
    .option("--permissions <mode>", "ask|allow|deny|safe")
    .action(async (options: { permissions?: PermissionMode }) => {
      const parent = program.opts<{ cwd: string; config?: string }>();
      const { config } = loadProjectConfig(parent);
      assertPlannerHarnessAvailable(config, parent.cwd);
      const mode =
        options.permissions ?? permissionModeFromConfig(config.permissions);

      if (process.stdin.isTTY && process.stdout.isTTY) {
        const configuredHarnesses = mergeHarnesses(config.harnesses);
        const planner = configuredHarnesses.find(
          (harness) => harness.id === config.planner.harness
        );
        const store = createTuiStore({
          cwd: parent.cwd,
          plannerHarness: config.planner.harness,
          protocolVersion: planner?.protocol ?? "acp-v1"
        });
        const runtime = createRuntime({
          cwd: parent.cwd,
          config,
          events: store.events,
          permissionHandler: createPermissionHandler(mode, {
            cwd: parent.cwd,
            config: config.permissions,
            ask: async (request) => store.permissionHandler(request)
          })
        });
        let closed = false;
        let activeRun: Promise<unknown> | undefined;
        const close = async (): Promise<void> => {
          if (closed) return;
          closed = true;
          if (activeRun) {
            let timer: NodeJS.Timeout | undefined;
            await Promise.race([
              activeRun.catch(() => undefined),
              new Promise<void>((resolvePromise) => {
                timer = setTimeout(resolvePromise, 5_000);
              })
            ]);
            if (timer) clearTimeout(timer);
          }
          await runtime.close();
        };
        try {
          await runTui({
            store,
            cwd: parent.cwd,
            runGoal: async (goal, signal) => {
              const run = runtime.orchestrator.run(goal, parent.cwd, { signal });
              activeRun = run;
              try {
                return await run;
              } finally {
                if (activeRun === run) activeRun = undefined;
              }
            },
            close
          });
        } finally {
          await close();
        }
        return;
      }

      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
        prompt: "you> "
      });
      const runtime = createRuntime({
        cwd: parent.cwd,
        config,
        events: new ConsoleEventSink(console),
        permissionHandler: createPermissionHandler(mode, {
          cwd: parent.cwd,
          config: config.permissions,
          ask: (request) => promptForPermission(request, rl)
        })
      });
      try {
        await chatLoop(runtime.orchestrator, parent.cwd, rl);
      } finally {
        rl.close();
        await runtime.close();
      }
    });

  program
    .command("acp")
    .description("Expose ATeam as an ACP agent over stdio")
    .action(async () => {
      const parent = program.opts<{ cwd: string; config?: string }>();
      const { config } = loadProjectConfig(parent);
      assertPlannerHarnessAvailable(config, parent.cwd);
      const broker = new AcpPermissionBroker();
      const runtime = createRuntime({
        cwd: parent.cwd,
        config,
        events: new NoopEventSink(),
        permissionHandler: broker.handler
      });
      try {
        await serveAcpDual(runtime.orchestrator, broker, parent.cwd);
      } finally {
        await runtime.close();
      }
    });

  const agent = program.command("agent").description("Inspect ACP harnesses");
  agent
    .command("list")
    .description("List built-in harnesses")
    .action(() => {
      const parent = program.opts<{ cwd: string; config?: string }>();
      const { config } = loadProjectConfig(parent);
      for (const harness of mergeHarnesses(config.harnesses)) {
        process.stdout.write(
          `${harness.id.padEnd(10)} ${harness.name.padEnd(22)} ${harness.protocol.padEnd(7)} ${harness.command} ${harness.args.join(" ")}\n`
        );
      }
    });

  agent
    .command("doctor")
    .description("Check whether harness executables are installed")
    .argument("[id]", "harness id")
    .action((id?: string) => {
      const parent = program.opts<{ cwd: string; config?: string }>();
      const { config } = loadProjectConfig(parent);
      const configured = mergeHarnesses(config.harnesses);
      const selected = id
        ? configured.filter((harness) => harness.id === id)
        : configured;
      if (selected.length === 0) {
        throw new Error(`Unknown harness: ${id}`);
      }
      let failed = false;
      for (const harness of selected) {
        const health = checkHarness(harness);
        process.stdout.write(
          `${health.installed ? "OK  " : "MISS"} ${harness.id.padEnd(10)} ${health.executable ?? health.error ?? ""}\n`
        );
        failed ||= !health.installed;
      }
      if (failed) process.exitCode = 1;
    });

  const team = program.command("team").description("Inspect team configuration");
  team
    .command("show")
    .description("Print the resolved team configuration")
    .action(() => {
      const parent = program.opts<{ cwd: string; config?: string }>();
      const { config, configPath } = loadProjectConfig(parent);
      process.stdout.write(`# ${configPath}\n${YAML.stringify(config)}`);
    });

  const runs = program.command("runs").description("Inspect persisted runs");
  runs
    .command("list")
    .description("List persisted runs")
    .action(() => {
      const parent = program.opts<{ cwd: string }>();
      const store = new SqliteRunStore(join(resolve(parent.cwd), ".ateam", "state.sqlite"));
      try {
        for (const run of store.listRuns()) {
          process.stdout.write(
            `${run.id}  ${run.status.padEnd(10)}  ${run.createdAt}  ${run.goal}\n`
          );
        }
      } finally {
        store.close();
      }
    });

  const task = program.command("task").description("Inspect persisted tasks");
  task
    .command("list")
    .description("List tasks for a run")
    .argument("<run-id>", "run id")
    .action((runId: string) => {
      const parent = program.opts<{ cwd: string }>();
      const store = new SqliteRunStore(join(resolve(parent.cwd), ".ateam", "state.sqlite"));
      try {
        for (const entry of store.listTasks(runId)) {
          process.stdout.write(
            `${entry.taskId}  ${entry.role.padEnd(10)}  ${entry.status.padEnd(10)}  ${entry.spec.title}\n`
          );
        }
      } finally {
        store.close();
      }
    });

  await program.parseAsync(argv);
}

function assertPlannerHarnessAvailable(config: TeamConfig, cwd: string): void {
  const harnesses = mergeHarnesses(config.harnesses);
  const planner = harnesses.find(
    (harness) => harness.id === config.planner.harness
  );
  if (!planner) {
    throw new Error(
      `Planner harness "${config.planner.harness}" is not configured.`
    );
  }
  const health = checkHarness({
    ...planner,
    env: planner.env ? { ...planner.env } : undefined
  });
  if (health.installed) return;
  const available = harnesses
    .map((harness) => ({ harness, health: checkHarness(harness) }))
    .filter((entry) => entry.health.installed)
    .map((entry) => entry.harness.id);
  throw new Error(
    `Planner harness "${planner.id}" is not installed (${planner.command}). ` +
      `Run "ateam agent doctor", install the adapter, or edit ${join(cwd, ".ateam", "team.yaml")}. ` +
      `Installed harnesses: ${available.length > 0 ? available.join(", ") : "none"}.`
  );
}

function loadProjectConfig(parent: { cwd: string; config?: string }): {
  config: TeamConfig;
  configPath: string;
} {
  const cwd = resolve(parent.cwd);
  const config = loadConfig(
    parent.config === undefined
      ? { cwd }
      : { cwd, configPath: parent.config }
  );
  return {
    config,
    configPath:
      parent.config === undefined
        ? join(cwd, ".ateam", "team.yaml")
        : resolve(cwd, parent.config)
  };
}

async function chatLoop(
  orchestrator: Orchestrator,
  cwd: string,
  rl: readline.Interface
): Promise<void> {
  const history: Array<{ request: string; summary: string }> = [];
  process.stdout.write(
    "ATeam planner chat. Commands: /new, /history, /exit. Only the planner is addressable.\n"
  );
  rl.prompt();

  for await (const line of rl) {
    const input = line.trim();
    if (input === "/exit" || input === "/quit") break;
    if (input === "/new") {
      history.length = 0;
      process.stdout.write("Conversation context cleared.\n");
      rl.prompt();
      continue;
    }
    if (input === "/history") {
      process.stdout.write(`${JSON.stringify(history, null, 2)}\n`);
      rl.prompt();
      continue;
    }
    if (input.length === 0) {
      rl.prompt();
      continue;
    }

    const goal =
      history.length === 0
        ? input
        : [
            "Conversation so far:",
            ...history.map(
              (turn, index) =>
                `${index + 1}. User: ${turn.request}\n   Planner: ${turn.summary}`
            ),
            "",
            `Current user request: ${input}`
          ].join("\n");

    const result = await orchestrator.run(goal, cwd);
    if (result.summary.trim().length > 0) {
      process.stdout.write(`\nplanner> ${result.summary.trim()}\n`);
    }
    history.push({ request: input, summary: result.summary });
    rl.prompt();
  }
}

function writePromptTemplates(cwd: string): void {
  const promptDir = join(cwd, ".ateam", "prompts");
  mkdirSync(promptDir, { recursive: true });
  const templates: Record<string, string> = {
    "planner.md":
      "You are the ATeam planner. Decompose work into a validated task DAG. You are the only user-facing role. Never delegate unbounded work.\n",
    "worker.md":
      "You are an ATeam worker. Complete only the assigned task, honor acceptance criteria, and return the structured result requested by the orchestrator.\n",
    "reviewer.md":
      "You are the ATeam reviewer. Verify evidence against acceptance criteria. Do not modify files.\n"
  };
  for (const [name, content] of Object.entries(templates)) {
    const path = join(promptDir, name);
    if (!existsSync(path)) {
      writeFileSync(path, content, "utf8");
    }
  }
}

function ensureGitignore(cwd: string): void {
  const path = join(cwd, ".gitignore");
  const required = [".ateam/runs/", ".ateam/state.sqlite", ".ateam/workspaces/"];
  let content = "";
  if (existsSync(path)) {
    content = readFileSync(path, "utf8");
  }
  const missing = required.filter((entry) => !content.split(/\r?\n/).includes(entry));
  if (missing.length === 0) return;
  const prefix = content.length > 0 && !content.endsWith("\n") ? "\n" : "";
  appendFileSync(path, `${prefix}${missing.join("\n")}\n`, "utf8");
}
