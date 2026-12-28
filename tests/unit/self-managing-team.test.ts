import { describe, expect, it } from "vitest";
import { Orchestrator } from "../../src/orchestrator/orchestrator.js";
import { RoleRegistry } from "../../src/orchestrator/roles.js";
import { SharedBoard } from "../../src/orchestrator/shared-board.js";
import { SqliteRunStore } from "../../src/storage/store.js";
import type {
  Planner,
  RunContext,
  TaskExecutor
} from "../../src/orchestrator/contracts.js";
import type { TaskResult, TaskSpec, TeamPlan } from "../../src/protocol/team.js";
import { formatGoalStatusText, parseGoalCommand } from "../../src/tui/goal.js";
import type { McpToolCallResult } from "../../src/orchestrator/p2p-mcp.js";
import { createTuiStore } from "../../src/tui/store.js";
import {
  executeSlashCommand,
  formatBoardAndTopologyText
} from "../../src/tui/commands.js";
import { createThemeState } from "../../src/tui/theme.js";
import {
  PluginRegistry,
  createWebUiPlugin,
  type TuiWebBridge
} from "../../src/plugins/index.js";

async function callMcpTool<T>(
  url: string,
  token: string,
  taskId: string,
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ isError: boolean; payload: T }> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "X-ATeam-Task-Id": taskId
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: `${taskId}-${name}-${Math.random()}`,
      method: "tools/call",
      params: { name, arguments: args }
    })
  });
  expect(res.status).toBe(200);
  const rpc = (await res.json()) as { result: McpToolCallResult };
  const payload = JSON.parse(rpc.result.content[0]!.text) as T;
  return { isError: rpc.result.isError === true, payload };
}

async function listMcpTools(
  url: string,
  token: string
): Promise<Array<{ name: string }>> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "list-tools",
      method: "tools/list"
    })
  });
  expect(res.status).toBe(200);
  const rpc = (await res.json()) as {
    result: { tools: Array<{ name: string }> };
  };
  return rpc.result.tools;
}

describe("P0: Mutable SharedBoard", () => {
  it("detects overlapping file claims, narrows in place, and returns zero stale claims after withdrawal", () => {
    const board = new SharedBoard();
    const first = board.claim({
      ownerTaskId: "t1",
      scope: "audio-pipeline",
      summary: "Implement audio encoders",
      files: ["src/audio/aac.ts", "src/media.ts"]
    });
    expect(first.overlaps).toHaveLength(0);

    // Peer claims overlapping file -> overlap warning returned
    const second = board.claim({
      ownerTaskId: "t2",
      scope: "video-pipeline",
      summary: "Implement MPEG-4 encoder",
      files: ["src/media.ts", "src/video/mpeg4.ts"]
    });
    expect(second.overlaps).toHaveLength(1);
    expect(second.overlaps[0]?.overlappingFiles).toEqual(["src/media.ts"]);

    // t1 narrows claim in place to release src/media.ts
    const narrowed = board.updateClaim({
      id: first.claim.id,
      callerTaskId: "t1",
      files: ["src/audio/aac.ts"],
      summary: "Narrowed to AAC only"
    });
    expect(narrowed.files).toEqual(["src/audio/aac.ts"]);

    // t1 withdraws claim -> active query never retrieves withdrawn claims (SMAT invariant)
    board.withdrawClaim({
      id: first.claim.id,
      callerTaskId: "t1",
      reason: "Completed and handed off"
    });
    const active = board.query({ kinds: ["claim"] });
    expect(active.claims.map((c) => c.id)).toEqual([second.claim.id]);
    expect(active.totalActiveClaims).toBe(1);

    // Superseding notes hides stale versions from default pull queries
    const oldNote = board.postNote({
      authorTaskId: "t1",
      kind: "convention",
      topic: "plugin-interface",
      content: "Draft v1 plugin interface"
    });
    const newNote = board.postNote({
      authorTaskId: "t1",
      kind: "convention",
      topic: "plugin-interface",
      content: "Final v2 auto-discovery plugin interface",
      supersedesId: oldNote.id
    });
    const notesRes = board.query({ query: "plugin", kinds: ["convention"] });
    expect(notesRes.notes).toHaveLength(1);
    expect(notesRes.notes[0]?.id).toBe(newNote.id);
  });
});

describe("P1: Bounded Self-Managing Team Mode (team_recruit / team_retire / SharedBoard)", () => {
  it("recruits a specialized teammate with customRole, preserves notes after retirement, and enforces depth guardrails", async () => {
    const roles = new RoleRegistry();
    const sharedBoard = new SharedBoard();
    let mcpToolNames: string[] = [];
    let recruitedTaskId = "";
    let depthRejectedReason = "";
    let noteSeenBySeedAfterRetire = "";

    const planner: Planner = {
      async createPlan(goal: string): Promise<TeamPlan> {
        return {
          version: 1,
          mode: "delegate",
          intent: goal,
          tasks: [
            {
              id: "t1",
              role: "coder",
              title: "Seed builder",
              instruction: "Build video + audio system and recruit help if needed",
              dependsOn: [],
              workspace: "isolated",
              acceptance: ["Both video and audio verified"],
              priority: "high"
            }
          ],
          finalization: {
            instruction: "Summarize combined team results",
            reviewerRequired: false
          }
        };
      }
    };

    const executor: TaskExecutor = {
      async executeTask(task: TaskSpec, context: RunContext): Promise<TaskResult> {
        const mcp = context.p2pMcp;
        expect(mcp).toBeDefined();
        const { url, token } = mcp!;

        if (task.id === "t1") {
          mcpToolNames = (await listMcpTools(url, token)).map((t) => t.name);

          // Post initial claim on shared board
          const claimRes = await callMcpTool<{ ok: boolean; claim: { id: string } }>(
            url,
            token,
            "t1",
            "board_claim",
            {
              scope: "video-encoder",
              summary: "Implementing MPEG-4 encoder",
              files: ["src/video/mpeg4.ts"]
            }
          );
          expect(claimRes.isError).toBe(false);

          // Recruit an audio specialist using an ephemeral customRole
          const recruitRes = await callMcpTool<{
            ok: boolean;
            taskId: string;
            depth: number;
          }>(url, token, "t1", "team_recruit", {
            role: "audio-specialist",
            title: "Build AAC encoder",
            instruction: "Implement AAC encoder and post verified test result on board",
            workspace: "isolated",
            customRole: {
              id: "audio-specialist",
              extends: "worker",
              persona: "Audio codec specialist",
              constraints: ["Do not touch video files"],
              checklist: ["Verify AAC output"]
            }
          });
          expect(recruitRes.isError).toBe(false);
          expect(recruitRes.payload.ok).toBe(true);
          expect(recruitRes.payload.depth).toBe(1);
          recruitedTaskId = recruitRes.payload.taskId;

          // Wait for recruited teammate to complete & retire
          const awaited = await callMcpTool<{
            found: boolean;
            status: string;
            result?: TaskResult;
          }>(url, token, "t1", "team_await", {
            taskId: recruitedTaskId,
            waitMs: 5_000
          });
          expect(awaited.payload.found).toBe(true);
          expect(awaited.payload.result?.status).toBe("done");

          // After r1 retires, its active claims are gone, while its test_result note remains pullable!
          const boardRes = await callMcpTool<{
            claims: Array<{ ownerTaskId: string }>;
            notes: Array<{ authorTaskId: string; kind: string; content: string }>;
          }>(url, token, "t1", "board_query", { query: "AAC" });
          expect(boardRes.payload.claims.some((c) => c.ownerTaskId === recruitedTaskId)).toBe(false);
          noteSeenBySeedAfterRetire =
            boardRes.payload.notes.find((n) => n.kind === "test_result")?.content ?? "";

          return {
            taskId: task.id,
            status: "done",
            summary: "MPEG-4 done and integrated AAC from recruited teammate",
            changedFiles: ["src/video/mpeg4.ts"],
            artifacts: [],
            tests: [],
            blockers: []
          };
        }

        // Inside recruited worker r1 (depth=1; maxNestedDepth=1 -> recruiting deeper must be rejected!)
        await callMcpTool(url, token, task.id, "board_claim", {
          scope: "audio-encoder",
          summary: "Implementing AAC encoder",
          files: ["src/audio/aac.ts"]
        });

        const deepRecruit = await callMcpTool<{ error?: string }>(
          url,
          token,
          task.id,
          "team_recruit",
          {
            role: "coder",
            title: "Too deep helper",
            instruction: "Should be blocked by maxNestedDepth=1"
          }
        );
        expect(deepRecruit.isError).toBe(true);
        depthRejectedReason = deepRecruit.payload.error ?? "";

        await callMcpTool(url, token, task.id, "board_post_note", {
          kind: "test_result",
          topic: "AAC encoder tests",
          content: "AAC encoder passed 12/12 unit tests."
        });

        const retireRes = await callMcpTool<{ ok: boolean; withdrawnClaims: number }>(
          url,
          token,
          task.id,
          "team_retire",
          { summary: "AAC module complete and tested." }
        );
        expect(retireRes.isError).toBe(false);
        expect(retireRes.payload.withdrawnClaims).toBe(1);

        return {
          taskId: task.id,
          status: "done",
          summary: "AAC encoder completed and retired",
          changedFiles: ["src/audio/aac.ts"],
          artifacts: [],
          tests: [{ command: "pytest tests/test_aac.py", status: "passed" }],
          blockers: []
        };
      }
    };

    const orchestrator = new Orchestrator({
      planner,
      executor,
      events: { emit: () => undefined },
      roles,
      sharedBoard,
      maxConcurrency: 4,
      maxNestedDepth: 1,
      reviewPolicy: "never",
      fastPath: true
    });

    const result = await orchestrator.run("Build multimedia codec suite", process.cwd(), {
      selfManage: true
    });

    expect(result.status).toBe("completed");
    expect(result.results.map((r) => r.taskId)).toEqual(["t1", "r1"]);
    expect(mcpToolNames).toEqual(
      expect.arrayContaining([
        "team_list_peers",
        "team_send_message",
        "team_read_inbox",
        "board_claim",
        "board_update_claim",
        "board_withdraw_claim",
        "board_post_note",
        "board_delete_note",
        "board_query",
        "team_list_roles",
        "team_recruit",
        "team_await",
        "team_retire"
      ])
    );
    expect(roles.resolve("audio-specialist")?.scope).toBe("ephemeral");
    expect(depthRejectedReason).toContain("maxNestedDepth=1");
    expect(noteSeenBySeedAfterRetire).toContain("AAC encoder passed 12/12");
    // All claims cleanly withdrawn at run completion (zero stale claims)
    expect(sharedBoard.getSnapshot().activeClaims).toHaveLength(0);
  });

  it("parses and formats /goal --self-manage", () => {
    const parsed = parseGoalCommand(
      '--max 10 --verify "pnpm check" --self-manage Build plugin system'
    );
    expect(parsed.kind).toBe("start");
    if (parsed.kind === "start") {
      expect(parsed.selfManage).toBe(true);
      expect(parsed.maxRounds).toBe(10);
      expect(parsed.verifyCommand).toBe("pnpm check");
      expect(parsed.objective).toBe("Build plugin system");
    }

    const status = formatGoalStatusText({
      id: "goal-1",
      objective: "Build plugin system",
      status: "running",
      currentRound: 2,
      maxRounds: 10,
      selfManage: true,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      rounds: []
    });
    expect(status).toContain("self-manage");
  });
});

describe("P2: Live SharedBoard & Recruitment Topology in TUI and Web UI", () => {
  it("streams board.updated, team.recruited, team.retired to TuiStore, /board command, and Web UI /api/board", async () => {
    const store = createTuiStore({ cwd: "/work/demo", plannerHarness: "codex" });
    const board = new SharedBoard();
    store.attachSharedBoard(board);
    board.subscribe((snapshot) => {
      void store.events.emit({ type: "board.updated", runId: "run-p2", snapshot });
    });

    const { claim } = board.claim({
      ownerTaskId: "t1",
      scope: "audio-codec",
      summary: "Implement AAC encoder",
      files: ["src/audio/aac.ts"]
    });
    board.postNote({
      authorTaskId: "t1",
      kind: "convention",
      topic: "plugin-registry",
      content: "Add codecs under src/codecs/*.ts without modifying index.ts"
    });
    await store.events.emit({
      type: "team.recruited",
      runId: "run-p2",
      parentTaskId: "t1",
      taskId: "r1",
      role: "audio-specialist",
      title: "Implement AAC",
      depth: 1
    });
    await store.events.emit({
      type: "team.retired",
      runId: "run-p2",
      taskId: "r1",
      summary: "AAC verified",
      withdrawnClaims: 0
    });

    const snap = store.getSnapshot();
    expect(snap.recruitmentTree).toHaveLength(1);
    expect(snap.recruitmentTree[0]?.parentTaskId).toBe("t1");
    expect(snap.recruitmentTree[0]?.taskId).toBe("r1");
    expect(snap.retiredTasks).toContain("r1");
    expect(snap.workerSessions.some((ws) => ws.taskId === "r1")).toBe(true);
    expect(snap.sharedBoard?.activeClaims).toHaveLength(1);

    const rendered = formatBoardAndTopologyText(snap);
    expect(rendered).toContain("t1 → r1 (audio-specialist, depth 1) [retired]");
    expect(rendered).toContain("audio-codec");
    expect(rendered).toContain("plugin-registry");

    // Verify Web UI /api/board and /api/board/withdraw + HTML card
    const webRegistry = new PluginRegistry();
    await webRegistry.activate(
      createWebUiPlugin({ host: "127.0.0.1", port: 0, token: "p2-tok" })
    );
    const bridge: TuiWebBridge = {
      store,
      pluginRegistry: webRegistry,
      submitGoal: () => true,
      withdrawBoardClaim: (id, reason) => store.withdrawBoardClaim(id, reason),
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
    const baseUrl = urlText.match(/http:\/\/[^\s]+/)![0].split("?")[0]!.replace(/\/+$/, "");
    const headers = {
      Authorization: "Bearer p2-tok",
      "Content-Type": "application/json"
    };

    try {
      const html = await (await fetch(`${baseUrl}/?token=p2-tok`)).text();
      expect(html).toContain("Shared Board &amp; Team Topology");
      expect(html).toContain("/api/board/withdraw");

      const getRes = await fetch(`${baseUrl}/api/board`, { headers });
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as {
        sharedBoard: { activeClaims: Array<{ id: string }> };
        recruitmentTree: Array<{ taskId: string }>;
        retiredTasks: string[];
      };
      expect(getJson.sharedBoard.activeClaims[0]?.id).toBe(claim.id);
      expect(getJson.recruitmentTree[0]?.taskId).toBe("r1");
      expect(getJson.retiredTasks).toContain("r1");

      // Human withdraws claim via Web UI API
      const wRes = await fetch(`${baseUrl}/api/board/withdraw`, {
        method: "POST",
        headers,
        body: JSON.stringify({ id: claim.id, reason: "Reassigned by human" })
      });
      expect(wRes.status).toBe(200);
      expect(board.getSnapshot().activeClaims).toHaveLength(0);

      // Re-claim and withdraw via TUI /board withdraw slash command
      const { claim: claim2 } = board.claim({
        ownerTaskId: "t1",
        scope: "video-codec",
        summary: "Implement MPEG-4"
      });
      await executeSlashCommand(
        `/board withdraw ${claim2.id}`,
        store.getSnapshot(),
        store,
        "/work/demo",
        () => undefined,
        () => undefined,
        () => undefined,
        () => undefined,
        createThemeState("dark"),
        async () => createThemeState("dark"),
        {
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
        }
      );
      expect(board.getSnapshot().activeClaims).toHaveLength(0);
    } finally {
      await webRegistry.runHooks("tui/stopping", bridge);
      await webRegistry.dispose();
    }
  });

  it("persists dynamically recruited tasks in SqliteRunStore and supports CJK queries + superseding notes at capacity", async () => {
    const store = new SqliteRunStore(":memory:");
    try {
      const board = new SharedBoard({ maxActiveNotes: 1 });
      const n1 = board.postNote({
        authorTaskId: "t1",
        kind: "discovery",
        topic: "认证模块边界",
        content: "使用 JWT 中间件隔离鉴权逻辑"
      });
      // CJK query should match relevant note, not match unrelated queries
      expect(board.query({ query: "认证" }).notes.map((n) => n.id)).toEqual([n1.id]);
      expect(board.query({ query: "不存在的模块" }).notes).toHaveLength(0);
      // Superseding an active note succeeds even when at maxActiveNotes=1
      const n2 = board.postNote({
        authorTaskId: "t1",
        kind: "discovery",
        topic: "认证模块边界 v2",
        content: "升级到 OAuth2 + JWT",
        supersedesId: n1.id
      });
      expect(board.query().notes.map((n) => n.id)).toEqual([n2.id]);

      const basePlan: TeamPlan = {
        version: 1,
        mode: "delegate",
        intent: "Recruit under SQLite",
        tasks: [
          {
            id: "t1",
            role: "coder",
            title: "Lead task",
            instruction: "Recruit helper",
            dependsOn: [],
            workspace: "shared",
            acceptance: ["Helper runs and persists"],
            priority: "high"
          }
        ],
        finalization: { instruction: "Done", reviewerRequired: false }
      };

      const orchestrator = new Orchestrator({
        planner: {
          async createPlan() {
            return basePlan;
          },
          async finalize(_goal, _plan, results) {
            return `Finalized ${results.length} tasks`;
          }
        },
        executor: {
          async executeTask(task, ctx) {
            if (task.id === "t1" && ctx.p2pMcp) {
              const recruitRes = await fetch(ctx.p2pMcp.url, {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${ctx.p2pMcp.token}`,
                  "Content-Type": "application/json",
                  "X-ATeam-Task-Id": task.id
                },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "tools/call",
                  params: {
                    name: "team_recruit",
                    arguments: {
                      role: "researcher",
                      title: "Investigate schema",
                      instruction: "Check SQLite tables"
                    }
                  }
                })
              });
              const payload = (await recruitRes.json()) as {
                result?: { content?: Array<{ text: string }> };
              };
              const recruited = JSON.parse(payload.result?.content?.[0]?.text ?? "{}") as {
                ok: boolean;
                taskId: string;
              };
              expect(recruited.ok).toBe(true);
              await fetch(ctx.p2pMcp.url, {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${ctx.p2pMcp.token}`,
                  "Content-Type": "application/json",
                  "X-ATeam-Task-Id": task.id
                },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: 2,
                  method: "tools/call",
                  params: {
                    name: "team_await",
                    arguments: { taskId: recruited.taskId, waitMs: 5000 }
                  }
                })
              });
            }
            return {
              taskId: task.id,
              status: "done",
              summary: `Completed ${task.id}`,
              changedFiles: [],
              artifacts: [],
              tests: [],
              blockers: []
            };
          }
        },
        events: { emit() {} },
        store,
        selfManage: true,
        reviewPolicy: "never"
      });

      const run = await orchestrator.run("Test SQLite recruitment", "/tmp");
      expect(run.status).toBe("completed");
      expect(run.results.map((r) => r.taskId).sort()).toEqual(["r1", "t1"]);
      expect(store.getTask(run.runId, "r1")?.status).toBe("completed");
      expect(store.getResult(run.runId, "r1")?.result.status).toBe("done");
    } finally {
      store.close();
    }
  });
});
