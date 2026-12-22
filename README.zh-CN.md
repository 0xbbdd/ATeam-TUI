<div align="center">

<img src="assets/logo.png" alt="ATeam-TUI 图标" width="128" height="128" />

# ATeam-TUI

**基于 ACP v1/v2 的极简全屏多智能体终端工作台。**  
与 Planner 对话，自动调度隔离的 Workers 与 Reviewer 协作完成任务，并在同一终端内集成会话管理、文件浏览编辑、内置终端、记忆系统、主题切换与插件生态。

<p>
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22.13%2B-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 22.13+" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" /></a>
  <img src="https://img.shields.io/badge/Protocol-ACP%20v1%20%2F%20v2-06B6D4?style=flat-square" alt="ACP v1 / v2" />
  <img src="https://img.shields.io/badge/UI-Ink%208%20%2B%20React%2019-6366F1?style=flat-square&logo=react&logoColor=white" alt="Ink 8 + React 19" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-F59E0B?style=flat-square" alt="MIT License" /></a>
</p>

<br />

<img src="assets/demo.gif" alt="ATeam-TUI 界面演示" width="900" />

</div>

---

## ✨ 为什么选择 ATeam-TUI？

大多数命令行 Agent 要么局限于单线程对话循环，要么把原始任务编排 JSON 直接倾倒到终端里。**ATeam-TUI** 提供了一个清爽、接近 Codex 风格的终端工作台：默认始终与 **Planner** 交流，底层的确定性编排引擎在后台完成任务图调度、Git Worktree 隔离、代码评审与权限审批——同时在 **任务组（Task Group）** 中保留直连通道，随时可与任意 Worker 对话或派发旁路观察者。

| 核心特性 | 功能亮点 |
|---|---|
| 💬 **对话优先工作台** | 启动即进入极简会话窗口；点击右上角 **`⚙ Settings`**（或输入 `/settings`）进入 `Dashboard`、`Config`、`Agents`、`Runs`、`Plugins` 与 `Memory` 配置页。 |
| ⚡ **智能路由与流式输出** | 问答类对话由 Planner 直接流式逐 token 回复（带实时 `▍` 光标）；工程开发与仓库改动任务自动拆解并交由隔离 Worker 执行。 |
| 🔀 **中途插话（`Enter`）与排队（`Tab`）** | 会话运行中无需干等：直接按 **`Enter`** 发起 **Steer**（在当前 tool call 结束后立即中断并切入新方向）；按 **`Tab`** 发起 **Queue**（排入队列，待当前轮次完全结束后自动发送）。 |
| 👥 **任务组与 Worker 直连对话** | 每次会话在 **`Sessions`**（`Ctrl+B`）中自动以 **任务组（Task Group）** 形式维护，派生的 Worker 与 `/btw` 观察者自动挂载为子节点；点击子节点或输入 `/worker <id>` 即可随时直接沟通，`/planner` 一键切回。 |
| 🔭 **`/btw` 并发旁路观察者** | 当前 Agent 正在工作时输入 `/btw [问题]`，即可并发派发一个只读观察者 Worker 实时解读当前进度与任务状态，完全不中断主会话。 |
| ⏳ **思考动画与角色计时** | 内置 Braille 旋转等待动画与实时耗时计时器，清晰标识当前是 **`Planner`**、**`Worker (<role>)`** 还是 **`Reviewer`** 正在工作。 |
| 🖱️ **完整鼠标交互与拖选复制** | 顶栏、任务组树、文件树、编辑器光标与终端操作均支持鼠标点击；各面板独立滚轮滚动；**会话内容支持鼠标按下拖动选中并自动复制**（OSC 52 + 系统剪贴板）。 |
| 🗂️ **会话专属 Dock 面板** | 仅在会话视图启用的 **`Sessions`**（左）、**`Files`** 浏览与就地编辑（右）和独立进程组 **`Terminal`** 抽屉（下），切入 Settings 时自动收纳。 |
| 🧠 **LLM 语义上下文压缩与记忆** | 基于 SQLite 持久化多轮会话，支持 **LLM 语义摘要压缩**、Token 级预算实时监控（`ctx`）、历史工具调用与长代码块裁剪、手动 `/compact [focus]` 及多作用域 Agent 记忆（`global`、`project`、`session`、`role`）。 |
| 🎨 **主题系统** | 原生支持 **`system`**（跟随系统）、**`dark`**（暗色）和 **`light`**（亮色）三种主题，可通过 `/theme` 或 `Config` 即时切换。 |
| 🧩 **版本化插件与内置 Web UI** | 支持语义化版本管理、更新检测、一键回滚、版本锁定与自动更新策略，并内置本地 Web UI 插件（`@ateam/builtin-web-ui`）。 |

---

## 🚀 快速开始

### 环境要求

- **Node.js 22.13+**
- **pnpm 11+**
- 至少安装并登录一个兼容 ACP 协议的 Agent Harness（默认 Planner 为 `agy`，Worker/Reviewer 为 `codex`）

### 安装与启动

```bash
git clone https://github.com/0xbbdd/ATeam-TUI.git
cd ATeam-TUI
pnpm install
pnpm build
npm link

# 在当前项目目录启动全屏 TUI 工作台
ateam
```

首次启动会自动初始化 `~/.ateam/` 目录：

```text
~/.ateam/
├── config.yaml      # 全局 Harness、编排、权限与主题配置
├── state.sqlite     # 持久化运行记录、会话消息与 Agent 记忆
├── plugins/         # 本地可信插件与版本备份
├── runs/            # 运行日志与产物
└── workspaces/      # 并行 Worker 使用的隔离 Git Worktree
```

### 常用启动参数

```bash
ateam                              # 在当前工作目录启动 TUI
ateam --cwd /path/to/project       # 指定项目工作目录启动
ateam --config /path/config.yaml   # 指定自定义配置文件
ATEAM_HOME=/custom/dir ateam       # 覆盖默认 ~/.ateam 目录
ateam --version                    # 查看版本号
```

---

## 🧭 系统架构

```mermaid
flowchart TD
    User["用户（键盘 & 鼠标）"] --> TUI["Ink TUI 工作台<br/>会话主界面 · Docks（Sessions / Files / Terminal）· Settings"]
    TUI --> Store["TuiStore & 实时事件总线<br/>流式输出 · 等待动画/计时 · 权限弹窗"]
    Store --> Orch["确定性编排器（Orchestrator）"]
    Orch --> Sched["任务 DAG 调度器"]
    Orch --> Perm["权限审批代理"]
    Orch --> Mem["会话与记忆管理器（SQLite）"]
    Orch --> WS["Git Worktree 工作区管理器"]
    Orch --> Planner["ACP v1/v2 Planner<br/>（直接回复或拆解任务图）"]
    Sched --> Workers["隔离 ACP v1/v2 Workers<br/>（coder · researcher · tester · writer）"]
    Workers --> Reviewer["ACP v1/v2 Reviewer"]
    TUI -.-> Plugins["插件宿主 & 内置 Web UI"]
```

- **以任务组为核心的交互**：默认仅由 Planner 面向用户回复（编排协议 JSON 在后台结构化维护），同时自动将派生的 Worker 与 `/btw` 观察者挂载到当前任务组下，按需一键切入直连对话或实时观测。
- **工具调用边界插话与语义压缩**：基于 `tool.started` / `tool.finished` 生命周期事件实现 `Enter` 在当前 tool call 结束后安全中断插入；结合 LLM 语义摘要与历史工具/代码块裁剪，长会话始终可控。
- **进程隔离终端**：内置 Terminal 抽屉以独立 POSIX 会话（`detached`）启动子 Shell，避免抢占父 TUI 的控制终端 `/dev/tty`。
- **双向 ACP 支持**：向下游通过 ACP v1/v2 驱动各类 Agent Harness，同时保留可嵌入上游客户端的双协议 ACP 路由能力。

更多设计细节请参阅 [docs/architecture.md](docs/architecture.md) 与 [docs/plugin-architecture.md](docs/plugin-architecture.md)。

---

## 🤖 内置 Harness 列表

| ID | Harness | 启动命令 | 协议 |
|---|---|---|---|
| `agy` | Antigravity *（默认 Planner）* | `agy acp` | ACP v1 |
| `codex` | Codex *（默认 Worker / Reviewer）* | `codex-acp` | ACP v1 |
| `claude` | Claude Agent | `claude-agent-acp` | ACP v1 |
| `gemini` | Gemini CLI | `gemini --acp` | ACP v1 |
| `opencode` | OpenCode | `opencode acp` | ACP v1 |
| `copilot` | GitHub Copilot CLI | `copilot --acp --stdio` | ACP v1 |

可在 **`⚙ Settings → Agents`** 中查看各 Agent 健康状态、一键安装缺失组件或更新已安装组件。自定义 Harness 同时支持 `protocol: acp-v1` 与 `protocol: acp-v2`。

---

## ⌨️ 快捷键、鼠标操作与斜杠命令

> 建议终端窗口尺寸不小于 **80 × 24**。窗口过小时界面会自动提示调整尺寸，放大后自动恢复。

### 鼠标操作

| 区域 | 支持的鼠标交互 |
|---|---|
| **会话对话区** | 鼠标滚轮翻阅历史消息 · **左键按下拖动选中文字并自动复制**（松开即复制） · 点击 `← Planner`、`[×]`（收起 BTW 卡片）、`[Clear]`（清空队列） · 点击空白处切回主对话框焦点 |
| **Sessions 面板（任务组）** | 单击任务组根节点切回 Planner 对话 · 单击子节点 Worker / `◎` BTW 观察者直接进入对话 · 点击 `+`（新建）、`↻`（刷新）、`×`（关闭） · 滚轮上下滚动 |
| **Files 面板** | 单击进入目录或预览文件 · 点击 `..`、`←`、`.*`（隐藏文件）、`Edit`、`Save`、`Cancel`、`↻`、`×` · 编辑模式点击定位光标 · 滚轮滚动 |
| **Terminal 面板** | 点击 `⏎ Run` 执行当前命令 · 点击 `Clear`、`↻`（重启 Shell）、`×`（关闭） · 滚轮回看历史输出并点击 `↑N ↓` 一键回到底部 |
| **顶栏与 Settings** | 会话页点击切换 `Sessions` / `Files` / `Terminal` · 点击 `⚙ Settings` / `← Chat` · 点击 Settings 标签与操作按钮 |

### 键盘快捷键

| 场景 | 快捷键 | 功能说明 |
|---|---|---|
| **对话输入框（空闲）** | `Enter` / `Ctrl+J` | 发送消息 / 插入换行 |
| **对话输入框（运行中）** | `Enter` | **Steer（中途插话）**——在当前 tool call 结束后直接中断并插入新指令（若无活跃 tool call 则立即中断） |
| **对话输入框（运行中）** | `Tab` | **Queue（自动排队）**——加入等待队列，待当前会话轮次完全结束后自动发送 |
| **对话输入框** | `Ctrl+A` / `Ctrl+E` | 光标移至行首 / 行尾 |
| **对话输入框** | `Ctrl+U` / `Ctrl+K` | 删除至行首 / 删除至行尾 |
| **对话输入框** | `Ctrl+W` / `Alt+B` / `Alt+F` | 删除前一个词 / 按词左右跳转 |
| **对话输入框** | `Ctrl+H` / `Ctrl+D` | 向前删除 / 向后删除 |
| **对话输入框** | `PgUp` / `PgDn` | 上下翻页查看历史对话 |
| **会话 Docks** | `Ctrl+B` / `Ctrl+O` / `Ctrl+T` | 打开或聚焦 `Sessions` / `Files` / `Terminal` |
| **Settings 界面** | `[` / `]` / `Esc` | 上一个标签 / 下一个标签 / 返回会话界面 |
| **全局** | `Ctrl+R` / `Ctrl+C` | 刷新管理数据 / 取消当前运行或退出 |

### 斜杠命令

| 命令 | 说明 |
|---|---|
| `/help` | 查看全部命令与快捷键说明 |
| `/new` | 开启新的任务组 / 对话 |
| `/compact [重点]` | 手动触发 LLM 语义摘要压缩（可选传入保留重点） |
| `/goal [--max N] [--verify "<cmd>"] <目标>` | 持久自治目标模式（跨多轮持续推进、执行验收命令直至彻底达成；支持 `status`、`pause`、`resume`、`stop`） |
| `/schedule <in\|at\|every\|cron> <规则> <指令>` | 定时任务与 5 字段 Cron 调度（支持一次性 `in 5m`/`at 14:30` 与周期 `every 10m`/`cron "*/5 * * * *"`，以及 `--max`/`--exact`/`--daemon` 和 `list`/`pause`/`resume`/`run`/`cancel`） |
| `/steer <指令>`（`/s <指令>`） | 中途插话转向（在当前 tool call 结束后直接中断插入） |
| `/queue [内容 \| clear]` | 添加到轮次后队列、查看队列或清空队列 |
| `/btw [问题]` | 并发派发只读观察者 Worker，在不中断当前运行的前提下汇报实时状态 |
| `/worker [taskId]` | 列出当前任务组下的 Worker，或直接进入与指定 Worker 的对话 |
| `/planner` | 从 Worker 直连对话切回 Planner 主对话 |
| `/settings`、`/dashboard`、`/config`、`/agents`、`/runs`、`/plugins`、`/memory` | 快速跳转到对应的 Settings 标签页 |
| `/sessions`、`/files`、`/terminal` | 切换会话侧栏/底部面板 |
| `/theme [system \| dark \| light]` | 查看或切换主题模式 |
| `/remember [--global \| --session] [--pref \| --decision \| --lesson] <内容>` | 写入一条持久化记忆 |
| `/forget <id>` | 删除指定记忆 |
| `/status`、`/workers` | 查看当前运行状态与 Worker 状态 |
| `/web` | 输出本地 Web UI 地址与访问令牌 |
| `/quit`、`/exit` | 退出 ATeam-TUI |

---

## ⚙️ 全局配置

可在 **`⚙ Settings → Config`** 中可视化编辑（`Ctrl+S` 保存），或直接修改 `~/.ateam/config.yaml`：

```yaml
version: 1

theme: system # system | dark | light

harnesses: []
# 自定义 ACP v2 Harness 示例：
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

## 🧩 插件系统与内置 Web UI

本地可信插件存放在 `~/.ateam/plugins/<name>/`（包含 `plugin.json` 与导出 `activate(ctx)` 的 `index.mjs`），完整示例见 [`examples/plugins/hello`](examples/plugins/hello)。

可通过 **`⚙ Settings → Plugins`** 或命令行管理插件：

```bash
ateam plugin list
ateam plugin enable <id>
ateam plugin disable <id>
ateam plugin reload
ateam plugin check [id]           # 检查插件更新
ateam plugin update [id]          # 更新插件并自动备份旧版本
ateam plugin rollback <id> [ver]  # 回滚到历史版本
ateam plugin pin <id>             # 锁定当前版本
ateam plugin unpin <id>           # 解除版本锁定
ateam plugin auto-update [off|check|apply]
```

> **安全提示**：本地插件以进程内可信代码方式加载（当前无沙箱隔离），请仅安装来源可信的插件。

### 内置 Web UI（`@ateam/builtin-web-ui`）

TUI 运行期间会自动启动本地 Web UI 服务（默认绑定 `127.0.0.1` 并启用 Bearer Token 认证，支持 SSE 实时推送）。在会话中输入 `/web` 即可获取访问地址，也可通过环境变量自定义：

```bash
ATEAM_WEB_HOST=127.0.0.1
ATEAM_WEB_PORT=0
ATEAM_WEB_TOKEN=change-me
```

---

## 📊 Benchmark 评测

ATeam-TUI 内置非交互无头运行模式（`ateam run`），支持增量 JSONL 轨迹导出（`--trace`）、按题独立隔离（`ephemeral`）、强制共享工作区写入（`--workspace shared`）、完整 `git diff` 补丁捕获（`--diff-out`），并提供 SWE-bench 与 Terminal-Bench 官方 Docker 评测适配脚本（详见 [`benchmarks/README.md`](benchmarks/README.md)）。

### 全量官方 Docker 评测成绩

统一使用 **`planner = worker = reviewer = codex`**（`deepseek-v4.1-flash-1017`），全程关闭联网搜索（`web_search = "disabled"`），SWE-bench 容器内强制零未来 Git 历史（`git rev-list --all --not HEAD == 0`）并屏蔽 GitHub 域名，所有分数均由官方未修改 Docker 判分脚本产出：

<div align="center">
  <img src="assets/benchmark-comparison.png" alt="ATeam-TUI 全量 Benchmark 对比图" width="920" />
</div>

<br />

| 评测基准 | 评测日期 | 评测规模 | 官方 Pass@1 | 通过题数 | 基础设施与零泄露审计 |
|---|---|---|---|---|---|
| **SWE-bench Verified**（`swebench.harness.run_evaluation`） | `2026-12-22` | **500 / 500**（100%） | **78.60%** | **393 / 500** | 0 基础设施报错 · 0 联网搜索 · 0 未来 Git 历史 |
| **Terminal-Bench Core 0.1.1**（`tb run` 官方 Docker `pytest`） | `2026-12-18` | **80 / 80**（100%） | **47.50%** | **38 / 80** | 0 联网搜索 · Easy `8/12` (66.7%) · Medium `21/44` (47.7%) · Hard `9/24` (37.5%) |

<details>
<summary><strong>查看分仓库成绩与主流 Agent 公开榜单明细</strong></summary>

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

#### 主流 Agent 公开榜单参考（不重跑基线，直接引用官方公开数据）

| Agent / 系统 | SWE-bench Verified（500 题） | Terminal-Bench | 数据来源 |
|---|---:|---:|---|
| **ATeam-TUI**（`codex` + `deepseek-v4.1-flash`） | **78.6%** *（393/500）* | **47.5%** *（38/80，Core 0.1.1）* | 本项目全量官方 Docker 实测 |
| **MiniMax Code**（`MiniMax M2.5`） | 80.2% *（`swebench.com` 75.8%）* | — | 官方发布 / `swebench.com` |
| **Claude Code**（`Opus 4.5 / 5.5 / DS-V4.1-Flash`） | 79.2% *（mini-SWE 76.8%）* | 64.8% *（TB 4.1）* · 43.2% *（Core 0.1.1）* · 38.5% *（DS-V4.1-Flash，TB 4.1）* | `swebench.com` / `tbench.ai` |
| **Antigravity CLI**（`Gemini 3 Flash / Gemini 4`） | 78.0% *（`swebench.com` 75.8%）* | 64.5% *（TB 4.1）* | `antigravity.google` / `tbench.ai` |
| **Codex**（`GPT-5.2 Codex / GPT-6.3 Astra`） | 72.8% *（GPT-5.2 Codex）* | 68.2% *（TB 4.1）* | `swebench.com` / `tbench.ai` |
| **GitHub Copilot**（`Copilot Fusion`） | — | 71.2% *（TB 4.1）* | `tbench.ai` |
| **OpenCode**（`Claude Opus` 参考） | — | 51.7% *（TB 2.0）* | 公开 TB 2.0 参考数据 |

</details>

---

## 🛠️ 本地开发与验证

```bash
pnpm typecheck   # TypeScript 类型检查（tsc --noEmit）
pnpm test        # 运行 Vitest 单元、TUI 与集成测试
pnpm build       # 构建 dist/
pnpm check       # 一键执行 typecheck + test + build
```

---

## ⚠️ 当前限制

- ACP v2 目前仍为 Preview 协议，SDK 版本已锁定。
- 每个会话同一时间仅支持一个活跃的 Planner 轮次（但运行中可通过 `Tab` 排队等待、`Enter` 在当前 tool call 结束后中断插话，或使用 `/btw` 与 Worker 直连频道并发交互）。
- 暂不支持 Worker 之间直接通信。
- `runBudgetUSD` 配置字段已预留，尚未强制执行预算上限。
- 尚未内置 Git Worktree 自动合并。
- 实际 Harness 兼容性取决于本地已安装的 CLI 适配器及登录鉴权状态。

---

## 📄 开源协议

[MIT](LICENSE)
