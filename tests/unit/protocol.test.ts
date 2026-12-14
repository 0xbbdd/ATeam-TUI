import { describe, expect, it } from "vitest";
import { parseWithSchema } from "../../src/protocol/parse.js";
import { taskResultSchema, teamPlanSchema } from "../../src/protocol/team.js";

describe("team protocol", () => {
  it("extracts a JSON plan from a fenced block", () => {
    const text = `Here is the plan:\n\n\`\`\`json\n${JSON.stringify({
      version: 1,
      intent: "ship it",
      tasks: [
        {
          id: "t1",
          role: "coder",
          title: "Implement",
          instruction: "Write code",
          dependsOn: [],
          workspace: "isolated",
          acceptance: ["tests pass"],
          priority: "high"
        }
      ]
    })}\n\`\`\``;

    const plan = parseWithSchema(text, teamPlanSchema);
    expect(plan.tasks[0]?.id).toBe("t1");
    expect(plan.tasks[0]?.priority).toBe("high");
  });

  it("applies defaults to worker results", () => {
    const result = parseWithSchema(
      "```json\n{\"taskId\":\"t1\",\"status\":\"done\",\"summary\":\"ok\"}\n```",
      taskResultSchema
    );
    expect(result.changedFiles).toEqual([]);
    expect(result.tests).toEqual([]);
  });

  it("rejects malformed plans", () => {
    expect(() =>
      parseWithSchema("```json\n{\"version\":1,\"tasks\":[]}\n```", teamPlanSchema)
    ).toThrow(/expected schema/i);
  });

  it("skips earlier non-matching JSON blocks and validates later matching blocks", () => {
    const text = [
      "I checked the existing config:",
      "```json",
      "{\"note\": \"unrelated snippet\"}",
      "```",
      "Here is the actual plan:",
      "```json",
      JSON.stringify({
        version: 1,
        intent: "ship fix",
        tasks: [
          {
            id: "t1",
            role: "coder",
            title: "Fix",
            instruction: "Patch parser",
            dependsOn: [],
            workspace: "isolated",
            acceptance: ["passes"]
          }
        ]
      }),
      "```"
    ].join("\n");

    const plan = parseWithSchema(text, teamPlanSchema);
    expect(plan.intent).toBe("ship fix");
    expect(plan.tasks[0]?.id).toBe("t1");
  });
});
