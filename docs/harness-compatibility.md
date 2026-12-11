# Harness Compatibility

ATeam targets ACP v1. A harness is considered compatible when it can:

- complete `initialize`
- create a session with `session/new`
- accept text prompts with `session/prompt`
- stream `session/update`
- handle `session/cancel`
- expose permission requests when tools require approval

## Built-in presets

| Harness | Command | Typical auth owner | Notes |
|---|---|---|---|
| Claude Agent | `claude-agent-acp` | Claude Agent SDK / environment | adapter maintained in the ACP ecosystem |
| Codex | `codex-acp` | Codex CLI | adapter maintained in the ACP ecosystem |
| Gemini CLI | `gemini --acp` | Gemini CLI | native ACP mode |
| OpenCode | `opencode acp` | OpenCode | native ACP mode |
| GitHub Copilot CLI | `copilot --acp --stdio` | GitHub Copilot CLI | ACP public preview |

Use `ateam agent doctor` to distinguish "not installed" from "installed but not
authenticated". Authentication diagnostics are owned by the harness.

## Capability differences

ATeam does not require every optional ACP feature:

- `session/load` is optional
- terminal proxying is optional
- filesystem proxying is not advertised in 0.1.0
- subagent exposure is an upstream-client capability; worker progress still works without it
- plan update variants fall back to the baseline `plan` update

## Adding a private harness

```yaml
harnesses:
  - id: internal
    name: Internal Agent
    command: internal-agent
    args: ["acp"]
    env:
      INTERNAL_TOKEN: "${INTERNAL_TOKEN}"
    roles: [worker, coder, reviewer]
    protocol: acp-v1
```

Then bind it to a role:

```yaml
workers:
  coder:
    harness: internal
```
