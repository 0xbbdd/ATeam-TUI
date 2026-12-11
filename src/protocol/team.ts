import { z } from "zod";

export const roleSchema = z.enum([
  "planner",
  "worker",
  "coder",
  "researcher",
  "tester",
  "writer",
  "reviewer",
  "integrator"
]);

export type AgentRole = z.infer<typeof roleSchema>;

export const workspaceModeSchema = z.enum(["readonly", "shared", "isolated"]);
export type WorkspaceMode = z.infer<typeof workspaceModeSchema>;

export const taskPrioritySchema = z.enum(["high", "medium", "low"]);
export type TaskPriority = z.infer<typeof taskPrioritySchema>;

export const taskSpecSchema = z.object({
  id: z.string().min(1).max(120),
  role: roleSchema.exclude(["planner"]),
  title: z.string().min(1).max(240),
  instruction: z.string().min(1),
  dependsOn: z.array(z.string().min(1)).default([]),
  workspace: workspaceModeSchema.default("shared"),
  acceptance: z.array(z.string().min(1)).min(1),
  priority: taskPrioritySchema.default("medium"),
  agent: z.string().min(1).optional(),
  timeoutSeconds: z.number().int().positive().optional()
});

export type TaskSpec = z.infer<typeof taskSpecSchema>;

export const teamPlanSchema = z.object({
  version: z.literal(1),
  intent: z.string().min(1),
  tasks: z.array(taskSpecSchema).min(1),
  finalization: z
    .object({
      instruction: z.string().min(1),
      reviewerRequired: z.boolean().default(false)
    })
    .optional()
});

export type TeamPlan = z.infer<typeof teamPlanSchema>;

export const taskResultStatusSchema = z.enum([
  "done",
  "blocked",
  "failed",
  "cancelled"
]);

export type TaskResultStatus = z.infer<typeof taskResultStatusSchema>;

export const testEvidenceSchema = z.object({
  command: z.string().min(1),
  status: z.enum(["passed", "failed", "skipped"]),
  output: z.string().optional()
});

export const taskResultSchema = z.object({
  taskId: z.string().min(1),
  status: taskResultStatusSchema,
  summary: z.string().default(""),
  changedFiles: z.array(z.string()).default([]),
  artifacts: z.array(z.string()).default([]),
  tests: z.array(testEvidenceSchema).default([]),
  blockers: z.array(z.string()).default([])
});

export type TaskResult = z.infer<typeof taskResultSchema>;

export const reviewResultSchema = z.object({
  taskId: z.string().min(1),
  approved: z.boolean(),
  summary: z.string().default(""),
  issues: z.array(z.string()).default([])
});

export type ReviewResult = z.infer<typeof reviewResultSchema>;

export type TeamPlanInput = z.input<typeof teamPlanSchema>;
export type TaskSpecInput = z.input<typeof taskSpecSchema>;
