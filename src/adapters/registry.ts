import type { HarnessDescriptor } from "./types.js";

const allRoles = [
  "planner",
  "worker",
  "coder",
  "researcher",
  "tester",
  "writer",
  "reviewer",
  "integrator"
] as const;

export const builtinHarnesses: readonly HarnessDescriptor[] = [
  {
    id: "agy",
    name: "Antigravity",
    command: "agy",
    args: ["acp"],
    roles: [...allRoles],
    protocol: "acp-v1",
    description: "Google Antigravity CLI in native ACP mode.",
    requiresLogin: true,
    install: {
      command: "agy",
      args: ["update"],
      description: "Update the Antigravity CLI"
    },
    capabilities: {
      sessionLoad: true,
      fsRead: true,
      fsWrite: true,
      terminal: true,
      subagents: false
    }
  },
  {
    id: "claude",
    name: "Claude Agent",
    command: "claude-agent-acp",
    args: [],
    roles: [...allRoles],
    protocol: "acp-v1",
    description: "Anthropic Claude via the official claude-agent-acp adapter.",
    requiresLogin: true,
    install: {
      command: "npm",
      args: ["install", "-g", "@agentclientprotocol/claude-agent-acp"],
      description: "Install the Claude ACP adapter"
    },
    capabilities: {
      sessionLoad: true,
      fsRead: true,
      fsWrite: true,
      terminal: true,
      subagents: false
    }
  },
  {
    id: "codex",
    name: "Codex",
    command: "codex-acp",
    args: [],
    roles: [...allRoles],
    protocol: "acp-v1",
    description: "OpenAI Codex via the codex-acp adapter.",
    requiresLogin: true,
    install: {
      command: "npm",
      args: ["install", "-g", "@agentclientprotocol/codex-acp"],
      description: "Install the Codex ACP adapter"
    },
    capabilities: {
      sessionLoad: true,
      fsRead: true,
      fsWrite: true,
      terminal: true,
      subagents: false
    }
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    command: "gemini",
    args: ["--acp"],
    roles: [...allRoles],
    protocol: "acp-v1",
    description: "Google Gemini CLI in native ACP mode.",
    requiresLogin: true,
    install: {
      command: "npm",
      args: ["install", "-g", "@google/gemini-cli"],
      description: "Install Gemini CLI"
    },
    capabilities: {
      sessionLoad: true,
      fsRead: true,
      fsWrite: true,
      terminal: true,
      subagents: false
    }
  },
  {
    id: "opencode",
    name: "OpenCode",
    command: "opencode",
    args: ["acp"],
    roles: [...allRoles],
    protocol: "acp-v1",
    description: "OpenCode's native ACP server.",
    requiresLogin: true,
    install: {
      command: "npm",
      args: ["install", "-g", "opencode-ai"],
      description: "Install OpenCode"
    },
    capabilities: {
      sessionLoad: true,
      fsRead: true,
      fsWrite: true,
      terminal: true,
      subagents: false
    }
  },
  {
    id: "copilot",
    name: "GitHub Copilot CLI",
    command: "copilot",
    args: ["--acp", "--stdio"],
    roles: [...allRoles],
    protocol: "acp-v1",
    description: "GitHub Copilot CLI ACP server.",
    requiresLogin: true,
    install: {
      command: "npm",
      args: ["install", "-g", "@github/copilot"],
      description: "Install GitHub Copilot CLI"
    },
    capabilities: {
      sessionLoad: true,
      fsRead: true,
      fsWrite: true,
      terminal: true,
      subagents: false
    }
  }
];

export function getBuiltinHarness(id: string): HarnessDescriptor {
  const harness = builtinHarnesses.find((candidate) => candidate.id === id);
  if (!harness) {
    throw new Error(
      `Unknown harness "${id}". Available harnesses: ${builtinHarnesses
        .map((candidate) => candidate.id)
        .join(", ")}`
    );
  }
  return harness;
}

export function mergeHarnesses(
  custom: readonly HarnessDescriptor[] = []
): HarnessDescriptor[] {
  const byId = new Map(builtinHarnesses.map((harness) => [harness.id, harness]));
  for (const harness of custom) {
    byId.set(harness.id, harness);
  }
  return [...byId.values()];
}
