# T-15：纯 `orca` CLI 只读监控插件（Wave 1 / D4）

> 2026-12-04 · 分支 `maolouis/t15-plugin-only` · 基线 `main` `0dd418d`
> 范围：只做 CLI 只读监控，以独立插件形态交付；审批云朵气泡、T-34 多气泡串行队列在 Wave 2，
> 本单不耦合。

## 1. 四条刚性边界（Item #76 `e822`）

| 边界 | 落地方式 |
| --- | --- |
| 点击回跳只到工作区/终端级 | `orca worktree activate` + `orca terminal switch`；审批条目只在本插件页高亮，页面固定提示「无法精确跳到 Orca 审批条目」，不做 UI Automation |
| 模型消耗只看额度状态 | 只读 `orca account list --json` 的 `rateLimits`；不读 `orca-codex-usage.json` / `orca-claude-usage.json`，不抓外部网页，不展示 token 数 |
| 独立插件形态 | `App.tsx` 不 import、不渲染 `<OrcaMonitor />`，不占 `agent` 页/tab；只经 `PluginWindow.tsx` 的 `orca-monitor` 分支，由插件中心安装并启用/停用；`src/AgentConsole.tsx` / `.css` 已随 QA 条件 C1 删除（全仓无引用） |
| 纯 CLI | 只用 `std::process::Command` 调 `orca.exe`；不引入 `rusqlite`，不读 `bot-items.sqlite` 或任何 Orca 私有数据库 |

## 2. CLI 命令白名单

只读（`is_allowed_read_args`，参数结构逐 token 精确匹配）：

```text
orca status --json
orca bot list --json
orca bot item list --bot <name> --status needs_you --json
orca bot item show <uid> --json
orca agent list --json
orca worktree ps --json --limit 50
orca terminal list --worktree <id> --json
orca account list --json
```

用户点击才触发（`is_allowed_action_args`）：

```text
orca worktree activate --worktree <id> [--json]
orca terminal switch --terminal term_<handle> [--json]
orca open [--json]
```

写命令（`bot item set`、`terminal send`、`account add` 等）、未知参数、多余 token 一律拒绝；
不拼 shell，Windows 下以 `CREATE_NO_WINDOW` 启动。

## 3. JSON 信封与实测口径

CLI 统一输出 `{"ok": true, "result": ...}` 或 `{"ok": false, "error": {...}}`。

实测（本机 Orca 1.4.288，2026-12-04）：

| 命令 | 关键字段 | 备注 |
| --- | --- | --- |
| `status` | `result.app.running`、`result.runtime.{state,reachable,connectionState,appVersion}`、`result.graph.state` | 判断 `ok` / `not_running` / `runtime_unreachable` / `starting` |
| `bot list` | `result.bots[].name`、`result.unreachable` | 25 个 bot；扫描只针对 `bots[]` |
| `bot item list` | `result.items[]`、`result.counts` | **待审批唯一口径是 `items[]`**；`counts` 实测只有 `canceled` / `done`，完全不读；缺 `items` 字段按失败处理，不能当 0 条 |
| `agent list` | `result.agents[].{orcaSessionId,agent,state,worktreeId,workspace,title,updatedAt}` | 只取 `state = working` 的会话 |
| `worktree ps` | `result.worktrees[].{worktreeId,displayName,repo,branch,path}`、`result.truncated` | `--limit 50`，超出时 `running.truncated = true` |
| `terminal list` | `result.terminals[].{handle,title,connected,writable,worktreeId}`、`result.truncated` | 只收 `term_` 前缀 handle；无终端时 items 为空数组 |
| `account list` | `result.rateLimits.<provider>` | 每个 provider 有 `status`、`error`、`planType`、`session`/`weekly`/`monthly` 窗口（`usedPercent` 为 0–100） |

### 3.1 `rateLimits` 的坑

`rateLimits` 对象里混着非额度键：配置开关（布尔）、目标机器（如 `codexTarget` 对象）、
账号容器（数组）。解析时只保留带 `status` 或 `provider` 字符串的条目，否则会把
`claudeTarget` / `codexTarget` 误当 provider 展示。provider 名优先取条目内的 `provider`，
回退到对象键。

全部 provider 的 `status` 都不是 `ok` 时 `allUnavailable = true`。额度列只渲染
`status === "ok"` 的 provider；unavailable 条目不进入列表，全部不可用时只显示一个简短空态
「暂无可用额度」，不显示 0 token，也不用不可用条目撑长面板。

## 4. 并发、超时与缓存

- 快照总预算 30s：`status`、`bot list`、`agent list`、`worktree ps`、`account list` 五路并发；
  随后按 `bot list` 的全部 bot 做 6 路并发 `bot item list`；再对运行中 Agent 的工作区并发
  拉 `terminal list`（最多 12 个工作区）。
- 单命令超时 9s；stdout 截断 512 KB、stderr 截断 8 KB；超时/非零退出码按失败返回。
- 快照进程内缓存 60s；`orca_snapshot(refresh=true)` 由用户点「刷新」时跳过缓存。
- 单个 bot 失败计入 `failedBots`，返回「部分 bot 不可达 N/M」；全部失败返回
  「全部 bot 不可达 N/N」；`bot list` 本身失败返回「无法读取 bot 清单，待审批数量未知」。
- 日志只打印命令名、耗时、退出码、是否超时；不打印参数值、账号、标题正文或 SDP。

## 5. 模块与行数预算

| 文件 | 角色 | 行数上限 | 实测 |
| --- | --- | --- | --- |
| `src-tauri/src/orca_cli.rs` | CLI 解析、白名单、执行、快照、Tauri 命令 | 700 | 599 |
| `src-tauri/src/orca_cli_data.rs` | 数据结构与纯解析函数（可单测） | 700 | 573 |
| `src-tauri/src/orca_cli/tests.rs` | Rust 单测 | — | 341 |
| `src/plugins/orca-monitor/OrcaMonitor.tsx` | 三栏主页 + 健康态 + toast | 600 | 181 |
| `src/plugins/orca-monitor/OrcaApprovals.tsx` | 待审批列（仅高亮） | 600 | 83 |
| `src/plugins/orca-monitor/OrcaRunning.tsx` | 运行中列（回工作区/终端） | 600 | 84 |
| `src/plugins/orca-monitor/OrcaUsage.tsx` | 额度列（只读 rateLimits，仅 ok 项） | 600 | 78 |
| `src/plugins/orca-monitor/orcaClient.ts` | invoke、归一化、展示文案 | 600 | 343 |
| `src/plugins/orca-monitor/useOrcaSnapshot.ts` | 轮询/可见性/错误保留 | 600 | 104 |
| `src/plugins/orca-monitor/types.ts` | camelCase 类型 | 600 | 96 |
| `src/plugins/orca-monitor/OrcaMonitor.css` | 窄面板三栏/换行 | 600 | 389 |
| `src/plugins/orca-monitor/plugin.json` | `ui: "host"`、`readOnly` | — | 1 |

宿主动线：`PluginWindow.tsx` 的 `renderBuiltin` 增加 `"orca-monitor"` 分支；
`examples/plugins/orca-monitor/plugin.json` 与源码清单一致；`scripts/pack-plugins.ps1`
产出 `dist-plugins/orca-monitor.zip`。

## 6. 空态 / 错误态矩阵

| 场景 | UI |
| --- | --- |
| CLI 不存在 | 标题「未检测到 Orca CLI」，提示设置 `ORCA_CLI` 或安装 Orca |
| Orca 未运行 / 运行时不可达 | 横幅 + 「启动 Orca」按钮（调用 `orca_open`） |
| 快照超时/异常 | 保留上次快照，顶部「更新失败 HH:MM」+ 重试 |
| 部分 bot 不可达 | 待审批列显示「部分 bot 不可达 N/M；待审批数量可能不完整」 |
| 0 条待审批 | 「暂无待审批」+ 已扫描 bot 数 |
| 账号额度无 `status===ok` | 简短空态「暂无可用额度」；不可用条目折叠/隐藏 |
| 终端无 handle | 打开工作区，toast「该对话无终端可切，已打开工作区」 |
| 页面不可见 | `document.hidden` 时不轮询，可见时立即补一次 |

## 7. 测试与门禁

- Rust：白名单（读/动作）、拒绝写命令、信封解析、`needs_you` 只读 `items[]`、
  部分 bot 失败不归零、`rateLimits` 不可用映射与配置键过滤、缺 CLI/超时降级、
  真实 CLI 快照（`#[ignore]`，本机在线时手跑）。
- 前端：`normalizeSnapshot`、空态/错误态文案、`useOrcaSnapshot` 失败保留上次快照、
  可见性轮询、点击只发白名单 invoke、额度只保留 `status===ok`、停用插件拦截打开入口、
  `App.tsx` 不引用 OrcaMonitor 且行数不增长、模块行数预算、清单一致。
- 命令（均在 `F:\temp\maltese-t15-cli-target` / `F:\temp\maltese-t15-cli-cache` 下执行）：
  `cargo check --tests`、`cargo test --lib`（Windows 0xc0000139 时用 `cargo test --no-run`
  + `mt.exe` 注入 comctl32 v6 清单直跑）、`node --test tests`、`tsc --noEmit`、`npm run build`。

## 8. 构建拆分说明

`vite.config.ts` 增加了 `manualChunks`：把 `node_modules` 按包、其余 `src` 归入
`app-features`，让单个 chunk 保持在 1 MB 以下。原因是本机文件防护会拦截 esbuild 处理
大于 1 MB 的 chunk 时对临时文件的删除（Windows `Access is denied`），拆分后 `npm run build`
可稳定通过，同时改善桌面端缓存命中。

## 9. 明确不做

- 不自动切窗、不自动审批；所有 `activate/switch/open` 只由用户点击触发。
- 不展示 token 数量、不读本地用量 JSON、不读 Orca 数据库。
- 不做审批条目的精确跳转（Wave 2 再做气泡/队列对接）。
- 不改版本号、不 push、不打 Release。

## 10. 2026-12-04 返工：纯插件形态 + 额度只显示可用

- `App.tsx` 删除 `OrcaMonitor` import、`agent` 页类型/顶部 tab/方向键顺序/事件白名单/直接渲染；Agent 页入口不再存在。
- 插件只经 `PluginWindow.tsx` 的 `orca-monitor` 宿主分支渲染；插件中心停用后「打开」按钮禁用且 `openPlugin` 拦截。
- `OrcaUsage` 只列出 `status === "ok"` 的 provider；unavailable 条目不渲染，全部不可用时只保留「暂无可用额度」简短空态。
- 自测：`node --experimental-strip-types --test tests` 385/385、`tsc --noEmit` 0、`vite build` 通过；`pack-plugins.ps1` 产出 `orca-monitor.zip`（仅 `plugin.json`，宿主渲染）。
