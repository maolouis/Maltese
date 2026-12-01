# 启动与 WebView2 稳定性修复第二轮独立验收报告

- **测试对象**：分支 `maolouis/fix-startup-webview`，最新 commit `486f5028cbf18f2ba52565b386a8f140fef7f9a3`
- **测试产物**：`src-tauri\target\release\maltese-assistant.exe`（`32,134,656` 字节，2026-11-29 12:54:36，SHA-256 `1767A29D732F10EEEE42E3252ED430BC958DDFB11F850B0D774E10D837597BE1`）
- **参考文档**：[startup-autostart-and-webview-recovery.md](file:///E:/Maltese/Maltese/fix-startup-webview/docs/diagnostics/startup-autostart-and-webview-recovery.md)、[local-build-deploy-sop.md](file:///E:/Maltese/docs/local-build-deploy-sop.md)
- **测试时间**：2026-11-29 12:59–13:07（UTC+8）
- **最终结论**：**PASS**（首轮暴露的 `System32` ~10% `web_context` 同线程重入自死锁经 `486f502` 全局串行建窗锁 + HWND 物化屏障彻底根除：B1 常规 20/20 + B2 高 CPU 抖动 20/20 共 **40/40 PASS**，`STARTUP_WATCHDOG=0`、`WINDOW_FACTORY_MAIN_THREAD_REJECTED=0`；Bug 2 崩溃/GPU 自愈、熔断器、2 分钟长稳及 39 项 Rust 单测全部 **PASS**。唯一需说明的非阻塞备注：B1 第 14 轮单次冷启动 `frontend_ready=2010ms`、p95=`1106ms`；`verify-architecture.mjs` 存在 3 个与本次无关的既有超行文件）。

> **范围限定（2026-12-01）**：本文的 B1/B2 40/40 PASS 只覆盖 2026-11-29 的冷启动与 WebView2 崩溃恢复验收，**不代表 Phase 2A Gate-0**。Gate-0 的隔离、销毁重建、身份链与 COM/STA 收尾口径，以及「G1 通过、G2–G4 未通过、真实销毁重建 0/20」的当前状态，见 [gate-0-acceptance.md](gate-0-acceptance.md)。

---

## 1. 两轮验收对比总览

| 验收项 | 第一轮（`0fa5977`） | 第二轮（`486f502`） | 本轮量化摘要 |
|---|---|---|---|
| **A. 静态与 Rust 单测** | 37/37 单测 PASS | **PASS**（0 新增违规） | `pnpm build`、`verify-parity`（17/17）、`verify-single-exe`（32 系统 DLL，无 `WebView2Loader.dll`）通过；Rust `--lib`（链接 `resource.lib`）9 模块 **39/39 PASS** |
| **B1. 常规 `System32` 20 轮冷启动** | FAIL（18/20，2 轮主线程卡死） | **PASS（20/20）** | `WatchdogTotal=0`、`MainThreadRejected=0`；`RustReadyMs` min=397 / p50=413 / p95=1106 / max=2010 |
| **B2. 高负载 CPU 抖动 `System32` 20 轮** | — | **PASS（20/20）** | 3 路 CPU 抖动并发下 **20/20 PASS**，`WatchdogTotal=0`、`MainThreadRejected=0`；`RustReadyMs` min=411 / p50=442 / p95=699 / max=1325 |
| **C. Bug 2 崩溃/GPU 自愈与熔断** | PASS | **PASS** | C1 强杀 Renderer **695ms** 恢复；C2 强杀 GPU **699ms**（`bongo-pet`/`bubble`）+ `main` `ReloadOnly` 恢复且重建 GPU（PID `41704`）；C3 触发 `circuit=OPEN`，主进程全程 `Responding=True` |
| **D. 2 分钟连续稳定性监测** | PASS | **PASS** | 12/12 `Responding=True`，Threads 60–63，Handles 513–517，GDI 恒定 35，USER 78–79，`mainPriv` 12.84–13.84MB，`treePriv` 308.57–321.17MB，异常事件 0 |
| **E. 本地上线 SOP 只读核查** | 已查部署现场 | **已完成** | 已整理 `E:\Maltese\docs\local-build-deploy-sop.md` 关键上线与校验步骤（未改动任何生产目录） |

---

## 2. A 项：静态与单测复验明细

### 2.1 Git 与基线校验
- `git rev-parse HEAD`：`486f5028cbf18f2ba52565b386a8f140fef7f9a3`
- `486f502` 变更统计：5 files changed（`desktop_extras.rs`、`lib.rs`、`webview_recovery.rs`、`window_factory.rs`、`startup-autostart-and-webview-recovery.md`）。

### 2.2 前端构建与架构门禁
| 检查命令 | 结果 | 实测输出 |
|---|---|---|
| `pnpm build` | PASS | `tsc && vite build`，2262 modules transformed，2.53s 完成 |
| `node scripts/verify-parity.mjs` | PASS | `[parity] 通过：17 项功能全部在位。` |
| `node scripts/verify-single-exe.mjs` | PASS | `[single-exe] ✓ maltese-assistant.exe 未导入 WebView2Loader.dll（共 32 个系统 DLL）` |
| `node scripts/verify-architecture.mjs` | 0 新增违规（既有 3 文件超 900） | `App.tsx` **8421** 行（预算 ≤ 9161，通过）；新增 `src/webviewHeartbeat.ts` **67** 行（≤ 900，通过）。退出码 1 仅因 3 个本次未修改的既有文件：`petVitals.ts`（1049）、`PetChat.tsx`（957）、`AgentConsole.tsx`（956）。 |

修改/新增模块精确行数实测：
- `src/App.tsx`：8420 行（`verify-architecture` 计 8421）
- `src/webviewHeartbeat.ts`：67 行
- `src-tauri/src/startup_env.rs`：444 行
- `src-tauri/src/window_factory.rs`：584 行
- `src-tauri/src/desktop_extras.rs`：418 行
- `src-tauri/src/webview_recovery.rs`：650 行
- `src-tauri/src/webview_recovery_policy.rs`：429 行
- `src-tauri/src/display_surface_watch.rs`：196 行
- `src-tauri/src/lib.rs`：7801 行

### 2.3 Rust `--lib` 单元测试（39 项）
通过隔离 `CARGO_TARGET_DIR` + `cargo rustc --profile test --lib -- -C "link-arg=<resource.lib>"` 链接 `tauri-build` 生成的 `resource.lib`（含 Common Controls v6 清单），实机运行全部 9 个受影响模块 **39 passed / 0 failed**：

| 模块过滤 | 通过 | 失败 | 忽略 | 耗时 | 新增/核心用例 |
|---|---:|---:|---:|---|---|
| `startup_env::` | 5 | 0 | 0 | 0.00s | `init_early_process_env_sets_cwd_to_exe_dir`、`should_sync_startup_path_skips_test_and_temp_binaries` 等 |
| `webview_recovery_policy::` | 4 | 0 | 0 | 0.00s | 滑动窗口熔断、退避阶梯、进程失败类型映射等 |
| `paths::` | 7 | 0 | 0 | 0.01s | `default_root_without_parent_uses_local_app_data_instead_of_relative_cwd` 等 |
| `web_protocol::` | 2 | 0 | 0 | 0.00s | `web_root_candidates_cover_resource_and_exe_layouts_without_duplicates` 等 |
| `webview_profile_guard::` | 2 | 0 | 0 | 0.00s | `probe_detects_exclusive_lock_on_ebwebview_lockfile` 等 |
| `window_factory::` | 9 | 0 | 0 | 0.06s | 新增 `in_flight_create_guard_balances_on_drop_and_unwind`、`window_create_lock_serializes_concurrent_callers` |
| `instance_lock::` | 2 | 0 | 0 | 0.00s | 数据目录哈希稳定性 |
| `island_rect_store::` | 3 | 0 | 0 | 0.00s | 原子落盘与边界夹取 |
| `geometry_invariant::` | 5 | 0 | 0 | 0.00s | 几何槽位不变量 |
| **合计** | **39** | **0** | **0** | **0.07s** | — |

---

## 3. B 项：模拟 Windows 开机自启 40 轮强门禁（`C:\Windows\System32`）

### 3.1 隔离与安全约束
- 副本路径：`%TEMP%\maltese-hydrogen-test\maltese-assistant.exe` + `resources\assets\pets`。
- 每轮独立隔离 `MALTESE_DATA_DIR`、`APPDATA`、`LOCALAPPDATA`，强制 `-WorkingDirectory "C:\Windows\System32"`。
- 注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` -> `"Maltese Desktop Assistant"`：
  - 测试前 = `"E:\Maltese2\maltese-assistant.exe"`
  - 40 轮后 = `"E:\Maltese2\maltese-assistant.exe"`（`REG_UNCHANGED=True`）

### 3.2 B1（常规 20 轮 `System32` 冷启动）：**20 / 20 PASS**
- `WatchdogTotal=0` | `WINDOW_FACTORY_MAIN_THREAD_REJECTED=0` | `STARTUP_ENV` 20/20 均 `cwd_before=C:\Windows\System32`、`cwd_after=<exe_dir>`、`cwd_changed=true`、`dll_dir_ok=true`。
- 耗时分布：
  - Rust `frontend_ready`（`+ms`）：**min=397ms / p50=413ms / p95=1106ms / max=2010ms**（注：仅 R14 单次冷启动为 2010ms，其余 19 轮均在 397–1106ms；全程无卡死、`Responding=True`）
  - Wall clock：min=432ms / p50=459ms / p95=1901ms / max=2080ms
- 逐轮 Rust 耗时（ms）：1106, 703, 404, 411, 739, 416, 444, 473, 406, 417, 410, 431, 397, 2010, 404, 413, 830, 402, 403, 408。

### 3.3 B2（高负载 CPU 抖动 20 轮 `System32` 冷启动）：**20 / 20 PASS**
- 在 3 个并行后台 PowerShell CPU 抖动进程（高密度取模循环 + 5–25ms 随机睡眠抖动）干扰下连续冷启动 20 轮：
- `Passed: 20 / 20` | `WatchdogTotal=0` | `WINDOW_FACTORY_MAIN_THREAD_REJECTED=0` | `STARTUP_ENV` 20/20 通过。
- 耗时分布：
  - Rust `frontend_ready`（`+ms`）：**min=411ms / p50=442ms / p95=699ms / max=1325ms**（全部 ≤ 2000ms）
  - Wall clock：min=443ms / p50=509ms / p95=745ms / max=1384ms
- 逐轮 Rust 耗时（ms）：465, 448, 453, 463, 433, 1325, 442, 459, 419, 694, 450, 418, 419, 699, 440, 411, 422, 428, 423, 584。

Sample `STARTUP_ENV`:
```text
STARTUP_ENV exe=...\maltese-hydrogen-test\maltese-assistant.exe exe_dir=...\maltese-hydrogen-test cwd_before=C:\Windows\System32 cwd_after=...\maltese-hydrogen-test cwd_changed=true dll_dir_ok=true cwd_error=none
```

---

## 4. C 项：Bug 2 回归验收（WebView2 崩溃 / 黑屏自愈与熔断）

测试实例主进程 PID `26100` 下共识别 8 个 `msedgewebview2.exe` 子进程（`browser` ×1、`crashpad-handler` ×1、`gpu-process` ×1、`utility` ×2、`renderer` ×3）：

1. **C1 强杀 Renderer（PID `20572`）**：**PASS** — **695ms** 内完成 `soft_reload` 恢复，3 个 Renderer 在线，`mainAlive=True`、`mainResponding=True`。
   ```text
   WEBVIEW_PROCESS_FAILED label=main kind=RENDER_PROCESS_EXITED code=1 reason=render_process_exited
   WEBVIEW_RECOVERY begin label=main reason=render_process_exited action=ReloadThenRecreate attempt=1/3 backoff_ms=500
   WEBVIEW_RECOVERY com_reload_ok label=main
   WEBVIEW_REPAINT controller_refreshed label=main reason=soft_reload
   WEBVIEW_RECOVERY done label=main mode=soft_reload ok=true
   ```
2. **C2 强杀 GPU（PID `26084`）**：**PASS** — `bongo-pet`、`bubble` 在 **699ms** 内完成 `ReloadOnly` 恢复，`main` 按 `backoff_ms=2000` 执行 `ReloadOnly`，系统重新拉起 GPU 进程 PID `41704`，`mainAlive=True`、`mainResponding=True`。
3. **C3 60s/3 次熔断验证**：**PASS** — 连续强杀全部 Renderer 后，第 4 次窗口事件精确触发熔断停止无限重启，主进程保持 `mainAlive=True`、`mainResponding=True`：
   ```text
   WEBVIEW_RECOVERY circuit=OPEN label=main reason=render_process_exited attempts_in_60s=3 action=halted_manual_reload_available
   ```

---

## 5. D 项：2 分钟连续稳定性回归监测

主进程 PID `35968`（`frontend_ready` 458ms）在隔离环境下连续运行 2 分钟（12 × 10s 采样）：

| 采样 | 耗时(s) | Responding | 进程树数 | 主线程数 | 主句柄数 | GDI | USER | 主 Private(MB) | 主 WS(MB) | 进程树 Private(MB) | 进程树 WS(MB) |
|---:|---:|:---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 01 | 10 | True | 9 | 63 | 515 | 35 | 78 | 13.84 | 46.54 | 321.17 | 602.67 |
| 02 | 20 | True | 9 | 63 | 517 | 35 | 79 | 13.55 | 45.90 | 318.90 | 611.95 |
| 03 | 30 | True | 9 | 63 | 516 | 35 | 79 | 12.87 | 45.78 | 310.40 | 613.58 |
| 04 | 40 | True | 9 | 63 | 516 | 35 | 79 | 13.12 | 45.95 | 310.62 | 615.86 |
| 05 | 50 | True | 9 | 63 | 515 | 35 | 79 | 13.12 | 46.00 | 315.80 | 623.29 |
| 06 | 60 | True | 9 | 60 | 513 | 35 | 79 | 12.84 | 45.78 | 318.15 | 623.61 |
| 07 | 70 | True | 9 | 60 | 515 | 35 | 79 | 13.15 | 46.00 | 308.57 | 622.80 |
| 08 | 80 | True | 9 | 60 | 515 | 35 | 79 | 13.70 | 46.30 | 310.37 | 624.32 |
| 09 | 90 | True | 9 | 60 | 515 | 35 | 79 | 13.55 | 46.12 | 309.80 | 624.19 |
| 10 | 100 | True | 9 | 60 | 515 | 35 | 79 | 13.68 | 46.22 | 312.02 | 626.43 |
| 11 | 110 | True | 9 | 60 | 515 | 35 | 79 | 13.77 | 46.36 | 312.32 | 626.77 |
| 12 | 120 | True | 9 | 60 | 515 | 35 | 79 | 13.84 | 46.30 | 313.39 | 628.62 |

- 线程数从 63 回落并稳定在 **60**，句柄数稳定在 **515**，GDI 句柄全程恒定 **35**，USER 句柄稳定 **79**，主进程 Private Bytes 净增量 **0.00 MB**（13.84 → 13.84 MB），进程树 Private Bytes 稳定在 **308.57–321.17 MB**（比首轮更收敛），意外恢复/看门狗事件为 **0**。

---

## 6. E 项：本地上线 SOP 要点摘要（只读自 `E:\Maltese\docs\local-build-deploy-sop.md`）

供主控在合并/上线 `E:\Maltese2` 时直接按规程执行：

1. **工具链与依赖红线**：显式使用 `E:\node.js\node.exe` 与 `E:\node.js\pnpm.cmd`；严禁删除 `node_modules`、`pnpm-lock.yaml` 或全局 pnpm/npm 缓存。
2. **构建与打包（如需完整 NSIS/签名产物）**：
   - 前端：`node node_modules\vite\bin\vite.js build`（`TEMP`/`TMP` 设到 `.tmp-build`）；
   - Tauri 打包：`tauri build --config src-tauri/tauri.release.conf.json --bundles nsis`（`beforeBuildCommand` 置空，`TAURI_SIGNING_PRIVATE_KEY` 传 `updater.key` 原文，`_PASSWORD` 传 `password.txt` 去空白后的 64 位十六进制明文，勿用 `ConvertTo-SecureString`）；
   - 交付自检：运行 `scripts\verify-release-artifacts.ps1` 做 Defender 扫描与 SHA-256 校验；注意便携包需显式从 `assets\pets` 复制到 `resources\assets\pets`。
3. **本地部署到 `E:\Maltese2`（推荐方式 A 覆盖式）**：
   - **彻底停干净**：先杀 `*maltese*`，再过滤杀掉命令行含 `com.maolouis.maltese` 的残留 `msedgewebview2.exe`（防 `EBWebView` 锁导致启动无响应），等待 3 秒；
   - **备份回滚点**：备份 `E:\Maltese2\maltese-assistant.exe` 为 `maltese-assistant.exe.bak-yyyyMMdd-HHmm`；
   - **覆盖文件**：复制新 `maltese-assistant.exe` 到 `E:\Maltese2\`，并用 `robocopy assets\pets E:\Maltese2\resources\assets\pets /MIR` 同步素材；
   - **清锁与验收**：删除 `E:\Maltese2\data\instance.lock`，以 `-WorkingDirectory E:\Maltese2` 启动并连续 30 秒验证 `Responding=True`、exe 哈希一致、窗口可见与 `E:\Maltese2\data` 保留。
4. **范围边界**：除非用户明确指令“发布”，否则不改五处版本号、不打 tag/push、不创建 GitHub Release。
