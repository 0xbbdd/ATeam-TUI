# ATeam CLI

ATeam CLI is a planner-worker agent team that connects to coding-agent harnesses through the
[Agent Client Protocol (ACP)](https://agentclientprotocol.com/). The user talks only to the
planner. The planner decomposes work into a task graph, ATeam schedules worker sessions, and
reviewers verify results before the planner answers.

```text
User / ACP frontend
        │
        ▼
   ATeam planner ──────── event stream / final answer
        │
        ▼
  deterministic orchestrator
   ├── task DAG scheduler
   ├── permission broker
   ├── workspace isolation
   └── SQLite state store
        │
        ├── Claude ACP session
        ├── Codex ACP session
        ├── Gemini ACP session
        └── OpenCode ACP session
```

ATeam is a bidirectional ACP application:

- **ACP Agent upward**: `ateam acp` negotiates ACP v1 or ACP v2 and exposes a planner session to Zed or another ACP client.
- **ACP Client downward**: ATeam launches and manages ACP v1 or ACP v2 coding-agent harnesses over stdio.
- **Worker isolation**: workers cannot talk to the user directly; all results return to the
  planner through the orchestrator.

## Features

- Planner / worker / reviewer role orchestration
- Dual ACP v1/v2 upstream negotiation over stdio
- ACP v1 and ACP v2 downstream harness support
- Codex-inspired Ink TUI with streaming task and worker panels
- Built-in harness presets for Claude Agent, Codex, Gemini CLI, OpenCode and GitHub Copilot CLI
- Custom harness descriptors in `.ateam/team.yaml`
- Validated task DAGs with dependency-aware concurrency
- Structured planner and worker contracts with JSON-schema validation
- Cancellation propagation and task timeouts
- Conservative permission handling with optional upstream ACP approval
- Git worktree isolation for write tasks
- SQLite run, task, result and review persistence
- Interactive planner chat and one-shot CLI modes
- JSON-lines event output for automation
- Subagent progress exposure when the upstream ACP client advertises `subagents`

## Requirements

- Node.js **22.13+** (`node:sqlite` is used by the state store)
- pnpm 11+
- At least one ACP-capable coding harness installed and authenticated

The built-in presets are:

| ID | Harness | Default command |
|---|---|---|
| `claude` | Claude Agent | `claude-agent-acp` |
| `codex` | Codex | `codex-acp` |
| `gemini` | Gemini CLI | `gemini --acp` |
| `opencode` | OpenCode | `opencode acp` |
| `copilot` | GitHub Copilot CLI | `copilot --acp --stdio` |

Use `ateam agent doctor` to check which executables are available. Authentication is handled by
the harness itself or its ACP adapter.

## Install from source

```bash
pnpm install
pnpm build
npm link
```

After linking:

```bash
ateam --help
```

You can also run directly from source:

```bash
pnpm dev --help
```

## Quick start

```bash
# 1. Create project configuration and prompt templates
ateam init

# 2. Check harness availability
ateam agent doctor

# 3. Run one goal
ateam run "Add an ACP client health check command"

# 4. Or stay in a planner-only interactive session
ateam chat
```

`ateam run` defaults to the permission policy in `.ateam/team.yaml`. Override it explicitly:

```bash
ateam run --permissions safe "Inspect the repository"
ateam run --permissions allow "Implement and test the change"
```

Permission modes:

- `safe`: allow read/search operations only
- `ask`: prompt for every non-read operation
- `deny`: reject all approval requests
- `allow`: approve every offered option, including writes and commands

Use `allow` only in a trusted workspace.

## Connect an ACP frontend

Start ATeam as an ACP agent over stdio:

```bash
ateam --cwd /path/to/project acp
```

Example Zed agent-server configuration:

```json
{
  "agent_servers": {
    "ATeam": {
      "command": "ateam",
      "args": ["--cwd", "/path/to/project", "acp"]
    }
  }
}
```

The frontend sees the planner root session. If it advertises `subagents`, worker sessions are
also exposed as child sessions with `subagent_update` announcements. If it does not, worker
events stay on the planner session.

Stdout is reserved for ACP JSON-RPC messages. Harness stderr and diagnostics go to stderr.

## Configuration

Running `ateam init` creates:

```text
.ateam/
  team.yaml
  prompts/
    planner.md
    reviewer.md
    worker.md
  runs/
```

Example:

```yaml
version: 1

# Optional custom ACP harnesses. Built-in IDs can be overridden here.
harnesses:
  - id: my-agent
    name: My ACP Agent
    command: my-agent
    args: ["acp"]
    env:
      MY_AGENT_HOME: "${MY_AGENT_HOME}"
    roles: [planner, worker, coder, researcher, reviewer]
    protocol: acp-v1

planner:
  harness: claude

workers:
  coder:
    harness: codex
  researcher:
    harness: gemini

reviewer:
  harness: claude

defaultWorker:
  harness: codex

orchestration:
  maxConcurrency: 4
  maxRetries: 2
  maxNestedDepth: 1
  taskTimeoutSeconds: 1800
  runBudgetUSD: 20

workspace:
  mode: isolated
  autoMerge: false
  cleanup: false

permissions:
  defaultPolicy: confirm
  autoApproveReadOnly: true
  allowedPaths: []
  deniedPaths: []
```

Credentials should be supplied through environment variables or the harness's own credential
store. Do not commit secrets to `team.yaml`.

### Workspace behavior

- `readonly` and `shared` tasks run in the project working directory.
- `isolated` Git tasks run in a detached Git worktree under `.ateam/workspaces`.
- `cleanup: false` retains worktrees so changes can be reviewed or merged manually.
- `cleanup: true` removes ATeam-managed workspaces after the task.
- Non-Git isolated tasks fall back to an empty temporary directory; ATeam intentionally does not
  copy the complete project tree because that can include caches, credentials and large vendor
  directories.
- Automatic merge/conflict resolution is not part of the current release.

## Commands

| Command | Description |
|---|---|
| `ateam init` | Create `.ateam/team.yaml`, prompt templates and state directories |
| `ateam run <goal>` | Run one planner-worker-reviewer turn |
| `ateam chat` | Interactive planner-only conversation |
| `ateam acp` | Serve ATeam as a dual ACP v1/v2 Agent over stdio |
| `ateam agent list` | List built-in and configured harnesses |
| `ateam agent doctor [id]` | Check configured harness executable availability |
| `ateam team show` | Print the resolved configuration |
| `ateam runs list` | List persisted runs |
| `ateam task list <run-id>` | List tasks for a run |

Global options:

```bash
ateam --cwd /path/to/project --config custom/team.yaml <command>
```

`run` options:

```bash
ateam run --json --permissions safe "goal"
```

`--json` emits orchestration events as JSON lines followed by the final result object.

## TUI

When `ateam chat` runs in a real TTY, it launches the Ink-based TUI instead of the fallback
readline prompt. The TUI is inspired by Codex CLI's approach:

- header with cwd, planner harness, selected ACP protocol and run state
- streaming conversation transcript with PgUp/PgDn scrolling
- planner task checklist and worker status panel
- live worker output and permission modal
- multiline composer with slash-command discovery
- `Enter` send, `Ctrl+J` newline, `Ctrl+C` cancel/quit
- `/new`, `/status`, `/workers`, `/help`, `/quit`

Permission requests are rendered as modal choices. In `safe`, `allow` or `deny` mode the modal
is bypassed according to the configured policy. Non-TTY environments automatically use the
readline fallback, which keeps CI and piped automation stable.

## ACP versions

ATeam serves both protocol versions from the same `ateam acp` process through the official
protocol router:

- clients requesting ACP v2 negotiate v2 and receive v2 prompt/state semantics;
- clients requesting ACP v1 continue to use the stable v1 lifecycle;
- custom downstream harnesses select their protocol with `protocol: acp-v1` or
  `protocol: acp-v2`.

ACP v2 prompts are acknowledged immediately with a `messageId`; foreground completion is
reported through `state_update: idle`. ATeam handles this difference internally so the
orchestrator keeps the same planner/worker contract for both protocol versions.

## Team protocol

The planner must return a JSON plan:

```json
{
  "version": 1,
  "intent": "short intent",
  "tasks": [
    {
      "id": "t1",
      "role": "researcher",
      "title": "Inspect the codebase",
      "instruction": "Find the relevant implementation",
      "dependsOn": [],
      "workspace": "readonly",
      "acceptance": ["Relevant files and constraints are identified"],
      "priority": "high"
    }
  ],
  "finalization": {
    "instruction": "Combine the results",
    "reviewerRequired": false
  }
}
```

Workers return:

```json
{
  "taskId": "t1",
  "status": "done",
  "summary": "Result summary",
  "changedFiles": [],
  "artifacts": [],
  "tests": [{ "command": "pnpm test", "status": "passed" }],
  "blockers": []
}
```

Malformed worker JSON is not treated as success. The task fails validation and can be retried
only within the configured retry budget; malformed planner output fails the run.

## Architecture

Detailed design notes are in [docs/architecture.md](docs/architecture.md).

Core state machines:

```text
Run:   planning -> executing -> reviewing -> integrating -> completed
                              └─────────> failed
                              └─────────> cancelled

Task:  queued -> running -> reviewing -> completed
                     ├──────> blocked
                     ├──────> failed
                     └──────> cancelled
```

## Development

```bash
pnpm typecheck
pnpm test
pnpm build
pnpm check
```

The integration suite includes a fake ACP harness and an in-process ACP server test. It does not
require a real model account.

## Security model

- ACP session working directories must be inside the `--cwd` root when using `ateam acp`.
- Worker processes are launched in their own process group on POSIX and the group is terminated
  during shutdown to avoid orphaned tools.
- Path allow/deny rules are checked against canonicalized paths, including symlink targets.
- If an allow-list is configured, permission requests without file locations fail closed.
- Upstream request cancellation and connection closure abort the active orchestration run.

## Current limitations

- ACP v2 is a Preview protocol; ATeam pins the SDK version because v2 wire/API details may still change.
- One active prompt turn per upstream ACP connection.
- Worker-to-worker direct communication is intentionally unsupported.
- Nested delegation is represented in configuration but capped at one level in the current
  orchestrator.
- `runBudgetUSD` is reserved for the usage-pricing layer and is not yet enforced.
- Automatic worktree merge is not implemented.
- Real harness compatibility depends on the installed adapter version and its ACP capabilities.

## License

MIT
