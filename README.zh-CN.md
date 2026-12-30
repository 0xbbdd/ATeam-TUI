<div align="center">

<img src="assets/logo.png" alt="ATeam-TUI 图标" width="120" height="120" />

# ATeam-TUI

**基于 ACP v1 / v2 的极简全屏多智能体终端工作台。**

只需与一位 **Planner** 对话，底层确定性 **编排器** 即可自动协调隔离 **Workers**、按需 **Reviewer**、实时 **Worker P2P MCP 协作**、**Git Worktree 自动合并与冲突仲裁**、**自治 `/goal` 循环** 与 **`/schedule` Cron 定时任务**——全部收束在同一终端窗口内。

<p>
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p>
  <a href="#-benchmark-评测"><img src="https://img.shields.io/badge/SWE--bench%20Verified-78.6%25%20(393%2F500)-10B981?style=flat-square" alt="SWE-bench Verified 78.6%" /></a>
  <a href="#-benchmark-评测"><img src="https://img.shields.io/badge/Terminal--Bench%200.1.1-52.5%25%20(42%2F80)-0EA5E9?style=flat-square" alt="Terminal-Bench 52.5%" /></a>
  <a href="#-benchmark-评测"><img src="https://img.shields.io/badge/ProgramBench%20Paper%205-17%2F100%20(2h%20Multi--Wave)-7C3AED?style=flat-square" alt="ProgramBench Paper 5 17/100" /></a>
  <img src="https://img.shields.io/badge/Protocol-ACP%20v1%20%2F%20v2-06B6D4?style=flat-square" alt="ACP v1 / v2" />
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22.13%2B-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 22.13+" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-F59E0B?style=flat-square" alt="MIT License" /></a>
</p>

<p>
  <a href="#-快速开始">快速开始</a> ·
  <a href="#-benchmark-评测">Benchmark 评测</a> ·
  <a href="#-系统架构">系统架构</a> ·
  <a href="#-交互操作与斜杠命令">斜杠命令</a> ·
  <a href="#-全局配置">配置</a> ·
  <a href="#-插件系统与内置-web-ui">Web UI 与插件</a>
</p>

<br />

<img src="assets/demo.gif" alt="ATeam-TUI 界面演示" width="900" />

</div>

---

## ✨ 核心亮点

大多数命令行 Agent 要么局限于单线程对话循环，要么把原始编排协议噪声直接倾倒进终端。**ATeam-TUI** 将极简对话体验与生产级多智能体编排合二为一：

- 💬 **对话优先工作台与任务组（Task Group）** — 启动即进入极简 Planner 会话；派生的 Worker 与 `/btw` 观察者自动挂载在 `Sessions`（`Ctrl+B`）的当前任务组下，单击任意 Worker（或 `/worker <id>`）随时直连对话，`/planner` 一键返回。
- 🔀 **运行中零阻塞（`Enter` 插话 · `Tab` 排队 · `/btw` 旁观）** — Agent 执行期间按 **`Enter`** 在当前 tool call 结束后立即中断转向，按 **`Tab`** 排队等待当前轮次完成后自动发送，或输入 `/btw [问题]` 并发派发只读观察者实时汇报进度。
- 🎯 **自治 `/goal` 模式与 `/schedule` Cron 引擎** — 用 `/goal --max 8 --verify "pnpm check" <目标>` 开启跨多轮持久推进并强制执行验收命令；用 `/schedule` 创建一次性定时（`in 5m`、`at 14:30`）或 5 字段 Cron 周期任务（`cron "*/5 * * * *" --daemon` 重启自动恢复）。
- 🤝 **Worker 间实时 P2P 通信（内置 MCP Server）** — 多任务运行自动拉起本地鉴权 MCP 服务（`team_list_peers`、`team_send_message`、`team_read_inbox`）并兼容 `PEER_MESSAGE` 指令回退，并行 Worker 可在执行中途实时交换信息。
- 🌳 **Git Worktree 隔离、自动合并与冲突仲裁** — 并行 Worker 在独立命名分支（`ateam/<taskId>`）中作业；开启 `autoMerge` 实现 Reviewer 放行后的串行安全合入，开启 `autoResolveConflicts` 可在冲突时自动派发隔离 `integrator` Worker 解决冲突后再合并。
- ⚡ **暖进程池、快速通道与预算硬熔断** — 按 `(harnessId, cwd)` 复用已初始化的 ACP 子进程；通过 `--fast-path` 与 `reviewPolicy: on_demand` 消除单任务冗余冷启动；实时追踪花费并强制执行 `runBudgetUSD`（80% 预警、100% 熔断）。
- 🧠 **LLM 语义上下文压缩与多作用域记忆** — 基于 SQLite 持久化多轮会话，支持 LLM 语义摘要压缩、Token 预算监控（`ctx`）、历史工具/长代码块裁剪、手动 `/compact [重点]` 及 `global`/`project`/`session`/`role` 四级记忆。
- 🖱️ **完整鼠标操作、拖选复制与专属 Docks** — 全界面可点击与独立滚轮滚动，**对话文本支持左键拖动选中自动复制**（OSC 52 + 系统剪贴板），Chat 页一键切换 **`Sessions`**、**`Files`**（内置编辑器）与独立进程组 **`Terminal`** 面板，原生支持 `system`/`dark`/`light` 主题。
- 🌐 **ACP v2 多 Session 并发与全功能 Web UI** — 内置 ACP v2 服务端支持单连接多 Session 并发执行、按 Session 隔离权限路由及有界 FIFO 排队；内置 `@ateam/builtin-web-ui` 通过 SSE 完整对齐对话、插话/排队/BTW、Worker 直连、目标模式、定时任务与实时预算。

---

## 🚀 快速开始

### 环境要求

- **Node.js `22.13+`** 与 **pnpm `11+`**
- 至少安装并登录一个兼容 ACP 协议的 Agent Harness（默认 Planner 为 `agy`，Worker/Reviewer 为 `codex`，可在 `⚙ Settings → Agents` 一键检测/安装）

### 安装与启动

```bash
git clone https://github.com/0xbbdd/ATeam-TUI.git
cd ATeam-TUI
pnpm install && pnpm build && npm link

# 在当前项目目录启动全屏 TUI 工作台
ateam
```

### 无头运行与 CI / Benchmark 模式（`ateam run`）

```bash
# 单次无头自治执行，支持增量 JSONL 轨迹导出与统一 git diff 补丁捕获
ateam run "修复 src/parser.ts 中的失败单测" \
  --workspace shared \
  --fast-path \
  --review-policy on_demand \
  --trace run.jsonl \
  --diff-out fix.patch \
  --json
```

<details>
<summary><strong>目录结构与更多启动参数</strong></summary>

首次启动自动初始化 `~/.ateam/`：

```text
~/.ateam/
├── config.yaml      # 全局 Harness、编排、工作区、权限与主题配置
├── state.sqlite     # 持久化运行记录、会话消息、Worker P2P 通信与记忆
├── schedules.json   # 持久化 --daemon /schedule 定时与 Cron 任务
├── plugins/         # 本地可信插件与版本回滚备份
├── runs/            # Harness 日志与运行产物
└── workspaces/      # 并行 Worker 使用的隔离 Git Worktree
```

```bash
ateam                              # 在当前工作目录启动 TUI
ateam --cwd /path/to/project       # 指定项目工作目录启动
ateam --config /path/config.yaml   # 指定自定义配置文件
ATEAM_HOME=/custom/dir ateam       # 覆盖默认 ~/.ateam 目录
ateam run --direct-worker ...      # 单步终端任务跳过 Planner 冷启动直达 Worker
ateam --version                    # 查看版本号
```

</details>

---

## 📊 Benchmark 评测

ATeam-TUI 内置无头评测模式（`ateam run`），并提供 **SWE-bench Verified**、**Terminal-Bench** 与 **ProgramBench** 官方 Docker 评测适配脚本（详见 [`benchmarks/README.md`](benchmarks/README.md)）。

统一使用 **`planner = worker = reviewer = codex`**（`deepseek-v4.1-flash-1017`），全程关闭联网搜索（`web_search = "disabled"`），SWE-bench 容器内强制零未来 Git 历史（`git rev-list --all --not HEAD == 0`）并屏蔽 GitHub 域名，ProgramBench 容器内采用非 root `agent` 离线洁净隔离，所有分数均由官方未修改 Docker 判分脚本产出：

<div align="center">
  <img src="assets/benchmark-comparison.png" alt="ATeam-TUI 全量 Benchmark 对比图" width="960" />
</div>

<br />

| 评测基准 | 评测日期 | 评测规模 | 官方成绩 | 通过题数 / 测例 | 零泄露审计与明细 |
|---|---|---|---|---|---|
| **SWE-bench Verified**（`swebench.harness.run_evaluation`） | `2026-12-22` | **500 / 500**（100%） | **78.60%** | **393 / 500** | 0 基础设施报错 · 0 联网搜索 · 0 未来 Git 历史 |
| **Terminal-Bench Core 0.1.1**（`tb run` 官方 Docker `pytest`） | `2026-12-28` | **80 / 80**（100%） | **52.50%** | **42 / 80** | 0 联网搜索 · 0 Guardian 拦截 · Easy `10/12` (83.3%) · Medium `23/44` (52.3%) · Hard `9/24` (37.5%) |
| **ProgramBench Paper 5**（`programbench eval` v6 cleanroom） | `2026-12-30` | **5 / 5** 核心题 | **17 / 100** *（2h 多波次）* | **4,427** 项黑盒测试 | 较 1h 单波次 **11 / 100** 提升 **+54.5%** · 18/18 波次离线 `compile.sh` 通过 · 284 次 SharedBoard 协同 |

<details>
<summary><strong>查看 ProgramBench 分题成绩、SWE-bench 分仓库成绩与主流 Agent 公开榜单参考</strong></summary>

#### ProgramBench Paper 5（`task_cleanroom_v6` · `--self-manage --max-concurrency 4`）

| 任务 | 1h 单波次得分 | 2h 多波次得分（`<=4` 波次） | 提升幅度 | 通过测试数（2h） | 离线 `compile.sh` |
|---|---:|---:|---:|---:|---|
| `jgm__pandoc.5caad90` | 21 | **26** | +5 | 1,424 / 5,467 | 4/4 波次通过 |
| `universal-ctags__ctags.243595e` | 8 | **21** | +13 *（2.6×）* | 721 / 2,579 | 2/2 波次通过 |
| `gromacs__gromacs.665ea4c` | 8 | **15** | +7 *（1.9×）* | 198 / 1,382 | 4/4 波次通过 |
| `ffmpeg__ffmpeg.360a402` | 10 | **11** | +1 | 427 / 4,165 | 4/4 波次通过 |
| `php__php-src.c891263` | 10 | **11**\* | +1 | 1,657 / 20,530 | 4/4 波次通过 |
| **Paper 5 均值** | **11 / 100** | **17 / 100** | **+6（+54.5%）** | **共 4,427 项通过** | **18/18 全部通过** |

> \* `php__php-src` 在 8/10 个有效测试分支上通过率达 71%–100%；其中 18,095 测例的 `phpt` 分支触发了 `programbench eval` 3,600s 容器时长上限。

#### SWE-bench Verified（500 题）分仓库表现

| 仓库 | 通过 / 总题数 | Pass@1 |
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
| **总计** | **393 / 500** | **78.60%** |

#### 主流 Agent 公开榜单参考（直接引用官方公开数据）

| Agent / 系统 | SWE-bench Verified（500 题） | Terminal-Bench | 数据来源 |
|---|---:|---:|---|
| **ATeam-TUI**（`codex` + `deepseek-v4.1-flash`） | **78.6%** *（393/500）* | **52.5%** *（42/80，Core 0.1.1）* | 本项目全量官方 Docker 实测 |
| **MiniMax Code**（`MiniMax M2.5`） | 80.2% *（`swebench.com` 75.8%）* | — | 官方发布 / `swebench.com` |
| **Claude Code**（`Opus 4.5 / 5.5 / DS-V4.1-Flash`） | 79.2% *（mini-SWE 76.8%）* | 64.8% *（TB 4.1）* · 43.2% *（Core 0.1.1）* · 38.5% *（DS-V4.1-Flash，TB 4.1）* | `swebench.com` / `tbench.ai` |
| **Antigravity CLI**（`Gemini 3 Flash / Gemini 4`） | 78.0% *（`swebench.com` 75.8%）* | 64.5% *（TB 4.1）* | `antigravity.google` / `tbench.ai` |
| **Codex**（`GPT-5.2 Codex / GPT-6.3 Astra`） | 72.8% *（GPT-5.2 Codex）* | 68.2% *（TB 4.1）* | `swebench.com` / `tbench.ai` |
| **GitHub Copilot**（`Copilot Fusion`） | — | 71.2% *（TB 4.1）* | `tbench.ai` |
| **OpenCode**（`Claude Opus` 参考） | — | 51.7% *（TB 2.0）* | 公开 TB 2.0 参考数据 |

</details>

---

## 🧭 系统架构

```mermaid
flowchart TD
    User["用户（TUI / Web UI / ACP v2 客户端）"] --> TUI["Ink 工作台 & 模块化 Hooks<br/>会话 · 目标模式 · Cron 调度 · Docks · Settings"]
    TUI --> Store["TuiStore & 实时事件总线<br/>流式输出 · 实时预算 · 插话/排队 · 权限弹窗"]
    Store --> Orch["确定性编排器（Orchestrator）<br/>快速通道 · 预算熔断 · 按需审查策略"]
    Orch --> Sched["任务 DAG 调度器"]
    Orch --> Pool["ACP 暖进程池（HarnessPool）"]
    Orch --> P2P["Worker P2P 消息总线 & 本地 MCP"]
    Orch --> Perm["按 Session 隔离权限路由代理"]
    Orch --> Mem["会话压缩与记忆管理器（SQLite）"]
    Orch --> WS["Git Worktree 管理器<br/>自动合并 & 冲突仲裁 Integrator"]
    Orch --> Planner["ACP v1/v2 Planner<br/>（直接回复或任务图拆解）"]
    Sched --> Workers["隔离 ACP v1/v2 Workers<br/>（coder · researcher · tester · writer · integrator）"]
    Workers <--> P2P
    Workers --> Reviewer["按需触发 ACP v1/v2 Reviewer"]
    TUI -.-> Plugins["版本化插件宿主 & 内置 Web UI"]
```

### 内置 Harness 列表

| ID | Harness | 启动命令 | 协议 |
|---|---|---|---|
| `agy` | Antigravity *（默认 Planner）* | `agy acp` | ACP v1 |
| `codex` | Codex *（默认 Worker / Reviewer）* | `codex-acp` | ACP v1 |
| `claude` | Claude Agent | `claude-agent-acp` | ACP v1 |
| `gemini` | Gemini CLI | `gemini --acp` | ACP v1 |
| `opencode` | OpenCode | `opencode acp` | ACP v1 |
| `copilot` | GitHub Copilot CLI | `copilot --acp --stdio` | ACP v1 |

可在 **`⚙ Settings → Agents`** 检测健康状态或一键安装/更新组件；自定义 Harness 同时支持 `acp-v1` 与 `acp-v2`。更多设计细节见 [docs/architecture.md](docs/architecture.md) 与 [docs/plugin-architecture.md](docs/plugin-architecture.md)。

---

## ⌨️ 交互操作与斜杠命令

> 建议终端窗口尺寸不小于 **80 × 24**。

### 核心斜杠命令

| 命令 | 说明 |
|---|---|
| `/goal [--max N] [--verify "<cmd>"] <目标>` | 持久自治多轮目标推进，直至彻底达成并通过验收命令（支持 `status`、`pause`、`resume`、`stop`） |
| `/schedule <in\|at\|every\|cron> <规则> <指令>` | 一次性定时（`in 5m`、`at 14:30`）与周期/5 字段 Cron（支持 `--max`、`--exact`、`--daemon` 及 `list`/`pause`/`resume`/`run`/`cancel`） |
| `/steer <指令>`（`/s <指令>`） | 在当前 tool call 结束后立即中断并插入新方向 |
| `/queue [内容 \| clear]` | 排入轮次后等待队列、查看队列或清空队列 |
| `/btw [问题]` | 并发派发只读观察者 Worker，在不中断当前运行的情况下汇报进度 |
| `/worker [taskId]` · `/planner` | 切入当前任务组下的指定 Worker 直连对话，或一键切回 Planner |
| `/compact [重点]` | 手动触发 LLM 语义摘要压缩（可选传入重点提示） |
| `/remember ...` · `/forget <id>` | 写入（`--global`/`--session`/`--pref`/`--decision`/`--lesson`）或删除持久化记忆 |
| `/theme [system \| dark \| light]` | 切换系统/暗色/亮色主题或插件主题 |
| `/sessions` · `/files` · `/terminal` · `/settings` | 开关会话 Docks 或进入 Settings（`Dashboard`/`Config`/`Agents`/`Runs`/`Plugins`/`Memory`） |
| `/status` · `/workers` · `/web` · `/new` · `/help` · `/quit` | 查看状态/预算/定时任务、获取 Web UI 地址、新建会话或退出 |

<details>
<summary><strong>查看完整键盘快捷键与鼠标交互说明</strong></summary>

#### 键盘快捷键

| 场景 | 快捷键 | 功能说明 |
|---|---|---|
| **输入框（空闲）** | `Enter` / `Ctrl+J` | 发送消息 / 插入换行 |
| **输入框（运行中）** | `Enter` / `Tab` | **Steer**（当前 tool call 后中断插话） / **Queue**（轮次结束后自动发送） |
| **行内编辑** | `Ctrl+A` / `Ctrl+E` · `Ctrl+U` / `Ctrl+K` | 行首/行尾跳转 · 删除至行首/行尾 |
| **行内编辑** | `Ctrl+W` · `Alt+B` / `Alt+F` · `Ctrl+H` / `Ctrl+D` | 删除前词 · 按词跳转 · 向前/向后删除 |
| **历史与 Docks** | `PgUp` / `PgDn` · `Ctrl+B` / `Ctrl+O` / `Ctrl+T` | 翻页历史 · 开关并聚焦 `Sessions` / `Files` / `Terminal` |
| **Settings 与全局** | `[` / `]` / `Esc` · `Ctrl+R` · `Ctrl+C` | 切换标签 / 返回 Chat · 刷新管理数据 · 取消运行或退出 |

#### 鼠标操作

| 区域 | 支持的鼠标交互 |
|---|---|
| **会话对话区** | 滚轮翻阅 · **左键拖动选中自动复制** · 点击 `← Planner`、`[×]`（BTW）、`[Clear]`（队列）、`[Pause]/[Resume]/[Stop]`（目标）、`[List]/[Clear]`（定时任务） |
| **Sessions 面板** | 单击任务组根节点切回 Planner · 单击子 Worker / `◎` BTW 节点直连对话 · 点击 `+`、`↻`、`×` · 滚轮滚动 |
| **Files 面板** | 单击浏览目录与预览 · 点击 `..`、`←`、`.*`、`Edit`、`Save`、`Cancel`、`↻`、`×` · 编辑模式点击定位光标 |
| **Terminal 面板** | 点击 `⏎ Run`、`Clear`、`↻`、`×` · 滚轮回看历史并点击 `↑N ↓` 一键回到底部 |
| **顶栏与 Settings** | 会话页点击切换 `Sessions` / `Files` / `Terminal` · 点击 `⚙ Settings` / `← Chat` · 点击 Settings 标签与操作按钮 |

</details>

---

## ⚙️ 全局配置

可在 **`⚙ Settings → Config`** 中可视化编辑（`Ctrl+S` 保存），或直接修改 `~/.ateam/config.yaml`：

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
  runBudgetUSD: 20            # 实时成本统计、80% 预警与 100% 强制熔断
  reviewPolicy: on_demand     # always | on_demand | never
  fastPath: false             # 单任务完成时跳过冗余 Finalizer 冷启动
  harnessPool: true           # 按 (harnessId, cwd) 复用暖 ACP 进程

workspace:
  mode: isolated              # isolated | shared | readonly
  autoMerge: false            # Reviewer 放行后串行安全合入 Git Worktree
  autoResolveConflicts: false # 合并冲突时自动派发隔离 integrator Worker 仲裁
  cleanup: false

permissions:
  defaultPolicy: confirm      # confirm | safe | allow | deny
  autoApproveReadOnly: true
  allowedPaths: []
  deniedPaths: []
```

---

## 🧩 插件系统与内置 Web UI

本地可信插件存放在 `~/.ateam/plugins/<name>/`（包含 `plugin.json` 与导出 `activate(ctx)` 的 `index.mjs`），完整模板见 [`examples/plugins/hello`](examples/plugins/hello)。

```bash
ateam plugin list | enable <id> | disable <id> | reload
ateam plugin check [id] | update [id] | rollback <id> [ver] | pin <id> | unpin <id>
ateam plugin auto-update [off|check|apply]
```

### 内置 Web UI（`@ateam/builtin-web-ui`）

TUI 运行期间自动启动绑定在 `127.0.0.1` 的本地 HTTP + SSE 控制台（启用 Bearer Token 认证），完整支持对话、插话/排队/BTW、Worker 直连、自治目标模式、定时任务与实时预算。在会话中输入 `/web` 查看访问地址，或通过 `ATEAM_WEB_HOST`、`ATEAM_WEB_PORT`、`ATEAM_WEB_TOKEN` 自定义。

> **安全提示**：本地插件以进程内可信代码方式运行（无沙箱隔离），请仅安装来源可信的插件。

---

## 🛠️ 本地开发与验证

```bash
pnpm typecheck   # TypeScript 严格类型检查（tsc --noEmit）
pnpm test        # 运行 Vitest 单元、TUI 与集成测试（45 个测试文件、249 项用例）
pnpm build       # 构建 dist/
pnpm check       # 一键执行 typecheck + test + build
```

---

## ⚠️ 当前限制

- ACP v2 目前仍为 Preview 协议，SDK 版本已锁定。
- ACP v1（同步 RPC）目前仍为单连接单活；ACP v2 已支持在单条连接上并发运行多个 Session 并提供按 Session 有界 FIFO 排队（TUI 支持 `Tab` 排队、`Enter` 插话、`/btw` 旁观与 Worker 直连）。
- 实际 Harness 兼容性取决于本地已安装的 CLI 适配器及登录鉴权状态。

---

## 📄 开源协议

[MIT](LICENSE)
