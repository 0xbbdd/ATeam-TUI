# Harness Compatibility

ATeam-TUI supports ACP v1 and Preview ACP v2. Harnesses are configured in
`~/.ateam/config.yaml`.

## Built-in harnesses

| ID | Harness | Command | Protocol |
|---|---|---|---|
| `agy` | Antigravity | `agy acp` | ACP v1 |
| `claude` | Claude Agent | `claude-agent-acp` | ACP v1 |
| `codex` | Codex | `codex-acp` | ACP v1 |
| `gemini` | Gemini CLI | `gemini --acp` | ACP v1 |
| `opencode` | OpenCode | `opencode acp` | ACP v1 |
| `copilot` | GitHub Copilot CLI | `copilot --acp --stdio` | ACP v1 |

The default planner is `agy`. Other agent roles default to `codex`.

## Custom ACP v2 harness

```yaml
harnesses:
  - id: internal-v2
    name: Internal ACP v2 Agent
    command: internal-agent
    args: ["acp"]
    roles: [planner, worker, coder, researcher, reviewer]
    protocol: acp-v2
```

ACP v2 requires:

- v2 `initialize`
- `session/new`
- prompt acknowledgement with `messageId`
- `state_update: idle` completion
- plan and tool/message updates
- `session/cancel`
- optional permission bridging

## Installation

The Agents tab can install individual harnesses or all missing harnesses:

- `agy` — official installer: `curl -fsSL https://antigravity.google/cli/install.sh | bash`
- `claude` — `npm install -g @agentclientprotocol/claude-agent-acp`
- `codex` — `npm install -g @agentclientprotocol/codex-acp`
- `gemini` — `npm install -g @google/gemini-cli`
- `opencode` — `npm install -g opencode-ai`
- `copilot` — `npm install -g @github/copilot`

Antigravity updates use `agy update`; npm-based harnesses update by rerunning the global install
command.

Custom harnesses can provide an `install` block in `config.yaml`.

## Default models

Each role binding can select a model:

```yaml
planner:
  harness: agy
  model: gemini-4-neon-high

defaultWorker:
  harness: codex
  model: gpt-5.2-codex
```

The model is sent through ACP `session/set_config_option` before each prompt. If the harness does
not expose a config option named `model`, set `modelConfigId` explicitly or leave `model` empty to
use the harness default.

## Health checks

The TUI Agents tab probes configured commands and shows:

- installed / missing state
- protocol
- command line
- diagnostic error

Authentication remains owned by each harness.
