import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  Harness,
  HarnessDescriptor,
  HarnessMcpServer,
  HarnessPromptOptions,
  HarnessPromptResult
} from "../../src/adapters/types.js";
import type { AcpPermissionRequest } from "../../src/acp/permission.js";
import {
  HarnessPlanner,
  HarnessTaskExecutor,
  type AgentRuntimeOptions
} from "../../src/orchestrator/agents.js";
import { Orchestrator } from "../../src/orchestrator/orchestrator.js";
import {
  BUILTIN_ROLE_TEMPLATES,
  RoleRegistry,
  evaluateRoleToolAccess,
  runWithRoleToolPolicy,
  wrapPermissionHandlerWithRolePolicy
} from "../../src/orchestrator/roles.js";
import {
  PLUGIN_API_VERSION,
  PluginRegistry,
  createWebUiPlugin,
  type TuiWebBridge
} from "../../src/plugins/index.js";
import { createTuiStore } from "../../src/tui/store.js";
import { executeSlashCommand, parseRoleCreateArgs } from "../../src/tui/commands.js";
import { createManagementController } from "../../src/cli/management.js";
import { writeGlobalConfig } from "../../src/config/index.js";
import { teamConfigSchema } from "../../src/config/schema.js";
import { createThemeState } from "../../src/tui/theme.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function stubDescriptor(): HarnessDescriptor {
  return {
    id: "stub",
    name: "Stub",
    command: "stub",
    args: [],
    roles: ["planner", "worker", "coder", "researcher", "reviewer"],
    protocol: "acp-v1"
  };
}

function makePermissionRequest(
  kind: "read" | "edit" | "delete" | "execute" | "search",
  title: string
): AcpPermissionRequest {
  return {
    sessionId: "sess-1",
    toolCall: {
      toolCallId: `tc-${title}`,
      kind,
      title
    },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" }
    ]
  };
}

describe("RoleRegistry & Role Templates", () => {
  it("loads default built-in templates including planner, worker, researcher, and reviewer", () => {
    const registry = new RoleRegistry();
    const ids = registry.list().map((r) => r.id);
    for (const expected of [
      "planner",
      "worker",
      "researcher",
      "reviewer",
      "coder",
      "tester",
      "writer",
      "integrator"
    ]) {
      expect(ids).toContain(expected);
    }
    expect(BUILTIN_ROLE_TEMPLATES.length).toBeGreaterThanOrEqual(8);
    expect(registry.resolve("researcher")?.defaultWorkspace).toBe("readonly");
    expect(registry.resolve("reviewer")?.kind).toBe("reviewer");
  });

  it("synthesizes ephemeral roles with monotonic security narrowing and only pre-registered MCP servers", () => {
    const registry = new RoleRegistry({
      mcpServers: {
        "github-ro": {
          type: "http",
          name: "github-ro",
          url: "http://127.0.0.1:9001/mcp",
          headers: []
        }
      }
    });

    const role = registry.registerEphemeral({
      id: "security-auditor",
      extends: "researcher",
      persona: "Audit authentication and injection boundaries.",
      constraints: ["Report concrete file:line evidence."],
      checklist: ["Check SQL injection and authz bypass."],
      workspace: "isolated", // should be narrowed back to readonly because parent researcher is readonly
      allowedTools: ["read", "search", "mcp:github-ro:*"],
      mcpServers: ["github-ro", "untrusted-evil-mcp"]
    });

    expect(role.scope).toBe("ephemeral");
    expect(role.extends).toBe("researcher");
    expect(role.defaultWorkspace).toBe("readonly");
    expect(role.deniedTools).toContain("edit");
    expect(role.deniedTools).toContain("write");
    expect(role.allowedTools).toEqual(["read", "search", "mcp:github-ro:*"]);
    expect(role.mcpServers).toEqual(["github-ro"]);

    const resolvedMcps = registry.resolveMcpServers("security-auditor");
    expect(resolvedMcps).toHaveLength(1);
    expect(resolvedMcps[0]?.name).toBe("github-ro");

    expect(() =>
      registry.registerEphemeral({
        id: "planner",
        extends: "worker",
        persona: "override",
        constraints: [],
        checklist: []
      })
    ).toThrow(/planner/i);
  });

  it("persists manually saved roles to workspace/user YAML and reloads from disk", () => {
    const cwd = makeTempDir("ateam-roles-ws-");
    const home = makeTempDir("ateam-roles-home-");
    const registry = new RoleRegistry({ cwd, userHomeDir: home });

    registry.registerEphemeral({
      id: "perf-profiler",
      extends: "worker",
      persona: "Profile CPU and memory bottlenecks.",
      constraints: ["Always capture before/after benchmarks."],
      checklist: ["Verify latency regression is zero."],
      allowedTools: ["read", "execute"]
    });
    expect(registry.resolve("perf-profiler")?.scope).toBe("ephemeral");

    const saved = registry.saveRole("perf-profiler", "workspace");
    expect(saved.scope).toBe("workspace");
    expect(saved.sourcePath).toBe(join(cwd, ".ateam", "roles", "perf-profiler.yaml"));
    expect(existsSync(saved.sourcePath!)).toBe(true);

    // Reload in a brand-new registry instance
    const reloaded = new RoleRegistry({ cwd, userHomeDir: home });
    const loaded = reloaded.resolve("perf-profiler");
    expect(loaded).toBeDefined();
    expect(loaded?.scope).toBe("workspace");
    expect(loaded?.persona).toContain("Profile CPU");
    expect(loaded?.allowedTools).toEqual(["read", "execute"]);

    // Delete removes the file; builtin deletion throws
    expect(reloaded.deleteRole("perf-profiler", "workspace")).toBe(true);
    expect(existsSync(saved.sourcePath!)).toBe(false);
    expect(() => reloaded.deleteRole("coder")).toThrow(/built-in/i);
  });

  it("enforces per-role tool allowlist and denylist at permission time", async () => {
    const registry = new RoleRegistry();
    const auditor = registry.registerEphemeral({
      id: "ro-auditor",
      extends: "researcher",
      persona: "Read-only code auditor.",
      constraints: [],
      checklist: [],
      allowedTools: ["read", "search", "grep*"]
    });

    expect(
      evaluateRoleToolAccess(auditor, makePermissionRequest("read", "read_file")).allowed
    ).toBe(true);
    expect(
      evaluateRoleToolAccess(auditor, makePermissionRequest("edit", "edit_file")).allowed
    ).toBe(false);
    expect(
      evaluateRoleToolAccess(auditor, makePermissionRequest("execute", "bash")).allowed
    ).toBe(false);

    const wrapped = wrapPermissionHandlerWithRolePolicy(async () => "allow");
    const allowedDecision = await runWithRoleToolPolicy(auditor, () =>
      wrapped(makePermissionRequest("read", "read_file"))
    );
    const deniedDecision = await runWithRoleToolPolicy(auditor, () =>
      wrapped(makePermissionRequest("execute", "bash"))
    );
    expect(allowedDecision).toBe("allow");
    expect(deniedDecision).toBe("deny");
  });

  it("supports single-round Global Orchestrator role synthesis with per-role MCP and tool policy", async () => {
    const roles = new RoleRegistry({
      mcpServers: {
        "sec-scanner": {
          type: "http",
          name: "sec-scanner",
          url: "http://127.0.0.1:9911/mcp",
          headers: [{ name: "X-Key", value: "demo" }]
        }
      }
    });

    const capturedPrompts: string[] = [];
    const capturedMcps: Array<readonly HarnessMcpServer[] | undefined> = [];
    let callCount = 0;

    class SynthesisHarness implements Harness {
      readonly descriptor = stubDescriptor();
      async initialize(): Promise<void> {}
      async prompt(opts: HarnessPromptOptions): Promise<HarnessPromptResult> {
        callCount += 1;
        capturedPrompts.push(opts.prompt);
        capturedMcps.push(opts.mcpServers);
        if (callCount === 1) {
          // Global Orchestrator emits customRoles + task using that role in one round
          return {
            text: JSON.stringify({
              version: 1,
              mode: "delegate",
              intent: "Security audit of auth module",
              customRoles: [
                {
                  id: "auth-auditor",
                  extends: "researcher",
                  persona: "Specialist in OAuth/JWT authentication security.",
                  constraints: ["Inspect only, never edit."],
                  checklist: ["Verify token signature checks."],
                  allowedTools: ["read", "search"],
                  mcpServers: ["sec-scanner"]
                }
              ],
              tasks: [
                {
                  id: "t1",
                  role: "auth-auditor",
                  title: "Audit auth middleware",
                  instruction: "Inspect auth.ts for signature bypass",
                  dependsOn: [],
                  workspace: "readonly",
                  acceptance: ["Report findings"]
                }
              ],
              finalization: {
                instruction: "Summarize audit findings.",
                reviewerRequired: false
              }
            }),
            sessionId: "p1",
            stopReason: "end_turn"
          };
        }
        return {
          text: JSON.stringify({
            taskId: "t1",
            status: "done",
            summary: "Audit complete: no JWT bypass found.",
            changedFiles: [],
            artifacts: [],
            tests: [],
            blockers: []
          }),
          sessionId: "w1",
          stopReason: "end_turn"
        };
      }
      async cancel(): Promise<void> {}
      async close(): Promise<void> {}
    }

    const agentOptions: AgentRuntimeOptions = {
      provider: { create: () => new SynthesisHarness() },
      bindings: {
        planner: { harness: "stub" },
        workers: { coder: { harness: "stub" } },
        defaultWorker: { harness: "stub" }
      },
      resolveHarness: () => stubDescriptor(),
      roles
    };

    const orchestrator = new Orchestrator({
      planner: new HarnessPlanner(agentOptions),
      executor: new HarnessTaskExecutor(agentOptions),
      events: { emit: () => undefined },
      roles,
      fastPath: true,
      reviewPolicy: "never"
    });

    const result = await orchestrator.run("Audit auth security", process.cwd());
    expect(result.status).toBe("completed");
    // Planner prompt included the Role Catalog & configured MCP server list
    expect(capturedPrompts[0]).toContain("Available Agent Roles");
    expect(capturedPrompts[0]).toContain("sec-scanner");
    // Synthesized role registered as ephemeral in RoleRegistry
    const synthesized = roles.resolve("auth-auditor");
    expect(synthesized?.scope).toBe("ephemeral");
    expect(synthesized?.persona).toContain("OAuth/JWT");
    // Worker received synthesized role persona, tool allowlist, and bound MCP server
    expect(capturedPrompts[1]).toContain("OAuth/JWT authentication security");
    expect(capturedPrompts[1]).toContain("Allowed tools ONLY: read, search");
    expect(capturedMcps[1]?.some((m) => m.name === "sec-scanner")).toBe(true);
  });

  it("supports plugin role contributions, /role TUI commands, and Web UI /api/roles endpoints", async () => {
    const cwd = makeTempDir("ateam-roles-e2e-ws-");
    const home = makeTempDir("ateam-roles-e2e-home-");
    const configPath = join(home, "config.yaml");
    writeGlobalConfig(teamConfigSchema.parse({}), configPath);

    const pluginRegistry = new PluginRegistry();
    await pluginRegistry.activate({
      manifest: {
        id: "@ateam/test-role-pack",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION
      },
      activate(ctx) {
        ctx.register({
          kind: "role",
          id: "db-migrator",
          template: {
            id: "db-migrator",
            extends: "worker",
            persona: "Database schema migration specialist.",
            allowedTools: ["read", "edit", "execute"]
          }
        });
      }
    });

    const roleRegistry = new RoleRegistry({
      cwd,
      userHomeDir: home,
      pluginRoles: pluginRegistry.list("role").map((c) => c.template)
    });
    const controller = createManagementController({
      configPath,
      cwd,
      databasePath: join(home, "state.sqlite"),
      pluginRegistry,
      roleRegistry
    });

    // 1. Plugin role appears in snapshot
    const initial = await controller.refresh();
    expect(initial.roles?.some((r) => r.id === "db-migrator" && r.scope === "plugin")).toBe(true);

    // 2. /role create, /role save, /role list, /role delete via slash command
    const store = createTuiStore({ cwd, plannerHarness: "codex" });
    const parsedCreate = parseRoleCreateArgs([
      "docs-checker",
      "--extends",
      "researcher",
      "--tools",
      "read,search",
      "--ephemeral",
      "Verify markdown links and code snippets"
    ]);
    expect(parsedCreate?.id).toBe("docs-checker");
    expect(parsedCreate?.scope).toBe("ephemeral");

    let switchedTab = "";
    const noopHandlers = {
      triggerSteer: () => undefined,
      runBtwObserver: () => undefined,
      selectWorkerSession: () => undefined,
      returnToPlanner: () => undefined,
      selectPluginTheme: () => undefined,
      runScheduleCommand: () => "",
      runGoalCommand: () => "",
      stopGoalMode: () => undefined,
      getScheduleSnapshot: () => ({ jobs: [], activeCount: 0, nextJob: null }),
      getGoalMode: () => null
    };
    const runCmd = (line: string) =>
      executeSlashCommand(
        line,
        store.getSnapshot(),
        store,
        cwd,
        () => undefined,
        (tab) => {
          switchedTab = tab;
        },
        () => undefined,
        () => undefined,
        createThemeState("dark"),
        async () => createThemeState("dark"),
        noopHandlers,
        controller,
        undefined,
        pluginRegistry
      );

    await runCmd("/roles");
    expect(switchedTab).toBe("roles");

    await runCmd("/role create api-reviewer --extends researcher --tools read,search --ephemeral Review REST API schemas");
    expect(roleRegistry.resolve("api-reviewer")?.scope).toBe("ephemeral");

    await runCmd("/role save api-reviewer");
    expect(roleRegistry.resolve("api-reviewer")?.scope).toBe("workspace");
    expect(existsSync(join(cwd, ".ateam", "roles", "api-reviewer.yaml"))).toBe(true);

    await runCmd("/role show api-reviewer");
    expect(store.getSnapshot().transcript.at(-1)?.text).toContain("Review REST API schemas");

    // 3. Web UI plugin /api/roles CRUD + HTML tab check
    const webRegistry = new PluginRegistry();
    await webRegistry.activate(createWebUiPlugin({ host: "127.0.0.1", port: 0, token: "test-tok" }));
    const bridge: TuiWebBridge = {
      store,
      pluginRegistry: webRegistry,
      managementController: controller,
      submitGoal: () => true,
      navigate: () => undefined,
      setPanel: () => undefined,
      snapshot: () => ({
        activeTab: "chat",
        focusArea: "main",
        openPanels: { sessions: false, files: false, terminal: false },
        pluginPanels: []
      }),
      state: () => store.getSnapshot()
    };
    await webRegistry.runHooks("tui/ready", bridge);
    const webCmd = webRegistry.list("command").find((c) => c.name === "web");
    const urlText = String(await webCmd!.execute(""));
    const match = urlText.match(/http:\/\/[^\s]+/);
    expect(match).not.toBeNull();
    const baseUrl = match![0].split("?")[0]!.replace(/\/+$/, "");
    const headers = {
      Authorization: "Bearer test-tok",
      "Content-Type": "application/json"
    };

    try {
      const htmlRes = await fetch(`${baseUrl}/?token=test-tok`);
      const html = await htmlRes.text();
      expect(html).toContain("['roles','Roles']");
      expect(html).toContain("renderRoles");

      const listRes = await fetch(`${baseUrl}/api/roles`, { headers });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { roles: Array<{ id: string; scope: string }> };
      expect(listJson.roles.some((r) => r.id === "api-reviewer" && r.scope === "workspace")).toBe(true);

      const createRes = await fetch(`${baseUrl}/api/roles`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          id: "web-auditor",
          extends: "researcher",
          persona: "Web UI synthesized auditor",
          allowedTools: ["read", "search"],
          scope: "ephemeral"
        })
      });
      expect(createRes.status).toBe(201);
      expect(roleRegistry.resolve("web-auditor")?.scope).toBe("ephemeral");

      const saveRes = await fetch(`${baseUrl}/api/roles/save`, {
        method: "POST",
        headers,
        body: JSON.stringify({ id: "web-auditor", scope: "workspace" })
      });
      expect(saveRes.status).toBe(200);
      expect(roleRegistry.resolve("web-auditor")?.scope).toBe("workspace");

      const delRes = await fetch(
        `${baseUrl}/api/roles?id=web-auditor&scope=workspace`,
        { method: "DELETE", headers }
      );
      expect(delRes.status).toBe(200);
      expect(roleRegistry.resolve("web-auditor")).toBeUndefined();
    } finally {
      await webRegistry.runHooks("tui/stopping", bridge);
      await webRegistry.dispose();
      await pluginRegistry.dispose();
    }
  });

  it("prevents substring bypasses in allowedTools/deniedTools, enforces permissionCeiling=safe, and parses --workspace <mode>", () => {
    const registry = new RoleRegistry();
    const auditor = registry.registerEphemeral({
      id: "strict-auditor",
      extends: "researcher",
      persona: "Strict read-only auditor.",
      constraints: [],
      checklist: [],
      allowedTools: ["read", "search"]
    });

    // "read" must NOT match free-form title "Write README.md"
    expect(
      evaluateRoleToolAccess(auditor, makePermissionRequest("edit", "Write README.md")).allowed
    ).toBe(false);
    // deniedTools: ["edit"] must NOT block reading "src/editor.ts"
    expect(
      evaluateRoleToolAccess(auditor, makePermissionRequest("read", "Read src/editor.ts")).allowed
    ).toBe(true);

    // permissionCeiling: "safe" denies non-read/search tool calls
    expect(
      evaluateRoleToolAccess(
        { id: "safe-role", defaultWorkspace: "shared", permissionCeiling: "safe" },
        makePermissionRequest("execute", "run_tests")
      ).allowed
    ).toBe(false);
    expect(
      evaluateRoleToolAccess(
        { id: "safe-role", defaultWorkspace: "shared", permissionCeiling: "safe" },
        makePermissionRequest("read", "read_file")
      ).allowed
    ).toBe(true);

    // `/role create <id> --workspace readonly <persona>` sets defaultWorkspace instead of swallowing "readonly"
    const parsed = parseRoleCreateArgs([
      "my-auditor",
      "--workspace",
      "readonly",
      "Inspect",
      "auth",
      "flows"
    ]);
    expect(parsed).not.toBeNull();
    expect(parsed?.defaultWorkspace).toBe("readonly");
    expect(parsed?.persona).toBe("Inspect auth flows");
  });
});
