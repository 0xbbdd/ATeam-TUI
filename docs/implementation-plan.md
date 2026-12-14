# Implementation Status

## Workbench expansion

| Area | Status | Notes |
|---|---:|---|
| Codex-style dock layout | Done | flat panes; left Sessions, right Files, bottom Terminal |
| Minimum viewport | Done | 80x24 guard with resize prompt |
| Default dock state | Done | Sessions, Files and Terminal closed |
| Dock open/close controls | Done | header toggle buttons, in-panel close controls, Ctrl+B/E/T |
| Session browser | Done | current live run plus persisted run history |
| File viewer/editor | Done | root-confined tree, line-number preview, edit and save |
| Interactive terminal | Done | shell rooted at `--cwd`, bounded output buffer |
| Plugin P0 API | Done | typed contributions, reversible disposal, API version checks |
| Plugin P1 loading | Done | local manifest, trusted dynamic import, CLI lifecycle |
| Plugin consumers | Done | TUI panels/commands/hooks and runtime harness/tools |
| Plugin management | Done | `ateam plugin list/enable/disable/reload` |
| Built-in Web UI plugin | Done | token-protected HTTP/SSE mapping of TUI surfaces |
| Plugin profiles/sandbox | Planned | P2/P3 composition and capability isolation |

See [plugin-architecture.md](plugin-architecture.md) for the DeepSeek Harness comparison and staged
security boundary.

## Completed in 0.6.0

| Area | Status | Notes |
|---|---:|---|
| TUI-first launcher | Done | `ateam` launches the unified Ink workbench |
| Global config | Done | automatic `~/.ateam/config.yaml` bootstrap |
| Default bindings | Done | planner `agy`; all other agents `codex` |
| Dashboard | Done | config, harness health and recent runs |
| Chat workbench | Done | planner chat, task DAG, workers, permissions |
| Config editor | Done | edit and persist planner/worker/policy/concurrency |
| Agents screen | Done | install state, command and protocol |
| Runs screen | Done | persisted run monitoring |
| ACP v1/v2 downstream | Done | prompt, cancellation, permissions, idempotency |
| ACP v1/v2 upstream library | Done | dual-version router retained for embedding |
| Workspace/state | Done | global SQLite and worktree storage under `~/.ateam` |
| TUI tests | Done | navigation, editor, monitoring, chat and permission tests |

## Next milestones

1. Enforce token and cost budgets from ACP usage updates.
2. Add worktree merge/conflict workflow in the Runs screen.
3. Add session resume/history replay in Chat.
4. Add project switcher inside the TUI.
