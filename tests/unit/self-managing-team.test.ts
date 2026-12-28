import { describe, expect, it } from "vitest";
import { Orchestrator } from "../../src/orchestrator/orchestrator.js";
import { RoleRegistry } from "../../src/orchestrator/roles.js";
import { SharedBoard } from "../../src/orchestrator/shared-board.js";
import type {
  Planner,
  RunContext,
  TaskExecutor
} from "../../src/orchestrator/contracts.js";
import type { TaskResult, TaskSpec, TeamPlan } from "../../src/protocol/team.js";
import { formatGoalStatusText, parseGoalCommand } from "../../src/tui/goal.js";
import type { McpToolCallResult } from "../../src/orchestrator/p2p-mcp.js";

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
