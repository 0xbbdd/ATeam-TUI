# Implementation Status

## Completed in 0.3.0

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
