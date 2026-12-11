# Implementation Status

## Completed in 0.2.0

| Area | Status | Notes |
|---|---:|---|
| TypeScript CLI | Done | `init`, `run`, `chat`, `acp`, `agent`, `team`, `runs`, `task` |
| ACP v1/v2 downstream clients | Done | stdio lifecycle, v2 idempotency and idle completion, cancellation, permission bridge |
| ACP v1/v2 upstream router | Done | version negotiation, v1 and v2 sessions, plan/subagent updates |
| Planner-worker-reviewer orchestration | Done | validated DAG, concurrency, retries, review, finalization, re-plan hook |
| Built-in harness registry | Done | Claude, Codex, Gemini, OpenCode, Copilot |
| Custom harness descriptors | Done | `.ateam/team.yaml` `harnesses` section |
| SQLite persistence | Done | runs, tasks, results, reviews using `node:sqlite` |
| Workspace isolation | Done | Git worktree, retained/cleanup modes, path checks |
| Permission policy | Done | safe/ask/deny/allow, canonical path allow/deny, symlink checks |
| Task timeout and cancellation | Done | request/disconnect propagation, scheduler grace, process-tree cleanup |
| Unit and integration tests | Done | fake ACP harness and real stdio CLI ACP test |
| Ink TUI | Done | Codex-inspired transcript, task graph, worker panel, permission modal, slash commands |
| CI | Done | Node 24, pnpm install, typecheck, tests, build |

## Next milestones

1. Enforce token/cost budgets using ACP usage updates.
2. Add automatic worktree merge and conflict handling.
3. Add real-harness compatibility matrix in CI where credentials are available.
4. Add session load/resume support for long-lived planner conversations.
5. Add nested delegation with depth and cycle guards.
6. Harden ACP v2 resume/history replay when the Preview schema stabilizes.
