# T-35：豆包 CLI 模型 / 强度参数报错（2.0.9 必修，T-16 回归）

- 状态：修复完成（本地验证通过，未推送、未升版本）
- 基线：`origin/release` `e8d3eac`（2.0.8）
- 环境：Windows 10/11，`doubao 2.38.4`（`%LOCALAPPDATA%\doubao_cli\app\current\doubao.exe`）
- 取证方式：只读实测（`--version` / `model list` / ACP `initialize` + `session/new` + `set_config_option`），
  **全程没有读取或打印任何 API Key / Token / Cookie**。

## 1. 复现结论（一句话）

「豆包 CLI 不接受这次的模型 / 强度参数」有两个真实触发点：

1. **续聊必现**：`session/load` 只返回 `sessionId`，**不带 `configOptions`**；旧代码在
   `resolve_effort` 里遇到「没有 effort 选项」直接返回 `Err`，于是只要用户设置过非空强度，
   **第一条消息之后的每次续聊都会失败**（聊天被错误中断）。
2. **换模型后档位越界**：`session/new` 返回的 effort 是**全局五档**，但每个模型实际支持的档位不同
   （实测 GLM 5.4 只有 low/high/max）。用户给 GLM 5.4 选 `xhigh` 时，
   `session/set_config_option` 返回 `-32602 Invalid params: Unknown configuration`。

旧前端提示还是通用兜底（「到聊天设置里把模型留空…推理强度只选…」），
既没给当前值，也没给可用值，用户无从下手。

## 2. 实测证据

### 2.1 CLI 版本与模型清单

```text
$ doubao --version
doubao 2.38.4
```

```text
$ doubao model list --json        # 1.4s；日志行 [cli-chat] 省略，结果行节选
{"type":"result","subtype":"success","is_error":false,"result":{"type":"model_list","models":[
 {"id":"9","name":"Auto","is_default":false,"efforts":["low","medium","high"],"default_effort":"medium"},
 {"id":"5","name":"Doubao 2.1 Pro","is_default":false,"efforts":["low","medium","high"],"default_effort":"high"},
 {"id":"person-deepseek-v4-1-flash-261017","name":"DeepSeek V4.1 Flash","is_default":true,
  "efforts":["low","medium","high","xhigh","max"],"default_effort":"max"},
 {"id":"person-glm-5-4","name":"GLM 5.4","is_default":false,
  "efforts":["low","high","max"],"default_effort":"high"},
 {"id":"person-qwen4-max","name":"Qwen 4 Max","is_default":false,
  "efforts":["low","high","xhigh"],"default_effort":"high"},
 {"id":"person-kimi-k3-1-pro-261111","name":"Kimi K3.1 Pro","is_default":false,
  "efforts":["low","medium","high","xhigh","max"],"default_effort":"high"}
]}}
```

本机共 18 个可用模型；`DeepSeek V4.1 Flash` 是 CLI 默认（`is_default: true`）。
**每个模型都带自己的 `efforts` 与 `default_effort`**，这是唯一可靠的档位来源。

### 2.2 ACP `session/new` 的 configOptions

```json
{
  "sessionId": "<uuid>",
  "configOptions": [
    {
      "type": "select", "id": "model", "category": "model",
      "currentValue": "person-deepseek-v4-1-flash-261017",
      "options": [
        {"value": "9", "name": "Auto"},
        {"value": "person-glm-5-4", "name": "GLM 5.4"},
        {"value": "person-deepseek-v4-1-flash-261017", "name": "DeepSeek V4.1 Flash"},
        "…共 18 个，含名称与 ID…"
      ]
    },
    {
      "type": "select", "id": "effort", "category": "thought_level",
      "currentValue": "max",
      "options": [
        {"value": "low", "name": "Low"},
        {"value": "medium", "name": "Medium"},
        {"value": "high", "name": "High"},
        {"value": "xhigh", "name": "Extra high"},
        {"value": "max", "name": "Maximum"}
      ]
    }
  ]
}
```

关键点：**effort 的五个档位是会话级全局值，不区分当前模型**。
`session/new` 耗时约 2.4–3.3s（含设备就绪），启动握手预算 20s 足够。

### 2.3 先换模型，再设越界档位 → 原始 CLI 错误

```text
session/set_config_option {configId:"model", value:"person-glm-5-4"}
  → result.configOptions.effort = low / high / max        （CLI 自己收窄了）
session/set_config_option {configId:"effort", value:"xhigh"}
  → {"code":-32602,"message":"Invalid params: Unknown configuration."}
```

`parse_acp_error` 把 `-32602` 翻译成「豆包 CLI 不接受这次的参数：Invalid params: Unknown configuration.」，
前端 `chatGuard` 落到 `CHAT_DOUBAO_ARGUMENTS` 的通用兜底文案。

### 2.4 `session/load` 不带 configOptions（续聊必现的根因）

```text
session/new  → {sessionId, configOptions:[model(18), effort(low…max)]}
session/load → {"sessionId":"d99359c2-4107-499c-94d3-5e3fbfb007c5"}
```

同一会话、同一进程重开后再 `session/load`，返回**只有 sessionId**。
旧 `open_session` 用 `info.resolve_effort("…")` 校验，`option("effort") == None` 时返回：

```text
当前豆包 CLI 会话没有提供推理强度选项（effort）。把聊天设置里的运行强度改为「跟随 CLI」再试。
```

这条 `Err` 让整轮聊天在握手阶段就失败；前端 `chatGuard` 命中 `/推理强度/`，
显示成「豆包 CLI 不接受这次的模型/强度参数」——即 T-35 报障文案。

### 2.5 复现用的真实参数组合

| 场景 | model | effort | 结果 |
| --- | --- | --- | --- |
| 新会话 + 默认模型 | 空 | 空 | 正常（CLI 默认 DeepSeek V4.1 Flash / max） |
| 新会话 + GLM 5.4 + 支持档位 | `person-glm-5-4` | `high` | 正常 |
| 新会话 + GLM 5.4 + 越界档位 | `person-glm-5-4` | `xhigh` | `-32602 Invalid params: Unknown configuration` |
| 续聊（session/load） | 任意 | 任意非空 | 旧代码直接 Err（没有 effort 选项） |
| 已下线模型名 | 例如 `GLM 5.5` | 任意 | 旧代码可能把错误名字直接下发，CLI 报参数错 |

## 3. 修复设计

### 3.1 后端

- 新增 `src-tauri/src/doubao_model_catalog.rs`：解析 `doubao model list --json`
  （id / 名称 / 每模型 `efforts` / `default_effort` / `is_default`），
  3 分钟进程内缓存 + 失败降级（CLI 失败时返回过期快照 + `error`，永不把前端打挂）。
- 新增只读命令 `doubao_model_catalog(forceRefresh?)`，返回 `ModelCatalogView`；
  `doubao model list` 只读、无副作用、不阻塞启动（前端仅在切到豆包后端时调用）。
- `doubao_acp.rs`：
  - `SessionInfo::resolve_model_with(requested, &catalog)`：会话声明优先，其次用
    `model list` 清单校验；**清单也拿不到时不下发未经校验的模型**，返回「跟随 CLI」+
    非阻断提示。模型确实不存在时返回可行动错误（当前值 + 可用模型 + 下一步）。
  - `SessionInfo::resolve_effort_with(requested, model_entry)`：**永不返回 Err**。
    只下发 CLI 明确声明支持的 `value`（会话声明 ∩ 模型 `efforts`）；未声明 / 列表为空 /
    不支持所选档位 → `value=None`（不下发 effort）+ 非阻断提示（当前值 + 可用档位 +
    下一步），聊天继续。
- `doubao_chat.rs` 的 `open_session`：
  - `session/new` 自带 configOptions → 首次会话不额外跑 CLI（避免拖慢首字）；
  - `session/load` / 旧版 CLI 无 configOptions → 复用/调用 `doubao model list` 校验，
    拿不到清单就 model、effort 都不下发，走 CLI 默认并记录降级说明；
  - `set_config_option` 若仍返回 `-32602`：模型回退 CLI 默认、强度回退「跟随 CLI」，
    都只记非阻断提示，不中断聊天；
  - 提示通过 `DoubaoChatReply.notice` 返回，前端写进该条消息的 `toolNote`（非阻断）。

### 3.2 前端

- 新增 `src/petChatDoubaoModels.ts`（纯逻辑 + 共享快照 hook）与
  `src/DoubaoModelPicker.tsx`（可搜索下拉，样式 `DoubaoModelPicker.css`）。
- `LocalChatSettings.tsx`：豆包模型字段从 `<input + datalist>` 换成 `DoubaoModelPicker`；
  显示清单状态与「该模型支持：low / high / max；其他档位自动跟随 CLI」。
  **未触碰 Strata 按钮、未触碰 `local_chat.rs`**（T-33 并行区）。
- `petChatModelControls.tsx`：聊天栏模型 chip 用 CLI 清单里的显示名，
  弹层内用 `DoubaoModelPicker`（compact）+ 强度备注。
- 模型值存 CLI `model id`（旧配置里的显示名仍兼容，后端两者都认）；
  留空 = 「CLI 默认模型」= 跟随 CLI 默认，最稳。
- 清单拉取失败：只保留「CLI 默认模型」选项 + 明确提示「读不到模型列表，已留空走 CLI 默认，
  聊天不受影响」，不再让用户盲填。
- `chatGuard.ts`：`CHAT_DOUBAO_ARGUMENTS` 改为 `rawFirst`，直接展示 Rust 生成的
  「当前值 + 可用值 + 下一步」；老格式（`Invalid params`）也补齐三要素。

### 3.3 兼容与性能

- `doubao_models`（旧命令）保留，避免旧前端/脚本失效。
- 模型清单缓存 3 分钟；聊天链路优先复用缓存，只有续聊/旧版 CLI 才允许拉一次（实测 1.4s，
  仍在 20s 启动预算内）。
- 模型/强度留空完全不触发 `set_config_option`，不改变 CLI 自己的默认。

## 4. 验证

见提交说明与门禁记录；本文件只记录复现证据与设计。
命令与结果：

```text
cargo check --tests                                     （CARGO_TARGET_DIR=F:\temp\maltese-t35-target）
cargo test --test doubao_acp_turn                       （含模型/强度/旧版 CLI/空值四类用例）
cargo test --test doubao_model_catalog                  （清单解析 + 缓存 + 降级）
cargo run --example doubao_acp_selftest                 （Node 假 ACP 集成）
E:\node.js\node.exe --test tests/chat-guard.test.mjs tests/t35-doubao-model-effort.test.mjs
E:\node.js\node.exe --test tests/*.test.mjs             （根仓库全量回归）
npx tsc --noEmit
npm run build
```

结论：四类场景（换模型 / 换强度 / 旧版 CLI 无 configOptions / 空值）全部有回归覆盖；
参数错误文案均含「当前值 + 可用值（列表或无声明说明）+ 下一步」。

## 5. 本机验证记录（2026-12-03）

- `cargo check --tests`（target `F:\temp\maltese-t35-target`）：通过。
- 单测：`cargo test --test doubao_acp_turn` 21 passed；`cargo test --test doubao_model_catalog` 26 passed（含清单解析/缓存/降级）；`cargo run --example doubao_acp_selftest` 10 项全 PASS。
- 整包 `cargo test --lib` 本机报 `0xc0000139`（STATUS_ENTRYPOINT_NOT_FOUND，基线同样问题）；用 `mt.exe` 给测试 exe 注入 comctl32 v6 清单后直接运行，21 passed。
- Node：`chat-guard` + `t35` 31 passed；根仓库全量 350 passed / 0 failed。
- `npx tsc --noEmit` 通过；`npm run build` 通过（`✓ built in 15.76s`，仅 chunk 体积提示）。
- 环境折中（均不影响提交内容）：pnpm 默认 isolated linker 在本机创建目录符号链接报「句柄无效」，改用 `--node-linker=hoisted --no-frozen-lockfile` 安装并把 `pnpm-lock.yaml` 还原；esbuild 清理临时目录报「Access is denied」，把 `TEMP` 指到仓库 `node_modules\.tmp-esbuild` 后构建成功。
