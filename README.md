# ATeam-TUI

ATeam-TUI is a terminal workbench for a planner-worker agent team. Running `ateam` clears the
terminal, enters the alternate screen buffer, and opens a full-screen Codex-inspired Ink TUI
where you can chat with the planner, edit global configuration, install agents, inspect harness
health, and monitor persisted runs.

```text
ateam
  ├── Dashboard   health, active config, recent runs
  ├── Chat        planner conversation, task DAG, workers, permissions
  ├── Config      edit planner/worker harness and orchestration defaults
  ├── Agents      inspect ACP harness installation and protocol
  └── Runs        inspect persisted runs and task history
```

ATeam is still a bidirectional ACP application internally:

- the planner and workers are executed through ACP v1 or ACP v2 downstream clients;
- the orchestrator owns the DAG, retries, reviews, permissions, timeouts and worktrees;
- the user only talks to the planner.

## Features

- Codex-inspired unified Ink TUI
- Global home-level configuration at `~/.ateam/config.yaml`
- First launch automatically creates the config directory and file
- Planner defaults to `agy`
- Worker, reviewer and default worker agents default to `codex`
- Planner / worker / reviewer task orchestration
- ACP v1 and ACP v2 downstream harness support
- Dual ACP v1/v2 agent API remains available to library users
- Live task graph, worker panel and permission modal
- Git worktree isolation and SQLite run persistence
- Config editing, agent health checks and run monitoring from the TUI

## Requirements

- Node.js **22.13+**
- pnpm 11+
- At least one compatible ACP harness installed and authenticated

Built-in harnesses:

| ID | Harness | Command | Protocol |
|---|---|---|---|
| `agy` | Antigravity | `agy acp` | ACP v1 |
| `claude` | Claude Agent | `claude-agent-acp` | ACP v1 |
| `codex` | Codex | `codex-acp` | ACP v1 |
| `gemini` | Gemini CLI | `gemini --acp` | ACP v1 |
| `opencode` | OpenCode | `opencode acp` | ACP v1 |
| `copilot` | GitHub Copilot CLI | `copilot --acp --stdio` | ACP v1 |

Custom harnesses can use either `protocol: acp-v1` or `protocol: acp-v2`.

## Install

```bash
pnpm install
pnpm build
npm link
```

Launch:

```bash
ateam
```

The first launch creates:

```text
~/.ateam/
  config.yaml
  state.sqlite
  runs/
  workspaces/
```

Use a different home/config location:

```bash
ATEAM_HOME=/path/to/home ateam
ateam --config /path/to/config.yaml
```

Use a project directory different from the current shell:

```bash
ateam --cwd /path/to/project
```

## TUI navigation

| Key | Action |
|---|---|
| `[` | Previous tab |
| `]` | Next tab |
| `Enter` | Edit the selected model field on Config |
| `Ctrl+R` | Refresh management data |
| `Ctrl+C` | Cancel active run or quit |
| `Esc` / `q` | Quit outside the Chat composer |
| `PgUp` / `PgDn` | Scroll transcript |

The tab bar, Save button, Agent install/update buttons and Quit button support mouse clicks.
Mouse tracking is enabled only while the TUI is active and disabled on exit.

While typing a Chat prompt, `[` and `]` are inserted as text. They switch tabs when the
composer is empty or another tab is active.

Chat composer:

| Key | Action |
|---|---|
| `Enter` | Send prompt |
| `Ctrl+J` | Insert newline |
| `Esc` | Clear composer |
| `/help` | Chat help |
| `/dashboard` | Open Dashboard |
| `/config` | Open Config |
| `/agents` | Open Agents |
| `/runs` | Open Runs |
| `/status` | Show current run status |
| `/workers` | Show worker state |
| `/new` | Reset conversation |
| `/quit` | Exit ATeam-TUI |

Config screen:

- Up/Down selects a field.
- Left/Right changes harness, permission and concurrency values.
- Enter on Planner model or Worker model opens a free-form model editor.
- Empty model means use the harness default.
- `Ctrl+S` saves to `~/.ateam/config.yaml`.
- Changes apply to the next planner run.

Model selection is passed to the harness through ACP `session/set_config_option` using
`configId: model` by default. Role bindings may override the config ID with `modelConfigId`.

Agents screen:

- `↑/↓` selects an agent.
- `i` installs the selected agent.
- `u` updates the selected agent.
- `I` installs all missing agents with known install commands.
- `Ctrl+R` refreshes installation health.

Global npm installation may require a writable global prefix. Installation output and failures are shown on the Agents tab.

`u` updates the selected agent. Antigravity uses `agy update`; npm-based agents are updated by
reinstalling their global package.

The same operations are exposed programmatically through `TuiManagementController`:

```ts
interface TuiManagementController {
  refresh(): Promise<TuiManagementSnapshot>;
  save(update: TuiManagementUpdate): Promise<TuiManagementSnapshot>;
  installAgent(id: string): Promise<TuiManagementSnapshot>;
  updateAgent(id: string): Promise<TuiManagementSnapshot>;
  installAll(): Promise<TuiManagementSnapshot>;
}
```

Permission modal:

- Up/Down selects an option.
- Enter confirms.
- Esc cancels the request.

## Global configuration

Default `~/.ateam/config.yaml`:

```yaml
version: 1

harnesses: []

planner:
  harness: agy
  # model: gemini-4-neon-high

workers:
  coder:
    harness: codex
    # model: gpt-5.2-codex
  researcher:
    harness: codex

reviewer:
  harness: codex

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

Add a custom harness:

```yaml
harnesses:
  - id: internal-v2
    name: Internal ACP v2 Agent
    command: internal-agent
    args: ["acp"]
    roles: [planner, worker, coder, researcher, reviewer]
    protocol: acp-v2
```

Then select it from the TUI Config screen or bind it directly:

```yaml
planner:
  harness: internal-v2
```

## CLI surface

ATeam-TUI intentionally no longer exposes `init`, `run`, `chat`, `acp`, `agent`, `team`, `runs`
or `task` subcommands. The TUI is the primary surface.

Available flags:

```text
-V, --version   show version
--cwd <path>    project working directory
--config <path> global config file
-h, --help      show help
```

Non-interactive terminals print a short launcher summary instead of starting Ink.

## Architecture

Detailed notes are in [docs/architecture.md](docs/architecture.md).

```text
Ink TUI
  ├── Dashboard / Config / Agents / Runs
  └── Chat screen
        │
        ▼
  ATeam TUI store / event bus
        │
        ▼
  deterministic orchestrator
        ├── task DAG scheduler
        ├── permission broker
        ├── SQLite state
        └── workspace manager
              │
              ├── ACP v1/v2 Planner
              └── ACP v1/v2 Workers
```

The upstream dual ACP v1/v2 agent router remains in the codebase for embedding ATeam in ACP
clients, but it is no longer exposed as a CLI subcommand.

## Development

```bash
pnpm typecheck
pnpm test
pnpm build
pnpm check
```

## Current limitations

- ACP v2 is a Preview protocol and the SDK version is pinned.
- One active prompt turn per session.
- Worker-to-worker direct communication is unsupported.
- `runBudgetUSD` is reserved but not yet enforced.
- Automatic worktree merge is not implemented.
- Real harness compatibility depends on the installed adapter and authentication state.
