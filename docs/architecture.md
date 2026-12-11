# ATeam CLI Architecture

## Objective

ATeam provides a planner-worker team behind one user-facing planner while using ACP as the only
harness integration boundary.

## Bidirectional ACP

### Upstream: ATeam as ACP Agent

`ateam acp --stdio` (or `ateam acp` through the CLI) implements the ACP Agent baseline:

- `initialize`
- `authenticate`
- `session/new`
- `session/prompt`
- `session/cancel` notification
- `session/update` notifications
- `session/request_permission` requests when bridging worker approval

The root session is the planner. Worker sessions are announced with `subagent_update` only when
the upstream client advertises `clientCapabilities.subagents`.

### Downstream: ATeam as ACP Client

Each role execution creates a harness process and an ACP session:

1. Spawn the adapter command with stdio pipes.
2. Send `initialize` with ACP v1.
3. Send `session/new` with an absolute working directory.
4. Send `session/prompt`.
5. Route `session/update` text and tool updates to the orchestrator.
6. Forward `session/cancel` on timeout or user cancellation.
7. Bridge `session/request_permission` through the permission policy.
8. Close the child process and reclaim file descriptors.

## Orchestrator

The orchestrator is deterministic and model-independent:

```text
Planner.createPlan
       │
       ▼
validateTaskGraph
       │
       ▼
TaskScheduler (dependency aware, bounded concurrency)
       │
       ├── Worker.executeTask
       ├── Worker.executeTask
       └── Worker.executeTask
       │
       ▼
Reviewer.reviewTask (optional)
       │
       ▼
Planner.finalize
```

Planner output is validated with Zod before execution. The scheduler rejects duplicate task IDs,
unknown dependencies and cycles.

## Roles

| Role | User-facing | Can spawn workers | Responsibility |
|---|---:|---:|---|
| planner | yes | through orchestrator | decomposition, revision, final answer |
| worker | no | no | bounded task execution |
| coder | no | no | code changes |
| researcher | no | no | investigation |
| tester | no | no | verification |
| writer | no | no | documentation |
| reviewer | no | no | acceptance review |
| integrator | no | no | result aggregation hook |

## Persistence

SQLite stores:

- runs
- tasks
- results
- reviews

The state store uses Node's built-in `node:sqlite`. A run can be inspected later with
`ateam runs list` and `ateam task list <run-id>`.

## Isolation and safety

- Downstream stdout is protocol-only; logs use stderr.
- Each writer task can get a separate Git worktree.
- Retained worktrees are reported through `workspace:<path>` artifacts.
- Permission requests are denied by default when no interactive policy is active.
- Path allow/deny rules are evaluated against tool-call locations.
- Upstream permission requests are serialized with prompt turns to avoid ambiguous routing.

## Failure handling

- Task retries are bounded by `orchestration.maxRetries`.
- A failed dependency marks downstream tasks `blocked`.
- A failed plan may be revised once if the planner implementation supports revision.
- Task timeouts abort the downstream prompt and cancel the ACP session.
- Root-session cancellation aborts the entire scheduler.

## Event model

Events are persisted by the orchestrator and can be streamed to:

- a terminal event sink
- JSON-lines output
- an upstream ACP client via `session/update`

The event names are intentionally stable and typed in `src/protocol/events.ts`.
