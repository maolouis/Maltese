# T-31 客户端 Rust 转发与普通端隐身（S6–S7）

分支：`maolouis/t31-client-proxy-stealth`（基线 `774c3a2`，工作树
`E:\Maltese\Maltese\t31-client-proxy-stealth`）。

> T-56（2.1.0）已改写本文描述的端点策略与白名单：端点改为 HTTPS-only、生产不再
> 内置公网地址、白名单换成 27 条 T-56 端点。当前行为见
> [t56-relation-pairing.md](t56-relation-pairing.md) 第 5 节；本文保留 T-31 的实现
> 记录，凡与 T-56 冲突处以后者为准。

## 1. 目标与结果

内测公网端点 `http://119.91.31.134:8787` 只保留在 Rust 侧；普通版前端不再出现
「服务端地址」输入框、默认地址或地址报错。Tauri 正式包全部走
`invoke("relation_request", …)` 白名单转发；只有纯浏览器预览在显式配置
`VITE_RELATION_PREVIEW_ENDPOINT` 时才走 `fetch`，生产 `dist` 不含内测 IP。

普通用户看不到端点；插件内仅保留「高级设置（管理员）」入口，输入本机管理员口令
解锁后才显示只读端点与管理操作。口令不存在源码里的固定明文；忘记口令时删除本机
`relation-config.json` 并重启 Maltese 即可恢复首次设置状态。

## 2. Rust 侧

### 2.1 模块与命令

- `src-tauri/src/relation_proxy.rs`：转发、白名单、错误脱敏、配置文件和口令门。
- `src-tauri/src/relation_proxy_tests.rs`：9 组单元测试。
- `src-tauri/src/lib.rs`：`mod relation_proxy;` 与 7 个命令注册。

注册命令：

| 命令 | 用途 |
| --- | --- |
| `relation_request` | 白名单 `/v1/*` 与 `/health` 转发 |
| `relation_admin_status` | 是否已设口令、剩余锁定秒数 |
| `relation_admin_unlock` | 校验口令并签发 15 分钟管理票据 |
| `relation_admin_set_password` | 首次设置或修改口令 |
| `relation_admin_set_endpoint` | 管理票据校验后维护端点 |
| `relation_admin_reset` | 清空口令、保留端点 |
| `relation_admin_lock` | 主动作废管理票据 |

### 2.2 端点收敛

优先级（T-56 起）：本机配置 `endpoint` > 环境变量 `MALTESE_RELATION_ENDPOINT` >
开发开关下的本机回环默认 `http://127.0.0.1:8787`。生产构建没有内置公网地址：
未配置时统一返回 `CONFIG-02`。端点必须是 `https://`；明文 `http://` 只允许
127.0.0.0/8、`::1`、`localhost`，且需要显式设置
`MALTESE_RELATION_ALLOW_INSECURE_LOOPBACK=1`。

配置文件：`%APPDATA%\com.maolouis.maltese\relation-config.json`（由
`paths::legacy_root()` 解析）。结构：

```json
{
  "version": 1,
  "endpoint": "http://119.91.31.134:8787",
  "admin": {
    "algorithm": "sha256-iter-v1",
    "saltHex": "…",
    "hashHex": "…",
    "iterations": 80000
  }
}
```

`endpoint` 必须是 https；明文只允许本机回环 + 开发开关。必须有 host、不能带
userinfo/path/query/fragment，长度不超过 200；保存时去掉末尾 `/`。T-56 起生产
配置示例为 `"endpoint": "https://relations.example.com"`。

### 2.3 白名单与限制

- 仅允许冻结契约端点 + `GET /health`（T-31 为 15 条；T-56 换成 27 条账号/配对/
  关系/拉黑/举报/设备/状态/RTC/提醒端点，旧 `invite|accept` 与 `/v1/admin/reports`
  不在白名单）；方法仅 GET/POST/PUT/DELETE。
- 路径拒绝绝对 URL、`//`、`..`、`.`、`%`、`@`、`:`、`#`、`&`、反斜杠、CRLF、
  空白/控制字符、尾随 `/`、空段、非 UUID 的 `:id`。
- 查询仅允许 `GET /v1/presence/:id` 与 `GET /v1/rtc/sessions/:id/signals` 的
  `since_seq=`，值必须是纯数字。
- 请求体只允许 POST/PUT，≤16 KB；响应 ≤64 KB；路径 ≤200 字节；token 必须是
  64 位 hex。
- `reqwest` 连接超时 10 秒、总超时 20 秒、禁止重定向、禁用系统代理；不新增
  `Cargo.toml` 依赖。

### 2.4 错误脱敏与日志

Rust 返回前端前统一转成 `{ code, message, requestId, retryAfterSeconds }`：

| 错误码 | 含义 |
| --- | --- |
| `NET-01` | 连接失败 |
| `NET-02` | 请求超时 |
| `NET-03` | 重定向/非预期响应 |
| `NET-04` | 响应读取/超限/UTF-8 异常 |
| `BAD-REQ` | 路径/方法/参数非法 |
| `PAYLOAD-TOO-LARGE` | 请求体超限 |
| `CONFIG-01` | 本机配置不可用 |
| `CONFIG-02` | 未配置 https 端点（T-56） |
| `AUTH-01` | 管理员口令错误或票据失效 |

`message` 不含 IP、端口、URL、reqwest URI；`request_id` 是 12 位十六进制。
日志只记录路由模板、状态码、错误码、耗时，不记录 `Authorization`、token、body
或完整 URL。

### 2.5 管理员口令门

- 口令 8–128 字符；盐 16 字节，迭代 80,000 次 SHA-256，常量时间比较。
- 首次使用：`relation_admin_status` 返回未配置，前端进入「设置口令」。
- 连续 5 次错误锁定 30 分钟；解锁票据 15 分钟有效，每次管理操作刷新活动时间。
- 关闭面板或卸载组件立即 `relation_admin_lock`；票据失效后端点字段不渲染。
- 重置方式：
  1. 管理视图内「重置管理员口令」：清空 `admin` 块，保留 `endpoint`；
  2. 删除 `%APPDATA%\com.maolouis.maltese\relation-config.json` 后重启 Maltese：
     完全恢复初始状态，可重新设置口令；
  3. 配置文件是本地普通 JSON，不含明文口令；源码中不存在固定默认口令。

## 3. 前端

- `src/plugins/relation/endpoint.ts`：Tauri 哨兵 `"tauri"`；旧键
  `maltese-relation:base-url` 在模块加载时 `removeItem`，永不写回；浏览器预览只读
  `VITE_RELATION_PREVIEW_ENDPOINT`。
- `src/plugins/relation/api.ts`：保留 15 个 `RelationApi` 方法签名；Tauri 分支走
  `relation_request`，非 Tauri 分支仅在显式 baseUrl 下 `fetch`；错误统一为
  `NET-01` 等固定文案 + `request_id`，不读取 Rust 原始 message。
- `src/plugins/relation/adminGate.ts`：管理员命令封装；非桌面环境返回
  `DESKTOP-01`。
- `src/plugins/relation/AdminSettings.tsx`：首次设置、解锁、只读端点、保存端点、
  测试连接、修改口令、重置口令、手动锁定；15 分钟倒计时与 5 次错误锁定提示。
- `src/plugins/relation/RelationPlugin.tsx`：删除注册页/设置页地址输入与保存；
  「连接设置」改为「高级设置（管理员）」；保留「仅中转（隐藏 P2P 本机 IP）」、
  在线状态与提醒等功能。
- `RemindersPanel.tsx`、`rtc.ts`、`presence.ts`：错误展示改走 `describeError`。
- 未修改 `src/App.tsx`、`src/plugins/PluginWindow.tsx`、`relation-worker/**`。

## 4. 验收实测（2026-12-07）

| 检查 | 结果 |
| --- | --- |
| `npx tsc --noEmit` | 通过，无输出 |
| `node --test tests\*.test.mjs`（Node 26.13.1） | 437 passed / 0 failed |
| `vite build --minify=false` | 通过，`✓ built in 1m 1s` |
| `rg "119\.91\.31\.134\|127\.0\.0\.1:8787\|maltese-relation:base-url\|服务端地址" dist` | 0 命中 |
| `cargo check --tests`（`CARGO_TARGET_DIR=F:\temp\maltese-t31-client-target`） | 编译通过（仅既有 warning） |
| `relation_proxy` 单测 | 9 passed / 0 failed / 523 filtered |
| `git diff --numstat 774c3a2..HEAD -- src/App.tsx src/plugins/PluginWindow.tsx` | 空（净增 0） |

Rust 测试说明：本机整包测试 exe 存在既有
`STATUS_ENTRYPOINT_NOT_FOUND (0xc0000139)` 环境限制；本次用 Windows SDK `mt.exe`
给测试 exe 注入 comctl32 v6 manifest 后直接运行，得到 9 passed。测试代码已由
`cargo check --tests` 与 `cargo test --lib --no-run` 编译验证。

新增 Node 测试 `tests/relation-api.test.mjs` 覆盖：旧键清除、Tauri/非 Tauri 分支、
`NET-01` + `request_id` 脱敏（含 Rust 拒绝对象携带 URL 的场景）、15 方法兼容。

## 5. 文件与行数

| 文件 | 行数 |
| --- | --- |
| `src-tauri/src/relation_proxy.rs` | 886 |
| `src-tauri/src/relation_proxy_tests.rs` | 265 |
| `src/plugins/relation/endpoint.ts` | 43 |
| `src/plugins/relation/api.ts` | 547 |
| `src/plugins/relation/adminGate.ts` | 123 |
| `src/plugins/relation/AdminSettings.tsx` | 430 |
| `src/plugins/relation/RelationPlugin.tsx` | 670 |
| `src/plugins/relation/reminderRuntime.ts` | 291 |
| `tests/relation-api.test.mjs` | 214 |

单文件均 ≤900 行。

## 6. 实测输出（原始摘要）

```text
$ & 'E:\Maltese\node_modules\.bin\tsc.cmd' --noEmit
（无输出）
tsc_exit=0

$ E:\node.js\node.exe --test tests\*.test.mjs
ℹ tests 437
ℹ suites 0
ℹ pass 437
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1843.7156

$ & 'E:\Maltese\node_modules\.bin\vite.cmd' build --minify=false
✓ built in 1m 4s

$ rg -n "119\.91\.31\.134|127\.0\.0\.1:8787|maltese-relation:base-url|服务端地址" dist
（无命中）
rg_exit=1

$ cargo check --tests   # CARGO_TARGET_DIR=F:\temp\maltese-t31-client-target
cargo_check_exit=0
Finished `dev` profile [unoptimized + debuginfo] target(s) in 2.60s

$ cargo test --lib relation_proxy --no-run
cargo_test_norun_exit=0

# 本机测试 exe 注入 comctl32 v6 manifest 后直接运行：
running 9 tests
test relation_proxy::tests::methods_bodies_and_size_limits_are_enforced ... ok
test relation_proxy::tests::fifteen_frozen_endpoints_and_health_are_allowed ... ok
test relation_proxy::tests::ssrf_and_non_whitelisted_paths_are_rejected ... ok
test relation_proxy::tests::error_codes_never_leak_addresses ... ok
test relation_proxy::tests::token_and_header_values_are_constrained ... ok
test relation_proxy::tests::endpoint_normalization_rejects_unsafe_values ... ok
test relation_proxy::tests::ticket_gates_endpoint_and_password_management ... ok
test relation_proxy::tests::password_is_salted_hashed_and_reset_restores_first_run ... ok
test relation_proxy::tests::five_wrong_passwords_lock_the_gate ... ok
test result: ok. 9 passed; 0 failed; 0 ignored; 0 measured; 523 filtered out; finished in 1.10s

$ git diff --numstat 774c3a2..HEAD -- src/App.tsx src/plugins/PluginWindow.tsx
（空）
redline_exit=0
```

