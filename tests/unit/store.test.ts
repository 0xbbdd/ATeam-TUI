import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import {
  reviewResultSchema,
  taskResultSchema,
  teamPlanSchema
} from "../../src/protocol/team.js";
import { SqliteRunStore } from "../../src/storage/index.js";

const tempDirectories: string[] = [];
const stores: SqliteRunStore[] = [];

function makeTempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "ateam-store-test-"));
  tempDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const store of stores.splice(0)) {
    store.close();
  }
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("SqliteRunStore", () => {
  it("persists runs, plans, tasks, results, and reviews", async () => {
    const directory = makeTempDirectory();
    const databasePath = join(directory, ".ateam", "state.sqlite");
    const store = new SqliteRunStore(databasePath);
    stores.push(store);

    const plan = teamPlanSchema.parse({
      version: 1,
      intent: "Implement config and storage",
      tasks: [
        {
          id: "task-1",
          role: "coder",
          title: "Implement store",
          instruction: "Persist orchestration state",
          dependsOn: [],
          workspace: "isolated",
          acceptance: ["state round-trips"],
          priority: "high"
        }
      ]
    });
    const result = taskResultSchema.parse({
      taskId: "task-1",
      status: "done",
      summary: "store implemented",
      changedFiles: ["src/storage/store.ts"],
      artifacts: ["report.md"],
      tests: [{ command: "pnpm test", status: "passed" }],
      blockers: []
    });
    const review = reviewResultSchema.parse({
      taskId: "task-1",
      approved: true,
      summary: "looks good",
      issues: []
    });

    await store.createRun("run-1", "Build platform", directory);
    await store.savePlan("run-1", plan);
    await store.updateTask("run-1", "task-1", "running");
    await store.saveResult("run-1", result);
    await store.saveReview("run-1", review);
    await store.updateRun("run-1", "completed", "done");

    expect(store.getRun("run-1")).toMatchObject({
      id: "run-1",
      goal: "Build platform",
      cwd: directory,
      status: "completed",
      summary: "done",
      plan
    });
    expect(store.getTask("run-1", "task-1")).toMatchObject({
      taskId: "task-1",
      role: "coder",
      status: "completed",
      spec: plan.tasks[0]
    });
    expect(store.getResult("run-1", "task-1")?.result).toEqual(result);
    expect(store.getReview("run-1", "task-1")?.review).toEqual(review);
    expect(store.listTasks("run-1")).toHaveLength(1);
    expect(store.listResults("run-1")).toHaveLength(1);
    expect(store.listReviews("run-1")).toHaveLength(1);

    store.close();
    stores.splice(stores.indexOf(store), 1);
    expect(() => store.getRun("run-1")).toThrow("already closed");

    const reopened = new SqliteRunStore({ databasePath });
    stores.push(reopened);
    expect(reopened.getRun("run-1")?.status).toBe("completed");
    expect(reopened.getResult("run-1", "task-1")?.result.summary).toBe(
      "store implemented"
    );
  });

  it("upserts retries and rejects writes for missing runs/tasks", async () => {
    const directory = makeTempDirectory();
    const store = new SqliteRunStore({ path: join(directory, "state.sqlite") });
    stores.push(store);

    await expect(store.updateRun("missing", "failed")).rejects.toThrow("Run not found");
    await store.createRun("run-1", "Goal", directory);
    await expect(
      store.savePlan("run-1", teamPlanSchema.parse({
        version: 1,
        intent: "test",
        tasks: [
          {
            id: "task-1",
            role: "tester",
            title: "test",
            instruction: "test",
            workspace: "shared",
            acceptance: ["done"]
          }
        ]
      }))
    ).resolves.toBeUndefined();

    const first = taskResultSchema.parse({
      taskId: "task-1",
      status: "failed",
      summary: "first"
    });
    const second = taskResultSchema.parse({
      taskId: "task-1",
      status: "done",
      summary: "second"
    });
    await store.saveResult("run-1", first);
    await store.saveResult("run-1", second);
    expect(store.listResults("run-1")).toHaveLength(1);
    expect(store.getResult("run-1", "task-1")?.result.summary).toBe("second");
    expect(store.getTask("run-1", "task-1")?.status).toBe("completed");

    // Revising a plan that reuses task-1 must reset its status back to queued.
    await store.savePlan(
      "run-1",
      teamPlanSchema.parse({
        version: 1,
        intent: "revised",
        tasks: [
          {
            id: "task-1",
            role: "coder",
            title: "retry task",
            instruction: "revised work",
            workspace: "shared",
            acceptance: ["done"]
          }
        ]
      })
    );
    expect(store.getTask("run-1", "task-1")?.status).toBe("queued");
    expect(store.getTask("run-1", "task-1")?.role).toBe("coder");
  });
});
