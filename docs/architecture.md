# ATeam CLI Architecture

## Objective

ATeam provides a planner-worker team behind one user-facing planner while using ACP as the only
harness integration boundary.

## Bidirectional ACP

### Upstream: ATeam as ACP Agent

`ateam acp` uses the SDK protocol router to serve ACP v1 and ACP v2 on the same stdio
connection.

The v1 agent implements:

- `initialize`
- `session/new`
- `session/prompt`
- `session/cancel`
- `session/update`
- permission bridging through `session/request_permission`

The v2 agent implements:

- `initialize` with `capabilities.session = {}`
- `session/new`, `session/list`, `session/resume`, `session/close`
- prompt acknowledgement with `messageId`
- `state_update` running/idle lifecycle
- `plan_update` and v2 subagent updates
- idempotency-key deduplication
- permission bridging

The root session is the planner. Worker sessions are announced as child sessions. In v1 this is
conditional on the client's `subagents` capability; in v2 child sessions are part of the
baseline protocol.

### Downstream: ATeam as ACP Client

Each role execution creates a harness process and an ACP session. The harness descriptor selects
the protocol:

- `acp-v1`: stable request/response prompt lifecycle.
- `acp-v2`: immediate prompt acknowledgement plus `state_update: idle` completion.

Both clients:

1. Spawn the adapter command with stdio pipes.
2. Negotiate the configured protocol version.
3. Create a session with an absolute working directory.
4. Submit the prompt and apply idempotency where supported by the version.
5. Route text and tool updates to the orchestrator.
6. Forward cancellation.
7. Bridge permission requests.
8. Close the child process group and reclaim file descriptors.

## TUI

`ateam chat` uses an Ink/React TUI when both stdin and stdout are TTYs. The TUI subscribes to
the same orchestrator event stream used by the CLI and ACP server, so it does not depend on
model-specific output formats.

The screen is divided into:

- header: cwd, planner harness, protocol, run status
- transcript: user, planner, worker and review events
- task graph: planner DAG status
- worker panel: role, status and recent output
- permission modal: Allow/Deny choices
- composer: multiline input and slash commands

The permission handler is a UI bridge: the TUI resolves the pending ACP permission promise only
after the user selects an option. Ctrl+C aborts the active `AbortController`, which propagates
through the scheduler and downstream harness sessions.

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
