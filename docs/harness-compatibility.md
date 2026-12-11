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

## Health checks

The TUI Agents tab probes configured commands and shows:

- installed / missing state
- protocol
- command line
- diagnostic error

Authentication remains owned by each harness.
