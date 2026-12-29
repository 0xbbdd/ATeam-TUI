import { z } from "zod";

export const BUILTIN_ROLES = [
  "planner",
  "worker",
  "coder",
  "researcher",
  "tester",
  "writer",
  "reviewer",
  "integrator"
] as const;

export const builtinRoleSchema = z.enum(BUILTIN_ROLES);
export type BuiltinAgentRole = z.infer<typeof builtinRoleSchema>;

export const ROLE_ID_PATTERN = /^[a-z][a-z0-9_-]{0,47}$/;

export const roleSchema = z
  .string()
  .trim()
  .regex(
    ROLE_ID_PATTERN,
    "role must be lowercase alphanumeric/hyphen/underscore starting with a letter"
  );

export type AgentRole = z.infer<typeof roleSchema>;

export const workspaceModeSchema = z.enum(["readonly", "shared", "isolated"]);
export type WorkspaceMode = z.infer<typeof workspaceModeSchema>;

const TASK_PRIORITY_ALIASES: Readonly<Record<string, "high" | "medium" | "low">> = {
  high: "high",
  critical: "high",
  urgent: "high",
  blocker: "high",
  highest: "high",
  p0: "high",
  p1: "high",
  medium: "medium",
  normal: "medium",
  standard: "medium",
  default: "medium",
  p2: "medium",
  low: "low",
  minor: "low",
  trivial: "low",
  lowest: "low",
  p3: "low",
  p4: "low"
};

export const taskPrioritySchema = z.preprocess(
  (value) => {
    if (typeof value !== "string") return value;
    const normalized = value.trim().toLowerCase();
    return TASK_PRIORITY_ALIASES[normalized] ?? normalized;
  },
  z.enum(["high", "medium", "low"])
);
export type TaskPriority = z.infer<typeof taskPrioritySchema>;

export const customRoleSpecSchema = z.object({
  id: roleSchema.refine((id) => id !== "planner", {
    message: 'custom role id cannot be "planner"'
  }),
  name: z.string().trim().min(1).max(120).optional(),
  extends: roleSchema.default("worker"),
  description: z.string().trim().min(1).max(400).optional(),
  whenToUse: z.string().trim().min(1).max(400).optional(),
  persona: z.string().trim().min(1),
  constraints: z.array(z.string().trim().min(1)).default([]),
  checklist: z.array(z.string().trim().min(1)).default([]),
  workspace: workspaceModeSchema.optional(),
  allowedTools: z.array(z.string().trim().min(1)).optional(),
  deniedTools: z.array(z.string().trim().min(1)).optional(),
  mcpServers: z.array(z.string().trim().min(1)).optional()
});
export type CustomRoleSpec = z.infer<typeof customRoleSpecSchema>;

export const taskSpecSchema = z.object({
  id: z.string().min(1).max(120),
  role: roleSchema.refine((id) => id !== "planner", {
    message: 'task role cannot be "planner"'
  }),
  title: z.string().min(1).max(240),
  instruction: z.string().min(1),
  dependsOn: z.array(z.string().min(1)).default([]),
  workspace: workspaceModeSchema,
  acceptance: z.array(z.string().min(1)).min(1),
  priority: taskPrioritySchema.default("medium"),
  agent: z.string().min(1).optional(),
  timeoutSeconds: z.number().int().positive().optional()
});

export type TaskSpec = z.infer<typeof taskSpecSchema>;

export const planModeSchema = z.enum(["reply", "delegate"]);
export type PlanMode = z.infer<typeof planModeSchema>;

export const teamPlanSchema = z
  .object({
    version: z.literal(1),
    mode: planModeSchema.optional(),
    intent: z.string().min(1),
    directReply: z.string().min(1).optional(),
    customRoles: z.array(customRoleSpecSchema).optional(),
    tasks: z.array(taskSpecSchema).default([]),
    finalization: z
      .object({
        instruction: z.string().min(1),
        reviewerRequired: z.boolean().default(false)
      })
      .optional()
  })
  .superRefine((value, ctx) => {
    const isReply =
      value.mode === "reply" ||
      (value.directReply !== undefined && value.tasks.length === 0);
    if (isReply) {
      if (!value.directReply || value.directReply.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["directReply"],
          message: 'Direct reply plans must include a non-empty "directReply" string.'
        });
      }
      return;
    }
    if (value.tasks.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["tasks"],
        message: 'Delegated plans must include at least one task or a "directReply".'
      });
    }
  });

export type TeamPlan = z.infer<typeof teamPlanSchema>;

export function isDirectReplyPlan(plan: TeamPlan): boolean {
  return (
    (plan.mode === "reply" || plan.tasks.length === 0) &&
    typeof plan.directReply === "string" &&
    plan.directReply.trim().length > 0
  );
}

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
