# Agent 四档权限与可审计日志（T-46 / D6）

> 豆包「全部」档需要本轮显式风险确认。
> 设计预研与威胁模型见 `C:\Users\Administrator\.orca\bots\maltese-research\memory\research-t46-agent-permissions.md`（仓库外）。

## 1. 目标与边界

- 按接入 CLI 分别生效：`doubao` 支持严格 / 只读 / 读写 / 全部；`dsh`、`local` 没有工具协议，代码层只支持严格。
- 默认严格，**文件缺失 / 损坏 / 版本未知 / 字段缺失一律 fail-closed 回落到严格**，老用户升级不静默放开工具。
- 门禁是“拦截式”而非 OS 沙箱：它只决定 Agent 的工具请求是否放行，不能替代 Windows 账户权限、Defender 或 CLI 自身沙箱。
- 永久禁止 `bypass_permissions` / `-y`：类型层不提供入口，配置与前端传参都不能扩大。

## 2. 四档语义

| 档位 | 允许 | 明确拒绝 | 运行模式 |
| --- | --- | --- | --- |
| 严格 `strict`（默认） | 无工具 | 全部工具，0ms / 200ms 拦截强杀 | CLI 非 bypass；严格档可 `default`，受限账号仅 `auto` 条件回退 |
| 只读 `read_only` | `read` / `search` / `think`，限工作区 + 授权只读目录 | `edit` / `delete` / `move` / `execute` / `fetch` / `switch_mode` / 未知或 `other` kind；无 `locations` | 必须 `default`；auto-only 账号禁用 |
| 读写 `read_write` | `read` / `search` / `think` / `edit`，限工作区 | 删除 / 移动 / 执行 / 联网 / 模式切换 / 未知；工作区外写入 | 必须 `default`；auto-only 账号禁用 |
| 全部 `all` | 跟随 CLI 自身非 bypass 权限 | 仍拒绝自保护路径；仍写审计 | 优先 `default`，受限账号按能力进 `auto`；永不 `bypass_permissions` / `-y` |

只读 / 读写强制 `default` 的原因：`auto` 由 CLI 自动批准工具，客户端无法逐步确认，不能满足“可审计的逐步放行”。

## 3. 策略文件

路径：`<data_root>\agent-permissions.json`，UTF-8 JSON，camelCase：

```json
{
  "version": 1,
  "defaultTier": "strict",
  "byCli": {
    "doubao": {
      "tier": "read_only",
      "supportedTiers": ["strict", "read_only", "read_write"],
      "workspace": "<data_root>\\doubao-chat",
      "readRoots": ["E:\\Reference\\readonly"],
      "reason": null,
      "updatedAt": "unix:1765000000"
    },
    "dsh": { "tier": "strict", "supportedTiers": ["strict"], "reason": "no_tool_protocol" },
    "local": { "tier": "strict", "supportedTiers": ["strict"], "reason": "no_tools" }
  }
}
```

- `version != 1`、`defaultTier != strict`、缺 `byCli[cli]`、缺 `tier`、`tier` 不在 `supportedTiers`、非严格档缺 `supportedTiers`、`workspace` 被改到默认工作区之外、`readRoots` 非法/敏感/受保护，都回严格并带原因码。
- 写入使用临时文件 + `.bak` + 旧文件改名替换；失败保持旧值。未知 CLI 只 trim + lowercase，不静默映射为 `doubao`；`dsh` / `local` 等非 `doubao` CLI 固定严格，`set_tier` / `set_read_roots` 直接 fail-closed 拒绝。
- `readRoots` 由设置页“授权只读目录”维护；后端逐条 `normalize_path`，拒绝不存在的目录、敏感目录、审计目录、权限文件本身。只读档之外不会因 `readRoots` 扩大写范围。

## 4. 路径与自保护

- 拒绝 `..`、UNC、设备/NT 命名空间路径（`\\?\` / `\\.\` / `\??\` / `\\??\`）、NTFS ADS、`%ENV%` 展开、尾部点/空格、相对路径。
- 盘符相对路径（`C:Windows\win.ini`、`E:sub\a.txt`）按非绝对路径拒绝；`Component::Prefix` 后必须紧跟 `Component::RootDir`。
- 外部 Agent 输入一律不剥离 `\\?\`；仅内部 `canonicalize` 结果在严格匹配 `[A-Za-z]:\` 时规范化，`GLOBALROOT` / `Volume{` / `PIPE` / UNC 绝不剥离。
- 已存在目录用 `canonicalize` 解析 junction / symlink；不存在的目标向上找最近祖先再拼回，防止用不存在的子目录绕过。
- 只读和读写档对工作区外的敏感目录拒绝读取；全部档可读取这些目录。全部档的工具写入和命令路径参数会拦截 `data_root`（工作区除外）、`%LOCALAPPDATA%\doubao_cli`、`%APPDATA%`、`.ssh` / `.aws` / `.azure` / `.config` / `.orca` / `.gnupg`、`SystemRoot`、`Program Files` 和 `ProgramData`。
- data 中除 `doubao-chat` 工作区以外的配置、敏感数据及审计目录，以及系统与凭据目录，禁止工具写入。工具写路径和提供的路径参数会检查自保护目录；命令执行不等价于 OS 沙箱，命令仍可能间接访问受保护目录，用户须自行核对命令风险并在用完后降级。

## 5. 「全部」档确认链路

后端建立带开始时间的确认会话，并验证点击确认且至少 5 秒后签发令牌：

1. 选择「全部」→ 风险清单弹窗（读取/写入任意文件、执行命令、联网、重启后需再确认、`bypass` 永久禁止）。
2. 核对本机任务是否可信。
3. 不接受风险可直接取消。
4. 5 秒倒计时结束后点击「确认启用」，无需输字。
5. 后端签发 60 秒、一次性 `confirmToken`；`apply_tier` 消费 token 后写入策略。
6. 红色常驻提示条 + 一键降级：只要配置档位仍是「全部」（`configuredTier=all`）就常驻，与最后一条消息无关；一键降级只收紧到 `strict`，等待期间按钮锁定，失败时红条保留并就地显示错误。
7. 应用重启后进程内确认状态归零：未再次完成高风险确认前，`runtime_tier` 不让 `all` 静默执行，聊天会先要求确认或降级。
8. 重启后的提示文案：`configuredTier='all'` 但 `effectiveTier!='all'`（本轮未确认，或审计不可写等失效降级）时，红条明确写「全部权限已保存，本轮未确认；请重新完成确认。」并给出「重新确认全部权限」入口，进设置窗口重走第 1–5 步；实际确认完成后才回到「重启后需重新确认」的常规提示。前端行为由 `tests/agent-permission-banner.test.mjs` 锁定。

底层运行始终沿用 CLI 自身非 bypass 模式；仅对 `execute` 放宽超时（总 600s、工具空窗 300s），不放宽权限。

## 6. G1–G3 基线缺口修复

- **G1 迟到回执**：没有前置 `tool_call` 的 `tool_call_update`（`in_progress` / `completed` / `failed`）也过闸门，记 `late_violation` 审计并提示用户；回放阶段只拒绝、不记账。
- **G2 模式越界**：解析 ACP `current_mode_update`（含握手/`session/load` 阶段）；Agent 自行切到超出当前档位的模式时记 `mode_violation`，`session/cancel` + 强杀。
- **G3 摘要脱敏**：用户可见 `ToolCallInfo` 摘要只显示标题与“涉及 N 个路径”，不展示 `rawInput` 或完整用户目录；报错文案同样占位化。

## 7. 审计日志

- 路径：`<data_root>\agent-audit\audit-YYYYMMDD[-N].jsonl`，append-only JSONL。
- 8MB 分片；保留 30 天、总量上限 200MB；`audit-head.json` 记录链头（更新前保留 `audit-head.json.old`）；SHA-256 哈希链（`prev` + 记录内容）用于完整性校验。首分片首条非空记录必须 `prev == ""`，分片内 `seq` 连续。
- 分片轮转只追加当前未满分片或新建空的下一个序号分片，绝不在旧分片尾部续写；写入成功后才推进链头 `seq`。
- 导出文件时间统一 UTC+8；`late_violation` 若未导致拒绝，写入回复 `notice` 并在聊天页以 `warn` 事件展示。
- 记录字段：`v / id / ts / seq / event / backend / cli_id / tier / effective_mode / mode_source / session_id / request_id / tool_call_id / tool_name / kind / locations / path_hash / args_summary / args_hash / decision / reason_code / result / duration_ms / risk_flags / old_tier / new_tier / user_confirm / prev / hash`。
- **绝不落盘**：prompt、回复正文、文件内容、`rawInput` 原文、`sk-*` / Bearer / JWT / `password=` 等 token、完整用户路径。路径用 `<workspace>\...` / `<data>\...` / `<external>\文件名` 占位。
- 自保护：任何档位都不能通过工具写 / 删审计目录或策略文件。
- 失效降级：审计目录不可写时，非严格档本轮强制退回严格并提示；工具请求以 `no_audit` 拒绝。
- 设置页：按档位 / 决策 / 日期筛选，查看完整性校验状态，导出到固定的 `agent-audit\exports` 并打开，二次确认清空。

## 8. 代码位置

| 层 | 文件 |
| --- | --- |
| 工具归一化 / 脱敏 / 占位 / 摘要 | `src-tauri/src/agent_tools.rs` |
| 四档策略、路径安全、确认 token、命令 | `src-tauri/src/agent_permission.rs` |
| 审计 JSONL / 哈希链 / 轮转 / 命令 | `src-tauri/src/agent_audit.rs` |
| 豆包权限类型迁移、`ToolGate` / `DoubaoGate` | `src-tauri/src/doubao_permission.rs` |
| CLI 模式探针、切档 / 授权目录命令 | `src-tauri/src/doubao_permission_probe.rs` |
| ACP 通知接线、G1/G2/G3 | `src-tauri/src/doubao_acp.rs`、`src-tauri/src/doubao_chat.rs`、`src-tauri/src/doubao_chat/run.rs` |
| 前端 API / 设置卡片 / 横幅 / 审计页 | `src/agentPermission.ts`、`src/AgentPermissionSettings.tsx`、`src/AgentPermissionBanner.tsx`、`src/AgentAuditLog.tsx` |

## 9. 命令

- `agent_permission_status(cliId?)`
- `agent_permission_probe(cliId?, force?)`：返回**完整 `AgentPermissionStatus`**（含 `probe`），前端先经 `applyProbeResult` 合并，绝不把 `ProbeSnapshot` 直接 `setStatus`
- `agent_permission_set_tier(cliId, tier, confirmToken?)`
- `agent_permission_set_read_roots(cliId?, paths[])`
- `agent_permission_request_all_confirm()`
- `agent_audit_status()`
- `agent_audit_query(limit?, tier?, decision?, date?)`
- `agent_audit_verify()`
- `agent_audit_export()`
- `agent_audit_clear(confirmed=true)`

事件：`maltese-agent-permissions`、`maltese-agent-effective-mode`。

## 10. 测试与已知限制

- Rust：`agent_permission`（策略 / 路径穿越 / 红队 / 确认 token）、`agent_audit`（脱敏 / 轮转 / 哈希链 / 不可写降级）、`doubao_permission`（四档 gate / fake ACP stdio 契约）、`doubao_acp`（G1/G2/G3、单进程收尾，不含 Job Object）。
- Node：`tests/agent-permission-contract.test.mjs` 检查命令、常量、字段、前端 API 与 i18n 三处同步。
- 状态映射：`status_for` 会把 10 分钟内存缓存里的最近一次探针映射到 `probe`；账号 `availableModes` 非空且不含 `default` 时 `supportedTiers` 收敛为 `["strict"]`，原配置为只读/读写则在有效状态上回落 `strict` 且 `reason=auto_only`。审计目录不可写时同样收敛为 `strict`，`reason=audit_unwritable`，前端据此禁用非严格档。
- 前端守卫：`probeAgentPermission` 返回 `AgentPermissionStatus | AgentProbeView` 联合类型；`applyProbeResult` 只在拿到完整状态时替换，只有快照时仅合并 `probe`，设置页对 `readRoots/supportedTiers/probe` 全部做空值防护并新增 `tests/agent-permission-probe-ui.test.mjs`。
- CLI 分栏：设置页可切换 `doubao` / `dsh` / `local`；`dsh`/`local` 展示为固定严格档并禁用只读/读写，后端仍按 `byCli` 隔离。
- `mode_source_label` 为保留辅助函数；`agent_permission_set_tier` 探针失败时仍允许保存，下一轮聊天运行时 fail-closed 再判定。
- **生产不测试 `bypass`**：探针与单测只在临时数据和 fake ACP server 上验证，不在宿主机真实账号上尝试 `bypass_permissions`。

全部权限的确认仅接受设置窗口发起的请求；电脑操控在生产环境固定关闭。

重启后未再次确认的全部档按严格档判断提权。只有当前设置窗口可修改授权目录或切换到非严格档，扩大授权目录必须先完成审计；未知工具类型默认拒绝。
