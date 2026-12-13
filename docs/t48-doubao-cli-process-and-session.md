# T-48 豆包 CLI「用不了」：进程回收范围与旧会话自愈（2.0.11）

老板反馈：电脑上正在跑的豆包 CLI 突然用不了、Maltese 聊天永久报错。排查结论是
**2.0.10 新合入的进程树回收把自己人打死了**，外加一条 `-32602` 没进可恢复白名单。

## 根因

豆包 CLI 2.38.4 一个登录会话只有一个共享守护进程 `doubao.exe --type=service`：第一个
`acp serve` 拉起它，后续所有运行时共享同一个（实测 6 个 acp 运行时 / 1 个 service）。

2.0.10 的 `doubao_acp.rs` 做了两件「保险」：

1. `attach_kill_on_close_job`：`CreateJobObjectW` + `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
   + `AssignProcessToJobObject`，把 `acp serve` 塞进 Job；句柄一关（含进程异常退出）
   整棵 Job 一起收掉。
2. `taskkill /T /F /PID`：超时/取消时按进程树杀。

子进程会继承 Job，`/T` 也覆盖子进程树 —— 于是共享的 `--type=service` 被一起打死，
全机所有豆包 CLI 运行时报：

```
auth_unavailable: 运行时与共享服务断开连接，任务已停止。请重试
```

Maltese 侧同时留下 `-32602 Invalid params: … session … belongs to a different working
directory`（工作目录大小写不一致触发严格比较），这条不在 `looks_like_missing_session()`
白名单里，直接 `Fatal` 抛给 UI，聊天永久不可用，只能重启桌宠。

## 修复

### P0-1 进程回收只作用于直接子进程

- 删掉 Job Object 全套（`CreateJobObjectW` / `KILL_ON_JOB_CLOSE` /
  `AssignProcessToJobObject` / `TerminateJobObject` / `JobHandle`），`Cargo.toml` 去掉
  `Win32_System_JobObjects` feature。
- `taskkill` 参数改为 `["/F", "/PID", <pid>]`，**去掉 `/T`**；保留
  `SystemRoot\System32\taskkill.exe` 绝对路径、`Stdio::null()` 与
  `CREATE_NO_WINDOW 0x0800_0000`（避免 GUI 下闪黑窗）。
- 优雅收尾优先：`Drop` 先关 stdin；子进程已退出（`try_wait` 有值）就不再 taskkill。
- `taskkill_child` 入口自身也有 `try_wait` 幂等守卫；`finish_reply` 观察到子进程已退出时跳过 `kill()`，`initialize` 发送失败分支不再重复 `kill()`（交给 `AcpRun`/`AcpClient` 的 Drop 收口）。
- 实现只有一份：`doubao_acp::taskkill_child`（`pub(crate)`），
  `doubao_chat::kill_child_process` 只做委托，不再各自维护参数。
- 单测 `drop_kills_only_direct_child_and_spares_grandchild`：父进程（直接子进程）
  里再拉一个替身「共享守护进程」，`Drop` 后断言父进程必死、孙进程必须存活。

### P0-2 `session/load` 遇 `-32602` 自愈回退

- 新增 `doubao_chat/recovery.rs`：`load_session_recoverable()` = 旧的
  `looks_like_missing_session()` **或**（`code == -32602` 且不是权限模式问题）。
- 只在 `session/load` 分支生效：命中即丢弃失效 `sessionId`，改发 `session/new` 重试一次，
  并给用户一条非阻断提示 `STALE_SESSION_RESET_NOTICE`（明确说上下文从这一轮重新开始）。
- **不吞** `session/new` 与 `session/prompt` 的 `-32602`（参数/权限模式报错必须照旧上抛）；
  权限模式类 `-32602` 继续走 `mode_unavailable` 的单次重启。
- `chat_workspace()` 交给 CLI 的 cwd 走 `fs::canonicalize` 统一盘符/目录大小写，并剥掉
  Windows `\\?\` verbatim 前缀；取不到真实路径就原样返回，不阻断聊天。**数据目录位置不变。**

## 验证

- `cargo check --tests` 通过；`doubao_acp::tests` 32 passed、`doubao_chat::tests` 13 passed
  （测试 exe 需注入 comctl32 v6 清单，否则整包单测在本机报 `0xc0000139`）。
- `node --test tests`：558 passed（含改写后的 `tests/acp-permission-contract.test.mjs`，
  断言「无 Job Object、`taskkill` 不带 `/T`、单进程收尾、`-32602` 只在 load 阶段自愈」）。
- `scripts/verify-architecture.mjs` 通过；`doubao_chat.rs` 1100 行（预算 1129），
  新逻辑抽到 `doubao_chat/recovery.rs`（56 行）。
- 真机复现证据与脱敏日志见 `release/v2.0.11-investigation/doubao-cli-broken-20261210.md`
  （工作区外，不入库）。
