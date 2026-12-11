# ATeam-TUI Architecture

## Objective

ATeam-TUI is a single terminal workbench for managing a planner-worker agent team. The CLI
surface is intentionally minimal: `ateam` launches the TUI, while configuration, health checks,
run history and chat all live inside the interface.

## Entry flow

```text
ateam
  │
  ├── resolve ~/.ateam/config.yaml
  ├── create default config on first launch
  ├── non-TTY: print launcher summary
  └── TTY: render Ink workbench
```

Default configuration:

- planner: `agy`
- worker/reviewer/default worker: `codex`
- config path: `~/.ateam/config.yaml`
- state: `~/.ateam/state.sqlite`
- runs: `~/.ateam/runs`
- workspaces: `~/.ateam/workspaces`

`ATEAM_HOME`, `--config` and `--cwd` can override the defaults.

## TUI workbench

The Ink application has five tabs:

| Tab | Responsibility |
|---|---|
| Dashboard | config summary, agent health, recent runs |
| Chat | planner conversation, task DAG, workers, permissions |
| Config | edit planner/worker harness, permission policy, concurrency |
| Agents | inspect configured harness commands and health |
| Runs | inspect persisted run history |

Navigation:

- `[` previous tab
- `]` next tab
- `Esc` or `q` to quit when not composing a Chat prompt
- Chat slash commands such as `/config`, `/agents`, `/runs`

Mouse tracking is enabled while the TUI is active. Tab labels and action buttons register their
layout rectangles and respond to SGR mouse click events. Mouse mode is disabled when the
alternate screen exits.

The TUI enters the terminal alternate screen, clears the previous screen, and renders at the full
terminal height. Leaving restores the previous terminal contents.

The TUI does not read YAML directly. A `TuiManagementController` boundary supplies snapshots,
persists edits, probes harness health, and executes agent installation commands. This keeps Ink
screens testable and keeps filesystem/process access in the CLI host.

The Agents tab supports:

- install of the selected agent using its official installer
- update of the selected agent (`agy update` for Antigravity)
- one-click installation of all missing agents with known install commands
- command and health diagnostics after installation

## Chat and orchestration

The Chat tab subscribes to the same orchestrator event stream used by CLI and ACP transports:

```text
Planner.createPlan
       │
       ▼
validateTaskGraph
       │
       ▼
TaskScheduler
       │
       ├── Worker.executeTask
       ├── Worker.executeTask
       └── Reviewer.reviewTask
       │
       ▼
Planner.finalize
```

Chat runs use the latest saved global config. A new run reads the config, creates a runtime, runs
the orchestrator, and closes the runtime when the run finishes. Config edits therefore apply to
the next run without restarting the TUI.

Planner and worker model defaults are stored on their role bindings. Before sending a prompt, the
ACP client applies the configured model with `session/set_config_option` (`configId: model` by
default). This works for both ACP v1 and v2; a custom `modelConfigId` can be set per binding.

## ACP transport

The ACP layer remains internal and supports both protocol versions:

- ACP v1 prompt lifecycle for v1 harnesses.
- ACP v2 immediate prompt acknowledgement plus `state_update: idle` completion.
- v2 idempotency keys and permission bridging.
- POSIX process-group cleanup and cancellation propagation.

The upstream dual-version agent router remains available as a library API for hosts that want to
embed ATeam behind an ACP client, but it is no longer exposed as a CLI subcommand.

## Persistence and isolation

SQLite stores runs, tasks, results and reviews. Global state is stored under `~/.ateam` rather
than inside each project.

Write tasks may use Git worktrees under `~/.ateam/workspaces`. With `cleanup: false`, worktrees
are retained and the TUI/chathistory can surface their paths for manual review.

## Failure handling

- Planner or harness startup failures appear in the Chat transcript.
- Dashboard and Agents show harness health before a run.
- Permission requests become a modal in Chat.
- Ctrl+C aborts the active run and waits for downstream cleanup.
- Invalid config edits remain visible in the Config tab with an error message.
