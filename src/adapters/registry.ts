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

const npmInstall = (
  pkg: string,
  action: string
): { command: string; args: string[]; description: string } => ({
  command: "npm",
  args: ["install", "-g", pkg],
  description: `${action} ${pkg}`
});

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
      command: "bash",
      args: [
        "-lc",
        "curl -fsSL https://antigravity.google/cli/install.sh | bash"
      ],
      description: "Install Antigravity CLI with the official installer"
    },
    update: {
      command: "agy",
      args: ["update"],
      description: "Update Antigravity CLI"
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
    install: npmInstall("@agentclientprotocol/claude-agent-acp", "Install"),
    update: npmInstall("@agentclientprotocol/claude-agent-acp", "Update"),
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
    install: npmInstall("@agentclientprotocol/codex-acp", "Install"),
    update: npmInstall("@agentclientprotocol/codex-acp", "Update"),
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
    install: npmInstall("@google/gemini-cli", "Install"),
    update: npmInstall("@google/gemini-cli", "Update"),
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
    install: npmInstall("opencode-ai", "Install"),
    update: npmInstall("opencode-ai", "Update"),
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
    install: npmInstall("@github/copilot", "Install"),
    update: npmInstall("@github/copilot", "Update"),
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
