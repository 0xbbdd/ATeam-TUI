# ATeam 插件架构、P0 内核与 P1 宿主接入

> 状态：P0 contribution registry、P1 trusted local loader 及版本管理/自动更新机制已落地。
> 代码：`src/plugins/types.ts`、`src/plugins/semver.ts`、`src/plugins/registry.ts`、`src/plugins/loader.ts`、`src/plugins/updater.ts`、`src/plugins/host.ts`。
> 测试：`tests/unit/plugins.test.ts`、`tests/unit/plugins-host.test.ts`、`tests/unit/plugins-versioning.test.ts`、`tests/unit/cli-plugins.test.ts`。
> 当前已接入 CLI 生命周期、TUI panel/command/goal-hook 消费，以及 runtime harness/tool 消费；内置 `@ateam/builtin-web-ui` 通过 `tui/ready` hook 暴露 HTTP/SSE 接口。P2 profile/patch 与 P3 sandbox 尚未实现。

## 1. 结论

ATeam **可以借鉴 DeepSeek Harness 的“贡献点 + 可逆 effect + 类型化事件 + capability seam”思想**，但不应在 P0 直接引入完整 Cordis 容器、动态模块装载、profile patch 解释器或沙箱。

推荐路线：

1. **P0：in-process typed contribution registry**（已完成）。
2. **P1：manifest + dynamic import**，只装载 `$ATEAM_HOME/plugins` 中由用户明确放置的本地插件（已完成）。
3. **P2：profile / bundle / patch composition**，支持不同 ATeam 运行形态的确定性组合。
4. **P3：sandbox / permissions**，只有到这一阶段才考虑执行不完全可信的第三方代码。

“万物皆可插件”的可落地边界应是：

> **稳定的贡献点皆可插件化；核心不变量、权限裁决和生命周期所有权不可被插件绕过。**

可以插件化的是 UI 面板、工具、命令、事件 hook、ACP harness、会话/文件/终端能力适配器。不能仅靠插件来保证的是 ACP 协议正确性、权限策略、工作区隔离、文件授权、终端所有权、会话持久化一致性和插件自身的安全隔离。

---

## 2. DeepSeek Harness 的实际架构

### 2.1 Cordis context、service 与 plugin tree

- `vendor/cordis/src/context.ts`：`Context` 是 service 容器和插件作用域。普通属性读取经过 service resolver；`extend()`、`isolate()`、`intercept()` 创建子上下文，不修改父上下文。
- `vendor/cordis/src/service.ts`：`Service` 构造时通过 `ctx.reflect.provide(name, ...)` 注册为稳定的 `ctx.<name>` 能力，随 owning fiber 卸载。
- `vendor/cordis/src/fiber.ts`：每个插件运行在 fiber 中；fiber 拥有自己的 effect 列表、状态和父子关系。插件重载或卸载时，由 fiber 统一回收。
- `vendor/cordis/src/registry.ts`：`RegistryService` 跟踪 plugin runtime/fiber，`ctx.plugin()` 和 `ctx.inject()` 把插件启动、依赖可用性和重载纳入同一条生命周期。

真实例子：

- `packages/core/tools/src/index.ts` 中 `ToolsService extends Service`，并通过 module augmentation 把 `tools` 挂到 `Context`。
- `packages/terminal/terminal/src/index.ts` 中 `TerminalSessionService extends Service`，负责 PTY backend 注册、会话所有权和清理。
- `packages/terminal/terminal-panel/src/index.ts` 通过 `inject = ['terminals', 'terminalController', 'sandboxPolicy', 'tools', 'systemPrompt']` 组合已有 service，而不是直接依赖具体实现。

ATeam 当前没有这层容器。`src/tui/app.tsx` 仍以固定 tab 和组件树组织 UI，`src/runtime.ts` 固定装配 orchestrator、ACP harness 和 workspace，`src/adapters/registry.ts` 固定 harness 列表。因此 P0 不需要复制 Cordis，只需要先建立最小贡献注册与生命周期事务。

### 2.2 Typed events

- `vendor/cordis/src/events.ts` 定义 `emit`、`parallel`、`serial`、`bail`、`waterfall` 五种分发方式；`waterfall` 是 around-middleware，listener 收到 `next`，可继续、包装或短路。
- `packages/core/tools/src/events.ts` 用 `declare module '@deepseek-ai/cordis' { interface Events { ... } }` 声明 `tools/pre-execute`、`tools/execute`、`tools/post-execute` 等事件及其 dispatch mode。
- `packages/interaction/commands/src/types.ts` 同样通过 module augmentation 声明 `commands/change`，并定义 durable command event payload。
- 事件名、参数和 mode 是公开契约，不只是字符串约定。

ATeam 目前只有 `src/protocol/events.ts` 中的 `OrchestratorEvent` TypeScript union，适合内部事件流，但没有插件可声明的 typed hook 表。P0 因此只提供最小的 hook registration 与顺序/waterfall 执行，不宣称已经具备 Cordis 级别的全局 typed event 系统。

### 2.3 Reversible effects

`vendor/cordis/src/fiber.ts` 中 `ctx.effect()` 的关键语义是：

- effect body 立即执行并返回 disposer；
- disposer 在所属 fiber 卸载时按**逆序**执行；
- 重复调用 disposer 是 no-op；
- 异步 disposer 会被等待；
- 每个注册项都应由 effect 或等价 helper 拥有。

DeepSeek Harness 的 tool、command、UI slot、terminal backend 等注册都遵循这个模式。例如：

- `packages/core/tools/src/index.ts` 的 `register(tool)` 通过 `ctx.effect` 插入并按注册归属卸载。
- `packages/interaction/commands/src/index.ts` 的 `register(definition)` 返回移除命令的 disposer。
- `packages/client/ui-session-panel/src/client/index.ts` 通过 `ctx.slots.inject()` 和 `ctx.effect()` 注册 header、aside、panel section 等 UI 贡献。

P0 的 `PluginContext.register()` 和 `onDispose()` 直接采用这一原则，但范围更小：只管理当前插件自己的贡献和 cleanup，不实现通用 service graph。

### 2.4 Profiles、bundles 与 patches

- `packages/boot/app-boot/src/profile.ts` 定义 profile 的发现和组合：profile 目录下 `package.json` 的 `dsh.profile.bundles` 给出有序 bundle 列表，`cordis.patch.yml` 是用户 patch 层；组合顺序是 bundle patches → profile patch → launcher overlays。
- `packages/bundle/base/package.json` 通过 `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }` 声明 bundle 的 patch 文件。
- `packages/bundle/base/cordis.patch.yml` 以空配置根为起点插入核心 rows。
- `packages/bundle/web-app/package.json` 的 patch 是多个文件的有序数组，`packages/bundle/web-app/cordis.patch.yml` 在其上增加 Web 专属 rows。
- `packages/boot/plugin-manager/src/patch.ts` 以 entry id 定位并修改 enable/disable，且刻意保留注释、处理 patch 优先级和有效配置比较。

这说明 DeepSeek Harness 的“万物皆可插件”不是“任意代码互相 import”，而是：

1. 每个运行形态由 profile 选择 bundle；
2. bundle 贡献有序 patch；
3. patch 通过稳定 row id 覆盖/插入/禁用；
4. 最终形成一棵可审计、可重放的插件树；
5. 上层可以覆盖下层，但覆盖规则是显式且确定性的。

ATeam 在 P1 之前不应引入 `!!js` 表达式 patch。那会把“配置组合”变成“配置执行”，在 ATeam 的 TUI 场景中收益低、风险高。

### 2.5 Capability seams

`docs/capability-seams.md` 把 service 分类为核心 spine、可替换 capability seam、bundle/composition point 或 standalone service。典型 seam 包括：

- `ctx.tools`：工具注册与选择；
- `ctx.terminals`：PTY backend 和会话；
- `ctx.sandbox` / `ctx.sandboxPolicy`：沙箱策略；
- `ctx.approval` / `ctx.permissionPresets`：审批与权限；
- `ctx.fs` / `ctx.workspaceFiles`：文件能力；
- `ctx.agentLoop` / `ctx.subagent*`：agent 执行与 subagent provider。

ATeam 应采用同样思路：先定义稳定 seam，再允许插件贡献实现；而不是让插件任意访问全局对象。

### 2.6 安全事实

`packages/boot/plugin-manager/README.md` 明确说明：安装的 Host 代码在进程内执行，位于 workspace sandbox 之外。也就是说，DeepSeek Harness 的 profile/plugin 管理解决的是组合与分发，不等于第三方代码沙箱。

ATeam P0 必须延续这个事实并说得更明确：**P0 只接受受信任的 in-process 插件，不做动态 import，不执行 manifest 中的代码，更不把 in-process 当成安全边界。**

---

## 3. ATeam 贡献点映射

| ATeam 需求 | P0 贡献点 | 后续能力 seam |
|---|---|---|
| 左侧会话浏览窗口 | `panel`，`location: "left"` | host 提供会话查询/订阅 service；插件只声明面板与命令 |
| 右侧文件查看/编辑窗口 | `panel`，`location: "right"` | typed file service：read/write、diff、watch、workspace root 校验 |
| 下方终端窗口 | `panel`，`location: "bottom"` | typed terminal/PTY seam：owner、session、attach、cleanup |
| 工具扩展 | `tool` | tool executor、schema 校验、审批与 workspace 限制 |
| ACP harness | `harness` | host 校验 descriptor、ACP v1/v2 能力和进程生命周期 |
| 人类命令 | `command` | command dispatcher、参数解析、输入记录和 UI 结果 |
| 事件 hook | `hook` | typed event catalog、payload schema、顺序/waterfall 策略 |
| UI 外壳扩展 | `panel` | slot registry、焦点/布局/快捷键和 Ink 渲染适配 |

P0 刻意不为 session/file/terminal 增加新的 contribution kind。理由如下：

- 它们首先是**能力**，不是单纯的注册数据；
- 没有稳定的 service 接口时增加 kind，只会把未定义的权限和生命周期固化进公共 API；
- P0 可以先用 `panel + command + tool + hook` 描述 UI 和操作，P1/P2 再引入明确的 `sessionProvider`、`fileProvider`、`terminalProvider` 等 seam。

---

## 4. 可借鉴与不应照搬

### 4.1 可借鉴

1. **稳定 id + typed contribution map**：贡献按 kind 和 id 查询，避免字符串散落。
2. **插件所有权**：每个 contribution 属于一个插件，插件卸载时自动回收。
3. **可逆 effect**：注册即产生 disposer，按逆序卸载，激活失败立即回滚。
4. **typed dispatch mode**：至少区分顺序 hook 和 waterfall middleware。
5. **capability seam**：工具、文件、终端、会话、沙箱、审批通过稳定接口组合。
6. **profile/bundle/patch 分层**：不同 ATeam 形态（TUI、headless、ACP）可由确定性配置组装。
7. **诊断和测试优先**：重复 id、版本不兼容、失败回滚、异步清理都应成为明确错误和单元测试。

### 4.2 不应照搬

1. **完整 Cordis DI/container/fiber 机制**：ATeam 目前是单一 Ink 应用，直接搬运会显著增加复杂度。
2. **任意 service 替换**：文件授权、终端所有权、权限裁决和会话一致性不能被普通插件无约束覆盖。
3. **P0 动态 import**：这会把 manifest 解析变成代码执行入口。
4. **配置里的任意 JS 表达式**：`!!js` 一类机制对 ATeam 不是必要能力，违反最小权限。
5. **把“能注册 UI”理解为“能控制一切”**：面板、命令和 hook 都可能读取用户数据，安全模型不能只看是否渲染在 TUI 内。
6. **in-process 插件即安全插件**：同进程插件可读环境变量、文件、网络，甚至修改全局对象。
7. **未经 proof 的 HMR/uninstall**：只有所有外部副作用都有补偿逻辑后，才应开启运行时热插拔。

---

## 5. 分阶段路线

### P0：in-process typed contribution registry（已完成）

实现范围：

- `PluginManifest`：`id`、`version`、`apiVersion`；
- `PLUGIN_API_VERSION = 1`，P0 只接受完全相等的 API 版本；
- `activate(ctx)` 返回 `void`、disposer 函数或 `{ dispose() }`；
- `ctx.register()` 注册 `panel/tool/command/hook/harness`；
- `registry.list()` 与 `registry.list(kind)` 按注册顺序读取；
- `registry.get(kind, id)` 精确查询；
- plugin id 全局唯一；contribution id 在同一 kind 内唯一；
- 激活异常时逆序回滚已注册贡献和 cleanup；
- plugin disposer 与 contribution 逆序卸载，重复调用幂等；
- registry 整体卸载按插件激活逆序执行；
- hook 支持 `order`、注册顺序稳定排序、sequential 执行和可选 waterfall；
- 无动态 import、无第三方依赖、无不可信代码执行。

P0 的信任模型是：**插件代码已经在 ATeam 进程内，且由 ATeam 自己打包或明确信任。**

### P1：manifest + dynamic import

目标是允许 out-of-tree 插件包，但仍是受信任代码：

- 定义 npm 包内 manifest，例如 `package.json` 的 `ateam` 字段；
- manifest 声明 `apiVersion`、入口模块、贡献清单、ATEAM peer version、权限请求；
- host 先解析/验证 manifest，再做 allowlist 检查，最后才 `import()`；
- 只从显式配置的插件目录或已安装依赖加载，不扫描当前项目的任意文件；
- 加载器必须拒绝路径穿越、非绝对解析结果和不匹配的 API；
- activation 仍使用 P0 的 transaction：任何 import/activate 失败都不留下贡献；
- 动态 import 不是沙箱；P1 仍需明确“仅受信任插件”。

### P2：profile / bundle / patch composition

目标是让不同运行形态共享一套贡献：

- profile 选择 bundle 顺序，例如 `tui`、`headless`、`acp`；
- bundle 声明贡献 patch，例如插入、覆盖、禁用某个稳定 id；
- 自定义 layer 覆盖 bundle layer，但保持确定性优先级；
- 支持 `disabled`、`insert`、按 id 的完整 config 替换；
- 配置快照可 dump，测试可比较 effective composition；
- 不引入任意 JS 表达式；若确实需要动态逻辑，必须作为显式、受审查的插件代码；
- HMR 只能建立在 P0/P2 的可逆 effect 和 profile 重放能力上。

建议 ATeam 的 profile 层只决定“装配”，不直接决定安全策略。安全策略仍由 host 的 approval/sandbox seam 裁决。

### P3：sandbox / permissions

目标是执行不完全可信插件：

- 插件从 worker/child process 或独立宿主运行，通过 RPC 调用受限主机能力；
- manifest 请求 capability，例如 `session.read`、`session.write`、`fs.read`、`fs.write`、`terminal.create`、`process.spawn`、`network`；
- 用户/组织策略授予 capability，运行时可随时撤销；
- 文件能力绑定 workspace root，终端能力绑定 owner 和生命周期，网络和进程能力默认关闭；
- 设置 CPU、内存、输出、超时和进程组清理限制；
- 插件崩溃不能拖垮 TUI；host 必须能 kill、超时和回收；
- 任何权限提升、外部路径访问或终端输入都需要明确审批；
- 沙箱测试应覆盖逃逸、路径穿越、超时、残留进程和卸载补偿。

---

## 6. 版本兼容

P0 规则：

- `apiVersion` 必须与 `PLUGIN_API_VERSION` 完全相等；
- `version` 仅用于展示和诊断，不参与依赖解析；
- manifest 在调用 `activate()` 前验证；不兼容插件不会产生任何贡献；
- contribution 的 TypeScript 类型是编译期约束，host 仍应在后续阶段增加运行时 shape 校验。

P1/P2 应增加：

- host 与插件的 semver 兼容范围；
- contribution payload 和 event payload 的 schema version；
- deprecated API 的迁出窗口；
- effective profile/plugin lock snapshot，确保同一配置可重放；
- 插件升级前先做 manifest 与 peer 依赖 preflight；
- 跨版本时禁止依赖“旧记忆”或隐式字段推断，必须读取当前磁盘代码和当前 manifest。

---

## 7. 安全边界

P0 明确不是安全沙箱：

- 插件可直接读取 `process.env`、文件系统、网络和终端；
- 插件可修改全局对象或第三方库状态；
- UID、宿主进程和 ATeam 主进程共享故障域；
- 一个恶意 hook 可能延迟或阻塞事件处理；
- 一个面板或命令可能泄露会话内容。

因此：

- P0 只加载 ATeam 源码内或构建时明确打入的插件；
- 不根据项目文件、用户输入或远程 registry 自动 import；
- 不在 manifest 中支持 `eval`、函数字符串或 shell 片段；
- 后续所有外部插件能力都必须经过 host capability seam；
- 权限策略和文件/终端授权属于不可绕过的 host 不变量；
- “可卸载”不等于“安全”；“in-process”也不等于“可信”。

---

## 8. 卸载可逆性

P0 的卸载模型：

- 每次 `ctx.register()` 和 `ctx.onDispose()` 都返回幂等 disposer；
- `activate()` 返回的 teardown 作为最后一个 effect 加入；
- 插件卸载时按 effect 逆序执行：返回 teardown → 后注册贡献 → 先注册贡献；
- 激活失败时执行同一套逆序回滚；
- plugin/registry 整体卸载分别按激活逆序执行；
- cleanup 抛错时仍继续执行其余 cleanup，最终以 `AggregateError` 汇总。

插件作者必须遵守：

- 订阅必须返回或注册 unsubscribe；
- timer、listener、process、PTY、watcher、stream 都必须绑定 disposer；
- 文件写入、命令副作用和外部服务变更需要显式补偿或标记为不可逆；
- 不得以 monkey patch 方式修改 host，除非通过未来的受控 seam；
- 卸载后再通过旧 context 注册应失败，而不是静默写入已销毁状态。

---

## 9. 测试策略

P0 单元测试位于 `tests/unit/plugins.test.ts`，覆盖：

- 五类 contribution 的注册、按 kind 查询和 list；
- 重复 plugin id 拒止；
- 同 kind 重复 contribution id 拒止；
- 激活失败后的逆序回滚；
- cleanup/dispose 逆序、异步 cleanup 等待和幂等；
- hook 的 order/注册顺序；
- waterfall 的 `next()` 链和短路；
- API version preflight。

后续测试层次：

1. **类型测试**：`pnpm typecheck` 保证 manifest、kind 和 handler 形状。
2. **registry contract tests**：每个 contribution kind 的注册、查询、重复、失败和卸载。
3. **生命周期故障注入**：同步/异步 dispose 抛错、重复 dispose、activation 中途失败、registry dispose。
4. **TUI 集成**：使用现有 Ink 测试方式（参见 `tests/tui/app.test.tsx`）验证面板开启/关闭不泄漏 listener。
5. **ACP 集成**：使用 `src/testing/fake-acp-agent.ts` 和 `src/testing/fake-acp-v2-agent.ts` 验证 harness contribution。
6. **P2 composition 测试**：profile/bundle/patch 的优先级、disable、insert、effective dump。
7. **P3 sandbox 测试**：路径穿越、权限拒绝、超时、进程组清理、RPC 断连和插件崩溃。

---

## 10. P0 API 摘要

```ts
import {
  PLUGIN_API_VERSION,
  PluginRegistry,
  type Plugin
} from "./plugins/index.js";

const plugin: Plugin = {
  manifest: {
    id: "@ateam/example",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION
  },
  activate(ctx) {
    ctx.register({
      kind: "command",
      id: "example.open",
      name: "example",
      description: "Run the example plugin",
      execute: () => "ok"
    });

    return () => {
      // Optional teardown after contributions are removed.
    };
  }
};

const registry = new PluginRegistry();
const activated = await registry.activate(plugin);
await activated.dispose();
```

约束：

- `list()` 返回注册顺序；`list(kind)` 只看对应 kind；
- hook 执行按 `order` 升序，再按注册顺序；
- sequential hook 返回新值可替换当前值，返回 `void` 表示只观察；
- waterfall hook 调用 `next()` 进入下一层，不调用即短路；
- plugin id 全局唯一，contribution id 仅在 kind 内唯一；
- P0 没有动态 import、service replacement、profile loader 或 sandbox。

P0 的目标不是一次性实现 DeepSeek Harness 全量插件系统，而是先把 ATeam 最需要、最容易失控的部分——**贡献注册、类型边界、失败回滚和卸载可逆性**——做成可测试、可逐步扩展的内核。


---

## 11. P1 当前使用方式

插件目录：

```text
$ATEAM_HOME/plugins/<name>/
  plugin.json
  index.mjs
```

`plugin.json`：

```json
{
  "id": "@local/example",
  "version": "1.0.0",
  "apiVersion": 1,
  "main": "./index.mjs",
  "ateamVersion": "^0.6.0",
  "dependencies": {
    "@local/shared": "^1.0.0"
  },
  "source": {
    "type": "manifest",
    "url": "https://example.com/plugins/example/release.json"
  }
}
```

`source` 支持三种可选更新源：
- `local`：`{ "type": "local", "path": "../source-dir" }`（本地目录同步）
- `git`：`{ "type": "git", "url"?: "...", "branch"?: "main" }`（基于 `git fetch` 与 `FETCH_HEAD` 更新）
- `manifest`：`{ "type": "manifest", "url": "https://... 或 file://..." }`（拉取发行 manifest 及文件，支持按文件 SHA-256 校验）

`index.mjs` 导出：

```js
export function activate(ctx) {
  ctx.register({
    kind: "command",
    id: "hello",
    name: "hello-plugin",
    description: "Example command",
    execute: () => "hello"
  });
}
```

管理命令：

```bash
ateam plugin list
ateam plugin disable <id>
ateam plugin enable <id>
ateam plugin reload
ateam plugin check
ateam plugin update [id] [--force]
ateam plugin rollback <id>
ateam plugin pin <id> [version]
ateam plugin unpin <id>
ateam plugin auto-update [on|off|status] [--interval <minutes>] [--apply|--notify-only]
```

版本管理与自动更新机制：

- **SemVer 兼容与依赖拓扑**：`PluginHost` 在激活前校验 `version`、`apiVersion`、`ateamVersion` 与 `dependencies` 范围，检测循环依赖，并按依赖优先拓扑顺序激活插件。
- **事务化更新与回滚**：更新先在 `$ATEAM_HOME/plugins/.staging` 中校验 manifest、SHA-256（如提供）并执行 smoke `import()`，通过后再将旧版本备份至 `$ATEAM_HOME/plugins/.backups` 并原子替换；失败自动恢复，支持 `rollback` 回退。
- **版本锁定与自动更新**：启用状态、版本锁定（`pinned`）、检查/备份记录（`records`）与自动更新策略（`autoUpdate`）均保存在 `$ATEAM_HOME/plugins/plugins.json`。自动更新默认关闭，开启后支持 `notify-only` 或 `auto-apply` 模式，并在 TUI `Plugins` tab 与内置 Web UI 中均可管理。
动态 import 仍运行在 ATeam 主进程内，不是安全沙箱。


---

## 12. 内置 Web UI 插件

`@ateam/builtin-web-ui` 是随 ATeam 激活的 builtin plugin。它注册：

- `hook:tui/ready`：启动本地 HTTP/SSE 服务
- `hook:tui/stopping`：停止服务
- `command:web`：返回当前 Web UI URL
- `panel:web-ui-panel`：显示 Web UI 地址

配置：

```bash
ATEAM_WEB_HOST=127.0.0.1
ATEAM_WEB_PORT=0
ATEAM_WEB_TOKEN=change-me
```

安全边界：

- 默认只监听 loopback
- 必须携带 Bearer token 或 URL token
- TUI 退出时关闭服务
- 仍与 ATeam 主进程共享权限和故障域，不是独立沙箱
