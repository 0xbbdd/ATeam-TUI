<div align="center">

<img src="assets/logo.png" alt="ATeam-TUI Logo" width="128" height="128" />

# ATeam-TUI

**A minimalist, full-screen multi-agent terminal workbench over ACP v1/v2.**  
Chat with a Planner, orchestrate isolated Workers & Reviewers, browse files, run a shell, and manage sessions, memory, themes, and plugins — without leaving your terminal.

<p>
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22.13%2B-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 22.13+" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" /></a>
  <img src="https://img.shields.io/badge/Protocol-ACP%20v1%20%2F%20v2-06B6D4?style=flat-square" alt="ACP v1 / v2" />
  <img src="https://img.shields.io/badge/UI-Ink%208%20%2B%20React%2019-6366F1?style=flat-square&logo=react&logoColor=white" alt="Ink 8 + React 19" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-F59E0B?style=flat-square" alt="MIT License" /></a>
</p>

<br />

<img src="assets/demo.gif" alt="ATeam-TUI Live Demo" width="900" />

</div>

---

## ✨ Why ATeam-TUI?

Most coding agents lock you into a single CLI loop or dump raw orchestration JSON into your terminal. **ATeam-TUI** gives you a crisp, Codex-inspired terminal workbench where you talk to the **Planner** by default, while deterministic orchestration handles task graphs, git worktree isolation, reviews, and permissions behind the scenes — plus direct access to any **Worker** inside a Task Group whenever you want to jump in.

| Capability | What You Get |
|---|---|
| 💬 **Chat-First Workbench** | Opens directly into a clean conversation screen; click **`⚙ Settings`** (or `/settings`) for `Dashboard`, `Config`, `Agents`, `Runs`, `Plugins`, and `Memory`. |
| ⚡ **Smart Routing & Token Streaming** | Conversational questions get direct, token-by-token streamed answers from the Planner (`▍`); repository tasks automatically delegate to parallel Workers. |
| 🔀 **Mid-Turn Steer (`Enter`) & Queue (`Tab`)** | Never wait idly while a run is busy: press **`Enter`** to **steer** (interrupts & redirects right after the active tool call finishes), or press **`Tab`** to **queue** follow-ups to auto-run once the current turn completes. |
| 👥 **Task Groups & Direct Worker Chat** | Each session acts as a **Task Group** in **`Sessions`** (`Ctrl+B`): spawned Workers & `/btw` observers nest automatically under the active group — click any worker (or `/worker <id>`) to chat directly, and `/planner` to return. |
| 🔭 **`/btw` Concurrent Observer** | Ask `/btw [question]` at any time while agents are working to dispatch a read-only observer worker that reports live progress & state without interrupting the active run. |
| ⏳ **Live Actor & Elapsed Indicator** | Animated Braille spinner + real-time elapsed timer clearly showing whether **`Planner`**, **`Worker (<role>)`**, or **`Reviewer`** is currently active. |
| 🖱️ **Full Mouse & Drag-to-Copy** | Clickable headers, Task Group trees, file browser, and terminal controls; independent wheel scrolling per pane; **click-and-drag conversation text to auto-copy** (OSC 52 + native clipboard). |
| 🗂️ **Chat-Scoped Workbench Docks** | Toggle **`Sessions`** (left), **`Files`** browser/editor (right), and a detached **`Terminal`** drawer (bottom) right inside Chat. |
| 🧠 **LLM Context Compaction & Memory** | SQLite-backed multi-turn sessions with **LLM semantic summarization**, token-level budget tracking (`ctx`), historical tool/code compression, manual `/compact [focus]`, and scoped memories (`global`, `project`, `session`, `role`). |
| 🎨 **Theme Interface** | First-class **`system`**, **`dark`**, and **`light`** themes via `/theme` or the `Config` tab. |
| 🧩 **Versioned Plugins & Web UI** | Local plugin ecosystem with semver versioning, update checks, rollback, pinning, auto-update policies, and a bundled local Web UI (`@ateam/builtin-web-ui`). |

---

## 🚀 Quick Start

### Prerequisites

- **Node.js 22.13+**
- **pnpm 11+**
- At least one compatible ACP agent harness installed and authenticated (defaults: `agy` for Planner, `codex` for Workers/Reviewer)

### Install & Launch

```bash
git clone https://github.com/0xbbdd/ATeam-TUI.git
cd ATeam-TUI
pnpm install
pnpm build
npm link

# Launch the full-screen workbench in your current project
ateam
```

On first launch, ATeam automatically initializes `~/.ateam/`:

```text
~/.ateam/
├── config.yaml      # Global harness, orchestration, permission & theme config
├── state.sqlite     # Persisted runs, sessions, messages & agent memories
├── plugins/         # Trusted local plugins & versioned backups
├── runs/            # Run logs & artifacts
└── workspaces/      # Isolated git worktrees for parallel workers
```

### CLI Options

```bash
ateam                              # Open TUI in current directory
ateam --cwd /path/to/project       # Open TUI rooted at another workspace
ateam --config /path/config.yaml   # Use a custom config file
ATEAM_HOME=/custom/dir ateam       # Override ~/.ateam home directory
ateam --version                    # Print version
```

---

## 🧭 Architecture

```mermaid
flowchart TD
    User["User (Keyboard & Mouse)"] --> TUI["Ink TUI Workbench<br/>Chat · Docks (Sessions / Files / Terminal) · Settings"]
    TUI --> Store["TuiStore & Live Event Bus<br/>Streaming · Spinner/Timer · Permissions"]
    Store --> Orch["Deterministic Orchestrator"]
    Orch --> Sched["Task DAG Scheduler"]
    Orch --> Perm["Permission Broker"]
    Orch --> Mem["Session & Memory Manager (SQLite)"]
    Orch --> WS["Git Worktree Manager"]
    Orch --> Planner["ACP v1/v2 Planner<br/>(Direct Reply or Task Graph)"]
    Sched --> Workers["Isolated ACP v1/v2 Workers<br/>(coder · researcher · tester · writer)"]
    Workers --> Reviewer["ACP v1/v2 Reviewer"]
    TUI -.-> Plugins["Plugin Host & Built-in Web UI"]
```

- **Task-Group Centered UX**: The Planner stays your primary touchpoint (raw orchestration JSON stays in background state), while every spawned Worker and `/btw` observer automatically registers under the active Task Group so you can inspect or chat directly on demand.
- **Tool-Call-Aware Steering & Context Compaction**: Tool lifecycle updates (`tool.started` / `tool.finished`) let `Enter` steer cleanly at tool-call boundaries; LLM semantic compaction + historical tool/code trimming keeps long sessions within token budgets.
- **Process-Isolated Terminal**: The integrated Terminal drawer spawns in its own POSIX session so subshells never interfere with the parent TUI's controlling TTY.
- **Dual ACP Support**: Speaks ACP v1 and ACP v2 downstream to agent harnesses, while retaining an embeddable upstream ACP v1/v2 router for library consumers.

See [docs/architecture.md](docs/architecture.md) and [docs/plugin-architecture.md](docs/plugin-architecture.md) for deeper design notes.

---

## 🤖 Built-in Harnesses

| ID | Harness | Command | Protocol |
|---|---|---|---|
| `agy` | Antigravity *(default Planner)* | `agy acp` | ACP v1 |
| `codex` | Codex *(default Worker/Reviewer)* | `codex-acp` | ACP v1 |
| `claude` | Claude Agent | `claude-agent-acp` | ACP v1 |
| `gemini` | Gemini CLI | `gemini --acp` | ACP v1 |
| `opencode` | OpenCode | `opencode acp` | ACP v1 |
| `copilot` | GitHub Copilot CLI | `copilot --acp --stdio` | ACP v1 |

Inspect health, install missing harnesses, or update existing ones directly from **`⚙ Settings → Agents`**. Custom harnesses can use either `protocol: acp-v1` or `protocol: acp-v2`.

---

## ⌨️ Controls, Mouse & Slash Commands

> Minimum recommended terminal size: **80 × 24**. Below that, ATeam shows a resize prompt and resumes automatically once enlarged.

### Mouse Interactions

| Surface | Mouse Operations |
|---|---|
| **Chat Transcript** | Wheel scroll history · **Click + drag** to highlight & auto-copy to clipboard · Click `← Planner`, `[×]` (dismiss BTW card), `[Clear]` (empty queue) · Click empty area to refocus Chat |
| **Sessions Dock (Task Groups)** | Click Task Group root for Planner chat · Click nested Worker / `◎` BTW child row to chat directly · Click `+` (new), `↻` (refresh), `×` (close) · Wheel scroll tree |
| **Files Dock** | Click folder/file to navigate & preview · Click `..`, `←`, `.*` (hidden), `Edit`, `Save`, `Cancel`, `↻`, `×` · Click line in editor to move cursor · Wheel scroll |
| **Terminal Dock** | Click `⏎ Run` to execute draft · Click `Clear`, `↻` (restart), `×` (close) · Wheel scroll output history & click `↑N ↓` to jump to live bottom |
| **Top Bar & Settings** | Click `Sessions` / `Files` / `Terminal` toggles (Chat only) · Click `⚙ Settings` / `← Chat` · Click Settings tabs & action buttons |

### Keyboard Shortcuts

| Context | Shortcut | Action |
|---|---|---|
| **Chat Composer (Idle)** | `Enter` / `Ctrl+J` | Send prompt / Insert newline |
| **Chat Composer (Busy)** | `Enter` | **Steer** — interrupts & injects right after the current tool call finishes (immediately if no tool call is running) |
| **Chat Composer (Busy)** | `Tab` | **Queue** — queues the prompt and auto-sends once the current turn completes |
| **Chat Composer** | `Ctrl+A` / `Ctrl+E` | Move to line start / line end |
| **Chat Composer** | `Ctrl+U` / `Ctrl+K` | Kill to line start / line end |
| **Chat Composer** | `Ctrl+W` / `Alt+B` / `Alt+F` | Delete previous word / Jump word left & right |
| **Chat Composer** | `Ctrl+H` / `Ctrl+D` | Backspace / Forward delete |
| **Chat Composer** | `PgUp` / `PgDn` | Scroll conversation history |
| **Chat Docks** | `Ctrl+B` / `Ctrl+O` / `Ctrl+T` | Toggle & focus `Sessions` / `Files` / `Terminal` |
| **Settings View** | `[` / `]` / `Esc` | Previous tab / Next tab / Return to Chat |
| **Global** | `Ctrl+R` / `Ctrl+C` | Refresh management state / Cancel active run or quit |

### Slash Commands

| Command | Description |
|---|---|
| `/help` | Show available commands and shortcuts |
| `/new` | Start a fresh Task Group / conversation |
| `/compact [focus]` | Manually compact session context via LLM semantic summary (with optional focus hint) |
| `/steer <text>` (`/s <text>`) | Steer the active turn (interrupts right after current tool call completes) |
| `/queue [text \| clear]` | Queue a prompt for after the current turn, inspect the queue, or clear it |
| `/btw [question]` | Dispatch a concurrent read-only observer worker to inspect live session status without interrupting |
| `/worker [taskId]` | List Task Group workers or jump into direct chat with a specific worker |
| `/planner` | Return from direct Worker Chat back to the Planner conversation |
| `/settings`, `/dashboard`, `/config`, `/agents`, `/runs`, `/plugins`, `/memory` | Jump directly to Settings views |
| `/sessions`, `/files`, `/terminal` | Toggle Chat workbench docks |
| `/theme [system \| dark \| light]` | Inspect or switch color theme |
| `/remember [--global \| --session] [--pref \| --decision \| --lesson] <text>` | Save an agent memory |
| `/forget <id>` | Delete a saved memory |
| `/status`, `/workers` | Inspect current run & worker status |
| `/web` | Print local Web UI URL & token (via built-in plugin) |
| `/quit`, `/exit` | Exit ATeam-TUI |

---

## ⚙️ Configuration

Edit interactively under **`⚙ Settings → Config`** (`Ctrl+S` to save) or edit `~/.ateam/config.yaml` directly:

```yaml
version: 1

theme: system # system | dark | light

harnesses: []
# Example custom ACP v2 harness:
# harnesses:
#   - id: internal-v2
#     name: Internal ACP v2 Agent
#     command: internal-agent
#     args: ["acp"]
#     roles: [planner, worker, coder, researcher, reviewer]
#     protocol: acp-v2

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

---

## 🧩 Plugins & Built-in Web UI

Trusted local plugins live in `~/.ateam/plugins/<name>/` (`plugin.json` + `index.mjs` exporting `activate(ctx)`). See [`examples/plugins/hello`](examples/plugins/hello) for a complete template.

Manage plugins from **`⚙ Settings → Plugins`** or via CLI:

```bash
ateam plugin list
ateam plugin enable <id>
ateam plugin disable <id>
ateam plugin reload
ateam plugin check [id]           # Check for newer versions
ateam plugin update [id]          # Update plugin(s) with automatic backup
ateam plugin rollback <id> [ver]  # Roll back to a previous version
ateam plugin pin <id>             # Pin current version
ateam plugin unpin <id>           # Unpin version
ateam plugin auto-update [off|check|apply]
```

> **Security Note**: Local plugins run as trusted in-process code (not sandboxed). Only install plugins you trust.

### Built-in Web UI (`@ateam/builtin-web-ui`)

While ATeam-TUI is running, the bundled Web UI plugin serves a local HTTP + SSE dashboard bound to `127.0.0.1` with bearer token authentication. Type `/web` in Chat to view the active URL, or configure via environment variables:

```bash
ATEAM_WEB_HOST=127.0.0.1
ATEAM_WEB_PORT=0
ATEAM_WEB_TOKEN=change-me
```

---

## 📊 Agent Capabilities & Benchmark Readiness

ATeam-TUI is a multi-agent orchestration workbench built on ACP v1/v2. Rather than replacing your favorite coding agent, it orchestrates heterogeneous harnesses (`agy`, `codex`, `claude`, `opencode`, or custom ACP agents) into a deterministic `Planner → Worker(s) → Reviewer` team, with a full non-interactive benchmark CLI (`ateam run`, incremental JSONL trajectory export, and ready-to-use adapters in [`benchmarks/README.md`](benchmarks/README.md)).

### Mainstream Agent Capabilities Comparison

| Capability | **ATeam-TUI** | **Claude Code** | **Codex CLI** | **MiniMax Code** | **OpenCode** | **GitHub Copilot** | **Antigravity (AGY)** |
|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| **Planner → Worker(s) → Reviewer DAG** | ✅ Native | ◐ Subagents | ◐ Subagents | ◐ Multi-step | ◐ Subagents | ◐ Agent Mode | ✅ Native |
| **Multi-Harness ACP v1/v2 Mixing** | ✅ Native | ❌ Single | ❌ Single | ❌ Single | ◐ Multi-LLM | ◐ Multi-LLM | ◐ ACP / MCP |
| **Live Steer (`Enter`) / Queue (`Tab`) / `/btw`** | ✅ Native | ◐ Steer/Queue | ◐ Queue | ◐ Mid-turn | ◐ Queue | ◐ Chat | ✅ Native |
| **Task Group & Direct Worker Chat** | ✅ Native | ◐ Subagent | ❌ | ❌ | ◐ Sessions | ❌ | ✅ Native |
| **Integrated TUI Docks (Sessions / Files / Terminal)** | ✅ Native | ◐ TUI | ◐ TUI | ◐ TUI | ✅ TUI | ✅ IDE / CLI | ✅ IDE / CLI |
| **Hot-Pluggable Plugins + Built-in Web UI** | ✅ Native | ◐ Plugins/MCP | ◐ MCP | ◐ MCP | ✅ Plugins | ✅ Extensions | ✅ Plugins/MCP |
| **Cross-Session Memory & Semantic `/compact`** | ✅ Native | ✅ Native | ◐ Compact | ✅ Native | ◐ Compact | ◐ Memory | ✅ Native |
| **Headless Benchmark CLI + JSONL Trace** | ✅ `ateam run` | ✅ `-p` | ✅ `exec` | ✅ Headless | ✅ Headless | ✅ CLI | ✅ Headless |

> Legend: `✅` Native full support · `◐` Partial / single-harness / IDE-only · `❌` Not built-in.

### Benchmark Evaluation (Full-Suite Comparison)

> Full-suite evaluation of **ATeam-TUI** (`planner + worker + reviewer = codex / deepseek-v4.1-flash`) on **SWE-bench Verified (500 tasks)** and **Terminal-Bench Core (80 tasks)** will be published here upon completion alongside published public leaderboard baselines for Codex, Claude Code, MiniMax Code, OpenCode, GitHub Copilot, and Antigravity. See [`benchmarks/README.md`](benchmarks/README.md) for the exact runners and JSONL trajectory format.

---

## 🛠️ Development

```bash
pnpm typecheck   # TypeScript type check (tsc --noEmit)
pnpm test        # Run Vitest unit, TUI & integration suites
pnpm build       # Compile dist/
pnpm check       # Run typecheck + test + build
```

---

## ⚠️ Current Limitations

- ACP v2 is a Preview protocol and the SDK version is pinned.
- One active Planner prompt turn per session at a time (follow-up prompts can be queued with `Tab`, steered right after the active tool call with `Enter`, or inspected concurrently via `/btw` and direct Worker chat).
- Worker-to-worker direct communication is not supported.
- `runBudgetUSD` is reserved in config and not yet enforced.
- Automatic git worktree merge is not yet implemented.
- Real harness compatibility depends on each installed CLI adapter and its authentication state.

---

## 📄 License

[MIT](LICENSE)
