import { z } from "zod";
import {
  namedMcpServerConfigSchema,
  roleIdSchema,
  roleTemplateInputSchema
} from "../orchestrator/roles.js";

export const harnessSchema = z.string().trim().min(1, "harness must not be empty");

/**
 * A harness binding intentionally contains only the fields the orchestrator
 * needs. It can be mapped directly onto the planner/worker/reviewer bindings
 * used by the orchestration layer.
 */
export const agentBindingSchema = z
  .object({
    harness: harnessSchema,
    model: z.string().trim().min(1, "model must not be empty").optional(),
    modelConfigId: z.string().trim().min(1).optional(),
    prompt: z.string().trim().min(1, "prompt must not be empty").optional()
  })
  .strict();

export const plannerConfigSchema = agentBindingSchema;
export const reviewerConfigSchema = agentBindingSchema;
export const defaultWorkerConfigSchema = agentBindingSchema;

export const workerRoleSchema = roleIdSchema.refine((id) => id !== "planner", {
  message: 'worker role cannot be "planner"'
});

export const workersConfigSchema = z
  .record(workerRoleSchema, agentBindingSchema)
  .refine((workers) => Object.keys(workers).length > 0, {
    message: "at least one worker role must be configured"
  });

export const reviewPolicySchema = z.enum(["always", "on_demand", "never"]);

export const orchestrationConfigSchema = z
  .object({
    maxConcurrency: z.number().int().min(1).max(256).default(4),
    maxRetries: z.number().int().min(0).max(20).default(2),
    maxNestedDepth: z.number().int().min(0).max(10).default(1),
    taskTimeoutSeconds: z.number().int().min(1).max(86_400).default(1_800),
    runBudgetUSD: z.number().finite().positive().optional(),
    reviewPolicy: reviewPolicySchema.optional(),
    fastPath: z.boolean().optional(),
    harnessPool: z.boolean().optional()
  })
  .strict();

export const workspaceModeSchema = z.enum(["readonly", "shared", "isolated"]);

export const workspaceConfigSchema = z
  .object({
    mode: workspaceModeSchema.default("isolated"),
    root: z.string().trim().min(1).optional(),
    autoMerge: z.boolean().default(false),
    autoResolveConflicts: z.boolean().optional(),
    cleanup: z.boolean().default(false)
  })
  .strict();

export const permissionPolicySchema = z.enum(["safe", "confirm", "deny", "allow"]);

export const themeModeSchema = z.enum(["system", "dark", "light"]);

export const uiConfigSchema = z
  .object({
    theme: themeModeSchema.default("system")
  })
  .strict();

export const permissionsConfigSchema = z
  .object({
    defaultPolicy: permissionPolicySchema.default("confirm"),
    autoApproveReadOnly: z.boolean().default(true),
    allowedPaths: z.array(z.string().trim().min(1)).default([]),
    deniedPaths: z.array(z.string().trim().min(1)).default([])
  })
  .strict();


export const harnessRoleSchema = roleIdSchema;

export const harnessDescriptorSchema = z
  .object({
    id: z.string().trim().min(1),
    name: z.string().trim().min(1),
    command: z.string().trim().min(1),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).default({}),
    roles: z.array(harnessRoleSchema).min(1),
    protocol: z.enum(["acp-v1", "acp-v2"]).default("acp-v1"),
    description: z.string().trim().min(1).optional(),
    requiresLogin: z.boolean().optional(),
    install: z
      .object({
        command: z.string().trim().min(1),
        args: z.array(z.string()).default([]),
        description: z.string().trim().min(1)
      })
      .strict()
      .optional(),
    update: z
      .object({
        command: z.string().trim().min(1),
        args: z.array(z.string()).default([]),
        description: z.string().trim().min(1)
      })
      .strict()
      .optional(),
    capabilities: z
      .object({
        sessionLoad: z.boolean().optional(),
        fsRead: z.boolean().optional(),
        fsWrite: z.boolean().optional(),
        terminal: z.boolean().optional(),
        subagents: z.boolean().optional()
      })
      .strict()
      .optional()
  })
  .strict();


const defaultPlanner = { harness: "agy" } as const;
const defaultWorkers = {
  coder: { harness: "codex" },
  researcher: { harness: "codex" }
} as const;
const defaultReviewer = { harness: "codex" } as const;
const defaultWorker = { harness: "codex" } as const;

export const teamConfigSchema = z
  .object({
    version: z.literal(1).default(1),
    harnesses: z.array(harnessDescriptorSchema).default([]),
    mcpServers: z.record(z.string().trim().min(1), namedMcpServerConfigSchema).default({}),
    roles: z.array(roleTemplateInputSchema).default([]),
    planner: plannerConfigSchema.default(defaultPlanner),
    workers: workersConfigSchema.default(defaultWorkers),
    reviewer: reviewerConfigSchema.default(defaultReviewer),
    defaultWorker: defaultWorkerConfigSchema.default(defaultWorker),
    orchestration: orchestrationConfigSchema.default({
      maxConcurrency: 4,
      maxRetries: 2,
      maxNestedDepth: 1,
      taskTimeoutSeconds: 1_800
    }),
    workspace: workspaceConfigSchema.default({
      mode: "isolated",
      autoMerge: false,
      cleanup: false
    }),
    permissions: permissionsConfigSchema.default({
      defaultPolicy: "confirm",
      autoApproveReadOnly: true,
      allowedPaths: [],
      deniedPaths: []
    }),
    ui: uiConfigSchema.default({
      theme: "system"
    })
  })
  .strict();

export type HarnessDescriptorConfig = z.infer<typeof harnessDescriptorSchema>;
export type AgentBinding = z.infer<typeof agentBindingSchema>;
export type PlannerConfig = z.infer<typeof plannerConfigSchema>;
export type WorkerRole = z.infer<typeof workerRoleSchema>;
export type WorkersConfig = z.infer<typeof workersConfigSchema>;
export type ReviewerConfig = z.infer<typeof reviewerConfigSchema>;
export type DefaultWorkerConfig = z.infer<typeof defaultWorkerConfigSchema>;
export type ReviewPolicy = z.infer<typeof reviewPolicySchema>;
export type OrchestrationConfig = z.infer<typeof orchestrationConfigSchema>;
export type WorkspaceMode = z.infer<typeof workspaceModeSchema>;
export type WorkspaceConfig = z.infer<typeof workspaceConfigSchema>;
export type PermissionPolicy = z.infer<typeof permissionPolicySchema>;
export type PermissionsConfig = z.infer<typeof permissionsConfigSchema>;
export type ThemeMode = z.infer<typeof themeModeSchema>;
export type UiConfig = z.infer<typeof uiConfigSchema>;
export type TeamConfig = z.infer<typeof teamConfigSchema>;
