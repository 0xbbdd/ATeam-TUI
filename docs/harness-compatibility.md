# Harness Compatibility

ATeam supports both stable ACP v1 and Preview ACP v2. The protocol is selected per harness in
`.ateam/team.yaml`.

## v1 harness requirements

- complete `initialize`
- create a session with `session/new`
- accept text prompts with `session/prompt`
- stream `session/update`
- handle `session/cancel`
- expose permission requests when tools require approval

## v2 harness requirements

- complete v2 `initialize` with `protocolVersion: 2`
- create a session with `session/new`
- acknowledge `session/prompt` with a `messageId`
- report foreground completion with `state_update: idle`
- stream message, plan and tool-call updates
- handle `session/cancel`
- bridge v2 permission requests when needed

ATeam's v2 client treats the prompt response as an acknowledgement and waits for the root
session's idle snapshot before considering the worker turn complete.

## Built-in presets

| Harness | Command | ACP mode | Typical auth owner |
|---|---|---|---|
| Claude Agent | `claude-agent-acp` | v1 | Claude Agent SDK / environment |
| Codex | `codex-acp` | v1 | Codex CLI |
| Gemini CLI | `gemini --acp` | v1 | Gemini CLI |
| OpenCode | `opencode acp` | v1 | OpenCode |
| GitHub Copilot CLI | `copilot --acp --stdio` | v1 | GitHub Copilot CLI |

ACP v2 is available immediately for custom or updated adapters:

```yaml
harnesses:
  - id: internal-v2
    name: Internal ACP v2 Agent
    command: internal-agent
    args: ["acp"]
    roles: [planner, worker, coder, reviewer]
    protocol: acp-v2
```

Use `ateam agent doctor` to distinguish "not installed" from "installed but not
authenticated". Authentication diagnostics are owned by the harness.

## Capability differences

ATeam does not require every optional ACP feature:

- session load/resume is optional downstream
- terminal proxying is not advertised in 0.2.0
- v1 subagent exposure depends on the upstream client capability
- v2 subagent sessions are part of the v2 baseline
- plan updates are supported in both versions
- tool and message update shapes are normalized internally
