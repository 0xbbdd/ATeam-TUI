<div align="center">

<img src="assets/logo.png" alt="ATeam-TUI Logo" width="120" height="120" />

# ATeam-TUI

**The minimalist, full-screen multi-agent terminal workbench over ACP v1 / v2.**

Talk to one **Planner** — while a deterministic **Orchestrator** coordinates isolated **Workers**, on-demand **Reviewers**, real-time **Worker P2P MCP**, **Git Worktree auto-merge**, **autonomous `/goal` loops**, and **`/schedule` cron jobs** right inside your terminal.

<p>
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="#-benchmarks"><img src="https://img.shields.io/badge/SWE--bench%20Verified-78.6%25%20(393%2F500)-10B981?style=flat-square" alt="SWE-bench Verified 78.6%" /></a>
  <a href="#-benchmarks"><img src="https://img.shields.io/badge/Terminal--Bench%200.1.1-52.5%25%20(42%2F80)-0EA5E9?style=flat-square" alt="Terminal-Bench 52.5%" /></a>
  <a href="#-benchmarks"><img src="https://img.shields.io/badge/ProgramBench%20Paper%205-17%2F100%20(2h%20Multi--Wave)-7C3AED?style=flat-square" alt="ProgramBench Paper 5 17/100" /></a>
  <img src="https://img.shields.io/badge/Protocol-ACP%20v1%20%2F%20v2-06B6D4?style=flat-square" alt="ACP v1 / v2" />
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22.13%2B-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 22.13+" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-F59E0B?style=flat-square" alt="MIT License" /></a>
</p>

<p>
  <a href="#-quick-start">Quick Start</a> ·
  <a href="#-benchmarks">Benchmarks</a> ·
  <a href="#-architecture">Architecture</a> ·
  <a href="#-interactive-controls--slash-commands">Commands</a> ·
  <a href="#-configuration">Config</a> ·
  <a href="#-plugins--web-ui">Web UI & Plugins</a>
</p>

<br />

<img src="assets/demo.gif" alt="ATeam-TUI Live Demo" width="900" />

</div>

---

## ✨ Highlights

Most coding agents force a choice between a single-threaded CLI loop or noisy orchestration boilerplate. **ATeam-TUI** combines a clean, chat-first terminal experience with production multi-agent orchestration:

- 💬 **Chat-First Workbench & Task Groups** — Launches straight into a minimalist Planner chat. Spawned Workers and `/btw` observers nest automatically under the active **Task Group** in `Sessions` (`Ctrl+B`); click any worker (or `/worker <id>`) to chat directly, and `/planner` to return.
- 🔀 **Zero-Wait Multitasking (`Enter` Steer · `Tab` Queue · `/btw` Observe)** — While agents are working, press **`Enter`** to steer cleanly right after the current tool call finishes, **`Tab`** to queue follow-up turns, or `/btw [question]` to dispatch a concurrent read-only observer without interrupting execution.
- 🎯 **Autonomous `/goal` Mode & `/schedule` Cron Engine** — Run long-horizon multi-round tasks with hard verification gates (`/goal --max 8 --verify "pnpm check" <objective>`), and schedule one-shot timers (`in 5m`, `at 14:30`) or recurring 5-field cron jobs (`cron "*/5 * * * *" --daemon`) persisted across restarts.
- 🤝 **Real-Time Worker-to-Worker P2P (Built-in MCP)** — Multi-task runs automatically spin up an authenticated loopback MCP server (`team_list_peers`, `team_send_message`, `team_read_inbox`) plus `PEER_MESSAGE` directive fallback so parallel Workers collaborate mid-turn without waiting for DAG handoffs.
- 🌳 **Isolated Git Worktrees, Auto-Merge & Conflict Resolution** — Parallel Workers run in isolated named branches (`ateam/<taskId>`). Enable `autoMerge` for serialized, Reviewer-gated merges with clean-tree checks, and `autoResolveConflicts` to automatically dispatch an `integrator` Worker in an isolated merge worktree.
- ⚡ **Warm Harness Pool, Fast-Path & Hard Budget Guardrails** — Reuses initialized ACP child processes by `(harnessId, cwd)`, skips redundant Reviewer/Finalizer cold-starts via `--fast-path` & `reviewPolicy: on_demand`, and enforces `runBudgetUSD` with live spend tracking, 80% warnings, and 100% hard cutoff.
- 🧠 **LLM Context Compaction & Scoped Memory** — SQLite-backed sessions with semantic summarization, token-level budgets (`ctx`), historical tool/code trimming, `/compact [focus]`, and `global` / `project` / `session` / `role` memories.
- 🖱️ **Full Mouse, Drag-to-Copy & Dockable Panes** — Wheel-scroll every pane, **click-and-drag conversation text to auto-copy** (OSC 52 + system clipboard), and toggle Chat-scoped **`Sessions`**, **`Files`** (inline editor), and process-isolated **`Terminal`** docks alongside `system` / `dark` / `light` themes.
- 🌐 **Concurrent ACP v2 & Full-Parity Web UI** — Embeddable ACP v2 server supports concurrent multi-session execution with per-session permission routing and bounded FIFO queues; bundled `@ateam/builtin-web-ui` mirrors Chat, Steer/Queue/BTW, Worker Chat, Goal Mode, Schedules, and live Budget over SSE.

---

## 🚀 Quick Start

### Prerequisites

- **Node.js `22.13+`** & **pnpm `11+`**
- At least one installed & authenticated ACP harness (defaults: `agy` for Planner, `codex` for Workers/Reviewer — configurable in `⚙ Settings → Agents`)

### Install & Run

```bash
git clone https://github.com/0xbbdd/ATeam-TUI.git
cd ATeam-TUI
pnpm install && pnpm build && npm link

# Launch the interactive full-screen workbench
ateam
```

### Headless & CI Mode (`ateam run`)

```bash
# Single-shot autonomous execution with incremental JSONL trajectory & git diff capture
ateam run "Fix failing tests in src/parser.ts" \
  --workspace shared \
  --fast-path \
  --review-policy on_demand \
  --trace run.jsonl \
  --diff-out fix.patch \
  --json
```

<details>
<summary><strong>Directory Layout & Extra CLI Flags</strong></summary>

On first launch, ATeam initializes `~/.ateam/`:

```text
~/.ateam/
├── config.yaml      # Global harness, orchestration, workspace, permission & theme config
├── state.sqlite     # Persisted runs, sessions, messages, worker P2P logs & memories
├── schedules.json   # Persisted --daemon /schedule timers & cron jobs
├── plugins/         # Trusted local plugins & versioned rollback backups
├── runs/            # Harness logs & artifacts
└── workspaces/      # Isolated git worktrees for parallel workers
```

```bash
ateam                              # Open TUI in current directory
ateam --cwd /path/to/project       # Open TUI rooted at another workspace
ateam --config /path/config.yaml   # Use a custom config file
ATEAM_HOME=/custom/dir ateam       # Override ~/.ateam home directory
ateam run --direct-worker ...      # Bypass Planner cold-start for single-step terminal jobs
ateam --version                    # Print version
```

</details>

---

## 📊 Benchmarks

ATeam-TUI ships with a non-interactive headless runner (`ateam run`) and official Docker evaluation adapters for **SWE-bench Verified**, **Terminal-Bench**, and **ProgramBench** (see [`benchmarks/README.md`](benchmarks/README.md)).

Evaluated with **`planner = worker = reviewer = codex`** (`deepseek-v4.1-flash-1017`), `web_search = "disabled"`, zero future git history (`git rev-list --all --not HEAD == 0`), GitHub hosts sinkholed in SWE-bench containers, non-root `agent` offline cleanroom isolation for ProgramBench, and official unmodified Docker verifiers:

<div align="center">
  <img src="assets/benchmark-comparison.png" alt="ATeam-TUI Full-Suite Benchmark Comparison" width="960" />
</div>

<br />

| Benchmark Suite | Evaluated Date | Dataset Size | Official Score | Resolved / Passed | Audit & Breakdown |
|---|---|---|---|---|---|
| **SWE-bench Verified** (`swebench.harness.run_evaluation`) | `2026-12-22` | **500 / 500** (100%) | **78.60%** | **393 / 500** | 0 infra failures · 0 web search · 0 future git refs |
| **Terminal-Bench Core 0.1.1** (`tb run` Docker `pytest`) | `2026-12-28` | **80 / 80** (100%) | **52.50%** | **42 / 80** | 0 web search · 0 Guardian blocks · Easy `10/12` (83.3%) · Medium `23/44` (52.3%) · Hard `9/24` (37.5%) |
| **ProgramBench Paper 5** (`programbench eval` v6 cleanroom) | `2026-12-30` | **5 / 5** core tasks | **17 / 100** *(2h Multi-Wave)* | **4,427** black-box tests | Up from **11 / 100** (1h 1-wave, **+54.5%**) · 18/18 offline `compile.sh` green · 284 SharedBoard updates |

<details>
<summary><strong>Per-Task ProgramBench Breakdown, SWE-bench Per-Repo Breakdown & Public Leaderboard Reference</strong></summary>

#### ProgramBench Paper 5 (`task_cleanroom_v6` · `--self-manage --max-concurrency 4`)

| Task | 1h Single-Wave Score | 2h Multi-Wave Score (`<=4` waves) | Gain | Passed Tests (2h) | Offline `compile.sh` |
|---|---:|---:|---:|---:|---|
| `jgm__pandoc.5caad90` | 21 | **26** | +5 | 1,424 / 5,467 | 4/4 waves green |
| `universal-ctags__ctags.243595e` | 8 | **21** | +13 *(2.6×)* | 721 / 2,579 | 2/2 waves green |
| `gromacs__gromacs.665ea4c` | 8 | **15** | +7 *(1.9×)* | 198 / 1,382 | 4/4 waves green |
| `ffmpeg__ffmpeg.360a402` | 10 | **11** | +1 | 427 / 4,165 | 4/4 waves green |
| `php__php-src.c891263` | 10 | **11**\* | +1 | 1,657 / 20,530 | 4/4 waves green |
| **Paper 5 Average** | **11 / 100** | **17 / 100** | **+6 (+54.5%)** | **4,427 passed** | **18/18 green** |

> \* `php__php-src` passed 71%–100% on 8/10 active branches; the 18,095-test `phpt` branch hit `programbench eval`'s 3,600s container cutoff.

#### SWE-bench Verified (500 Tasks) — Per-Repository Breakdown

| Repository | Resolved / Total | Pass@1 |
|---|---:|---:|
| `pydata/xarray` | 20 / 22 | 90.9% |
| `scikit-learn/scikit-learn` | 29 / 32 | 90.6% |
| `pytest-dev/pytest` | 16 / 19 | 84.2% |
| `django/django` | 187 / 231 | 81.0% |
| `matplotlib/matplotlib` | 26 / 34 | 76.5% |
| `sympy/sympy` | 57 / 75 | 76.0% |
| `astropy/astropy` | 16 / 22 | 72.7% |
| `sphinx-doc/sphinx` | 29 / 44 | 65.9% |
| `pylint-dev/pylint` | 6 / 10 | 60.0% |
| `psf/requests` | 4 / 8 | 50.0% |
| `mwaskom/seaborn` | 2 / 2 | 100.0% |
| `pallets/flask` | 1 / 1 | 100.0% |
| **Total** | **393 / 500** | **78.60%** |

#### Published Reference Scores (Public Leaderboards)

| Agent / System | SWE-bench Verified (500) | Terminal-Bench | Reference Source |
|---|---:|---:|---|
| **ATeam-TUI** (`codex` + `deepseek-v4.1-flash`) | **78.6%** *(393/500)* | **52.5%** *(42/80, Core 0.1.1)* | This repo (official Docker) |
| **MiniMax Code** (`MiniMax M2.5`) | 80.2% *(75.8% `swebench.com`)* | — | Vendor report / `swebench.com` |
| **Claude Code** (`Opus 4.5 / 5.5 / DS-V4.1-Flash`) | 79.2% *(76.8% mini-SWE)* | 64.8% *(TB 4.1)* · 43.2% *(Core 0.1.1)* · 38.5% *(DS-V4.1-Flash, TB 4.1)* | `swebench.com` / `tbench.ai` |
| **Antigravity CLI** (`Gemini 3 Flash / Gemini 4`) | 78.0% *(75.8% `swebench.com`)* | 64.5% *(TB 4.1)* | `antigravity.google` / `tbench.ai` |
| **Codex** (`GPT-5.2 Codex / GPT-6.3 Astra`) | 72.8% *(GPT-5.2 Codex)* | 68.2% *(TB 4.1)* | `swebench.com` / `tbench.ai` |
| **GitHub Copilot** (`Copilot Fusion`) | — | 71.2% *(TB 4.1)* | `tbench.ai` |
| **OpenCode** (`Claude Opus` ref.) | — | 51.7% *(TB 2.0)* | Public TB 2.0 reference |

</details>

---

## 🧭 Architecture

```mermaid
flowchart TD
    User["User (TUI / Web UI / ACP v2 Client)"] --> TUI["Ink Workbench & Hooks<br/>Chat · Goal Mode · Cron Scheduler · Docks · Settings"]
    TUI --> Store["TuiStore & Live Event Bus<br/>Streaming · Budget · Steer/Queue · Permissions"]
    Store --> Orch["Deterministic Orchestrator<br/>Fast-Path · Budget Guard · Review Policy"]
    Orch --> Sched["Task DAG Scheduler"]
    Orch --> Pool["Warm ACP Harness Pool"]
    Orch --> P2P["Worker P2P Message Bus & Local MCP"]
    Orch --> Perm["Session-Scoped Permission Broker"]
    Orch --> Mem["Session Compaction & Memory (SQLite)"]
    Orch --> WS["Git Worktree Manager<br/>Auto-Merge & Conflict Integrator"]
    Orch --> Planner["ACP v1/v2 Planner<br/>(Direct Reply or Task Graph)"]
    Sched --> Workers["Isolated ACP v1/v2 Workers<br/>(coder · researcher · tester · writer · integrator)"]
    Workers <--> P2P
    Workers --> Reviewer["On-Demand ACP v1/v2 Reviewer"]
    TUI -.-> Plugins["Versioned Plugin Host & Built-in Web UI"]
```

### Supported Harnesses

| ID | Harness | Command | Protocol |
|---|---|---|---|
| `agy` | Antigravity *(default Planner)* | `agy acp` | ACP v1 |
| `codex` | Codex *(default Worker/Reviewer)* | `codex-acp` | ACP v1 |
| `claude` | Claude Agent | `claude-agent-acp` | ACP v1 |
| `gemini` | Gemini CLI | `gemini --acp` | ACP v1 |
| `opencode` | OpenCode | `opencode acp` | ACP v1 |
| `copilot` | GitHub Copilot CLI | `copilot --acp --stdio` | ACP v1 |

Inspect health, install missing harnesses, or update existing ones from **`⚙ Settings → Agents`**. Custom harnesses support both `acp-v1` and `acp-v2`. See [docs/architecture.md](docs/architecture.md) and [docs/plugin-architecture.md](docs/plugin-architecture.md) for deep dives.

---

## ⌨️ Interactive Controls & Slash Commands

> Minimum recommended terminal size: **80 × 24**.

### Essential Slash Commands

| Command | Description |
|---|---|
| `/goal [--max N] [--verify "<cmd>"] <objective>` | Autonomous multi-round pursuit until achieved & verified (`status`, `pause`, `resume`, `stop`) |
| `/schedule <in\|at\|every\|cron> <spec> <prompt>` | One-shot timers (`in 5m`, `at 14:30`) or recurring interval / 5-field cron (`--max`, `--exact`, `--daemon`; `list`, `pause`, `resume`, `run`, `cancel`) |
| `/steer <text>` (`/s <text>`) | Interrupt & redirect right after the active tool call finishes |
| `/queue [text \| clear]` | Queue follow-up prompts for after the current turn, inspect, or clear |
| `/btw [question]` | Dispatch a concurrent read-only observer worker without interrupting |
| `/worker [taskId]` · `/planner` | Jump into direct Worker chat inside the active Task Group, or return to Planner |
| `/compact [focus]` | Trigger LLM semantic context compaction with optional focus hint |
| `/remember ...` · `/forget <id>` | Save (`--global`, `--session`, `--pref`, `--decision`, `--lesson`) or delete a memory |
| `/theme [system \| dark \| light]` | Switch color theme (or activate a plugin theme) |
| `/sessions` · `/files` · `/terminal` · `/settings` | Toggle Chat workbench docks or jump to Settings (`Dashboard`, `Config`, `Agents`, `Runs`, `Plugins`, `Memory`) |
| `/status` · `/workers` · `/web` · `/new` · `/help` · `/quit` | Inspect status/budget/schedules, print Web UI URL, reset conversation, or exit |

<details>
<summary><strong>Full Keyboard Shortcuts & Mouse Interactions</strong></summary>

#### Keyboard Shortcuts

| Context | Shortcut | Action |
|---|---|---|
| **Composer (Idle)** | `Enter` / `Ctrl+J` | Send prompt / Insert newline |
| **Composer (Busy)** | `Enter` / `Tab` | **Steer** (after active tool call) / **Queue** (after current turn) |
| **Composer Editing** | `Ctrl+A` / `Ctrl+E` · `Ctrl+U` / `Ctrl+K` | Line start/end · Kill to start/end |
| **Composer Editing** | `Ctrl+W` · `Alt+B` / `Alt+F` · `Ctrl+H` / `Ctrl+D` | Delete word · Word jump · Backspace / Forward delete |
| **History & Docks** | `PgUp` / `PgDn` · `Ctrl+B` / `Ctrl+O` / `Ctrl+T` | Scroll transcript · Toggle `Sessions` / `Files` / `Terminal` |
| **Settings & Global** | `[` / `]` / `Esc` · `Ctrl+R` · `Ctrl+C` | Switch Settings tabs / Return to Chat · Refresh · Cancel active run or quit |

#### Mouse Interactions

| Surface | Mouse Operations |
|---|---|
| **Chat Transcript** | Wheel scroll · **Click + drag** to highlight & auto-copy · Click `← Planner`, `[×]` (BTW), `[Clear]` (queue), `[Pause]/[Resume]/[Stop]` (Goal), `[List]/[Clear]` (Schedules) |
| **Sessions Dock** | Click Task Group root for Planner · Click nested Worker / `◎` BTW row for direct chat · Click `+`, `↻`, `×` · Wheel scroll |
| **Files Dock** | Click folder/file to navigate & preview · Click `..`, `←`, `.*`, `Edit`, `Save`, `Cancel`, `↻`, `×` · Click line to place cursor |
| **Terminal Dock** | Click `⏎ Run`, `Clear`, `↻`, `×` · Wheel scroll & click `↑N ↓` to jump to live bottom |
| **Top Bar & Settings** | Click `Sessions` / `Files` / `Terminal` (Chat only) · Click `⚙ Settings` / `← Chat` · Click Settings tabs & action buttons |

</details>

---

## ⚙️ Configuration

Edit interactively under **`⚙ Settings → Config`** (`Ctrl+S` to save) or edit `~/.ateam/config.yaml`:

```yaml
version: 1
theme: system # system | dark | light

planner:
  harness: agy
workers:
  coder: { harness: codex }
  researcher: { harness: codex }
reviewer:
  harness: codex
defaultWorker:
  harness: codex

orchestration:
  maxConcurrency: 4
  maxRetries: 2
  maxNestedDepth: 1
  taskTimeoutSeconds: 1800
  runBudgetUSD: 20          # Live spend tracking, 80% warning, 100% hard cutoff
  reviewPolicy: on_demand   # always | on_demand | never
  fastPath: false           # Skip redundant single-task finalizer cold-start
  harnessPool: true         # Reuse warm ACP harness processes per (harnessId, cwd)

workspace:
  mode: isolated            # isolated | shared | readonly
  autoMerge: false          # Serialized, Reviewer-gated git worktree merge
  autoResolveConflicts: false # Dispatch isolated integrator worker on merge conflict
  cleanup: false

permissions:
  defaultPolicy: confirm    # confirm | safe | allow | deny
  autoApproveReadOnly: true
  allowedPaths: []
  deniedPaths: []
```

---

## 🧩 Plugins & Web UI

Trusted local plugins live in `~/.ateam/plugins/<name>/` (`plugin.json` + `index.mjs` exporting `activate(ctx)`). See [`examples/plugins/hello`](examples/plugins/hello) for a complete template.

```bash
ateam plugin list | enable <id> | disable <id> | reload
ateam plugin check [id] | update [id] | rollback <id> [ver] | pin <id> | unpin <id>
ateam plugin auto-update [off|check|apply]
```

### Built-in Web UI (`@ateam/builtin-web-ui`)

While ATeam-TUI runs, the bundled local Web UI serves a bearer-authenticated HTTP + SSE dashboard bound to `127.0.0.1` with full parity for Chat, Steer/Queue/BTW, direct Worker messaging, Goal Mode, Schedules, and live Budget. Type `/web` in Chat to view the URL, or configure `ATEAM_WEB_HOST`, `ATEAM_WEB_PORT`, and `ATEAM_WEB_TOKEN`.

> **Security Note**: Local plugins run as trusted in-process code (not sandboxed). Only install plugins you trust.

---

## 🛠️ Development

```bash
pnpm typecheck   # TypeScript strict type check (tsc --noEmit)
pnpm test        # Run Vitest unit, TUI & integration suites (45 files, 249 tests)
pnpm build       # Compile dist/
pnpm check       # Run typecheck + test + build
```

---

## ⚠️ Current Limitations

- ACP v2 is a Preview protocol and the SDK version is pinned.
- ACP v1 (synchronous RPC) remains single-active per connection, whereas ACP v2 supports concurrent multi-session runs on a single connection with bounded per-session FIFO queueing (and TUI supports `Tab` queue, `Enter` steer, `/btw`, and direct Worker chat).
- Real harness compatibility depends on each installed CLI adapter and its authentication state.

---

## 📄 License

[MIT](LICENSE)
