# T-58 电脑操控开发状态

本功能尚未上线。系统级网络防旁路尚未实证，生产能力固定关闭；当前没有浏览器启动、CDP 操作、代理或电脑操控会话入口。

已有动作反序列化契约和网络策略纯逻辑，包括精确 HTTPS 域名及端口、DNS 地址校验和解析结果固定。IPv6 暂时全部拒绝。它们既不建立连接，也不是系统防火墙；不能凭这些检查声称出站流量已被约束。不得以修改系统防火墙来替代受控隔离环境的端到端验证。

浏览器路径/版本探测与串行 CDP WebSocket 传输已拆成公共模块；视频插件继续采用其原有的 profile、端口和页面行为。审计模块新增只接受固定枚举的电脑操控事件接口，但尚无电脑操控执行链调用它；目前没有活跃会话或页面数据。

后端新增未暴露的权限检查基础与 Windows Job 进程封装：后者先挂起创建进程，成功分配 kill-on-close Job 后再恢复。它们尚未接入浏览器或 IPC；尚不能证明浏览器不会抢焦点或建立了隔离会话。

新增内部 Job 监视原型，在独立线程每 20 毫秒检查权限 epoch 并响应停止信号；它尚未绑定浏览器会话或审计故障。测试构建中的环回代理夹具只连接显式指定的模拟目标，正式构建不包含该夹具，也没有可转发的生产代理，不能作为系统出站防旁路证明。

监视原型提供审计失败时停止进程的内部接口；真实审计调用尚未接入，不能视为审计故障的端到端防护。

目录候选固定不允许共享删除的祖先句柄，相对已核验的父句柄独占创建根目录及三个子目录，在创建调用中设置只授权当前用户和 SYSTEM 的受保护 DACL。随后读取实际 ACL，校验重解析属性及重新打开的对象身份；碰撞或校验失败会拒绝使用。初始化失败时，按创建逆序通过持有的自有句柄检查对象身份及重解析属性，仅请求删除空目录；无法验证、非空或占用的对象保留并返回固定错误码。成功后的完整会话生命周期回收尚未实现；目录保护不构成出站隔离，不能解除启动门禁。

CDP 端点新增独立的端口文件格式与监听 PID 检查原件；它只接受属于已持有 Job 的原始进程，并校验创建时间。检查和未来连接之间仍有端点替换窗口，目前没有浏览器启动或连接流程调用它。

测试构建新增显式运行的 Edge 无头启动实验，使用随机目录、封闭代理、Job 和 CDP 端口核验；它不进入正式构建，无法证明 OS 级防旁路或企业策略安全，不能用于启用正式功能。

测试专用代理仅在完整的唯一目标 CONNECT 收到且 403 写出后计数；独立 CDP 观察连接还需匹配新建目标的会话、文档请求、帧及隧道失败事件。离线测试使用本机模拟事件和环回连接；真实 Edge 实验仍须在已验证禁止外连的受控环境单独运行，不能将模拟结果视为 OS 隔离证据。

正式代码还提供仅监听随机环回端口、拒绝所有 HTTP 和 CONNECT 请求的封闭代理原件；它尚未接入浏览器，也不转发流量。环回代理不是 OS 出站防旁路证明。

后续需要实现独立会话及 Job 回收、非激活启动、CDP 受限动作、审计、授权、指针以及本地受控代理，并证明浏览器全部流量无法绕过代理后才能考虑上线。网页、输入、URL、截图和敏感数据不得写入审计。

## 2026-12-17 离线关联验证

测试专用代理只观察随机保留域名的完整 CONNECT 请求，在写出 403 后记录拒绝；CDP 观察关联目标会话、文档 URL、请求 ID、帧与隧道失败。观察有限时和数量限制，不连接上游。

Windows 离线测试目标编译耗时 3 分 19 秒；T-58 定向测试 32 项通过、真实 Edge 实验忽略，耗时 6.75 秒；共享 CDP 传输和电脑操控审计回归各 1 项通过，`tsc --noEmit` 通过。`cargo check --target x86_64-pc-windows-msvc --tests` 离线通过，耗时 2 分 01 秒。真实 Edge 和系统级出站隔离尚未验证。

上轮三个诊断文件的清理记录在 `F:\temp\maltese-t58-tmp\clean-offline-diagnostic.log`。上轮 `F:\temp\t58-task-d06f43\target` 与含 junction 的 `cache` 仍在：清理命令被自动审批以 `blocked by policy` 拒绝，不应重复或绕过。

## 隔离目录核查与修复

从 `0315bdd` 进行离线核查：`F:\temp` 的 ACL 未保护继承，向已认证用户授予可继承的修改权限。对新建探针目录及现有测试生成的三个候选目录检查，均继承该权限；现有 `create_dir` 与随后打开句柄之间的替换窗口仍存在，失败后的按身份清理也未实现。生产能力必须继续关闭。

前一轮 Windows 测试目标离线编译通过（2 分 35 秒），但旧测试未验证最小 ACL 和创建竞争。随后新增 ACL 测试，确认在旧实现上失败，再实现相对父句柄创建及权限与身份校验。初始化回收失败时目录可能残留；这些目录防护不能证明系统级出站隔离，后者还需要已证明禁止外连的受控环境与端到端旁路实测。

前一轮 `F:\temp\t58-task-3903bc\target` 经核对有 5987 个文件、4894989701 字节且无重解析点；执行 `cargo clean --manifest-path E:\Maltese\Maltese\darter\src-tauri\Cargo.toml --target-dir F:\temp\t58-task-3903bc\target` 时 Cargo 因缺少或无效的 `CACHEDIR.TAG` 中止，故未清理该目录。本轮经核对无链接及占用后复用该 target，没有伪造标记或重复清理；cache 保留测试创建的探针、候选目录和 junction。

本轮约 7 分钟：先确认新 ACL 测试在旧实现失败，再以 Windows 实际 ACL 验证根目录和子目录；碰撞、身份不符、ACL 校验失败、重解析目标与既有 ACL 不变的检查均通过。最终 T-58 回归 34 项通过、1 项真实 Edge 测试忽略（8.93 秒），补充后的目录定向测试 5 项通过（1.99 秒），`tsc --noEmit` 与 Windows 目标 `cargo check --tests` 通过。增量测试目标多次编译分别耗时 17.47、24.53、20.59、22.82、18.48 秒，检查耗时 1 分 08 秒及最终增量 4.04 秒；清理未再次执行，上述 target 和含 junction 的 cache 均保留。本轮未运行浏览器、访问公网、修改系统设置或启用正式功能。

## 初始化失败回收

本轮在独占创建成功后立即记录目录句柄及文件身份。初始化任一阶段失败时逆序检查并通过该句柄请求删除空目录，不按路径重新打开或递归；重解析、身份无法确认或不符、非空和占用均保留并以固定错误码报告，重复清理不会重复操作，成功时则把句柄移交给会话候选对象。此机制不处理已有构建缓存，也不负责成功会话的关闭回收。

离线验证约 5 分钟：根目录及三个子目录创建后的故障注入均无可回收目录残留；同名既有目录、哨兵及 junction 目标保留，非空清理失败和重复触发返回预期错误；ACL 校验失败能回收已创建的空目录，身份不符则保留。目录专项 9 项通过（2.28 秒），T-58 回归 38 项通过、真实 Edge 测试忽略（8.53 秒），Windows 目标 `cargo check --tests` 与 `tsc --noEmit` 通过；增量编译分别约 22.89、18.32、19.60、15.97 秒。测试对象位于 `F:\temp\t58-task-f988\cache`，为验证保留行为而留下的非空目录及 junction 未递归清理；前轮受 Cargo 保护的 target 复用前核对无链接与占用，没有再次尝试被拒的清理。当前用户仍可并发修改其拥有的目录元数据，属性检查与句柄删除请求并非不可变快照；成功会话生命周期清理和系统级出站隔离仍需后续工作与受控实测。

## Job 退出确认

监视器在停止、急停或权限 epoch 改变时统一终止自有 Job，并在持有 Job 句柄期间有界查询活跃进程数。只有查询得到零才返回 `Ok(0)`；查询错误、超过期限或监视线程结果未知均返回错误，同一监视器的重复停止保留首次结果。此结果尚未与目录回收或传输关闭联动，不作为生产功能启用依据。

撤权后确认用例在旧实现先以 `watcher_stopped` 失败，修复后通过；受控父子进程验证撤权和急停及重复确认，外部受控进程保持存活，注入的超时和查询错误保持失败。2026-12-18 在独立目标 `F:\temp\t58-t58-kimi\target` 复跑 Windows 离线 T-58 回归（串行执行）：42 项通过、0 项失败、1 项真实 Edge 实验忽略（10.03 秒）；此前记录为 41 项通过，漏计一项，已据实更正。`cargo check --offline --tests`（4 分 50 秒）与 `tsc --noEmit`（12.02 秒）通过。测试缓存 `F:\temp\t58-t58-kimi\cache-orca` 含测试创建的 junction 和保留对象，未递归清理；本任务 target 缺少 `CACHEDIR.TAG`，前轮 `F:\temp\t58-task-1a9f679\target` 同样缺少该标记且 `cache` 含 junction，均继续保留，未伪造标记或重试被拒的清理。本轮未启动真实浏览器、联网、修改系统设置或启用正式功能。

## 会话生命周期与 2D-13 返工

2D-13（`79c0358`）新增内部 `SessionLifecycle` 原型，把一次会话的目录候选、Job 监视、可选传输与动作闸门收拢成统一关闭链：`admit_action` 在已停止或权限 epoch 改变后拒绝新动作；`stop`（正常、`emergency_stop`、`revoke_and_stop` 共用）先关闭动作闸门并限时等待在途动作退出，再限时关闭传输，随后停止自有 Job 并等待活跃进程数确认归零，只有前面各步都无错误、目录句柄身份仍匹配且目录为空时才回收自有目录；任一步失败保留首个错误并保留目录，重复调用返回缓存的同一结果，不重复副作用。`Drop` 只关闭动作闸门与策略，不回收目录。非测试构建仍不暴露任何 Tauri 命令，`computer_use_availability` 固定返回 `available: false`。

启动链接入：本阶段生产可用性固定关闭，正式构建没有浏览器启动、CDP 连接或电脑操控 IPC，因此不存在可接入的生产启动入口。当前唯一启动链是测试构建里显式运行的 Edge 无头实验 `browser_launch::BrowserPoc`；本轮返工让它不再自持目录与监视器，而是在启动时把 `CandidateDirs` 与 `SessionWatch` 交给 `SessionLifecycle`：等待端点期间通过 `lifecycle.verify_listener` 复核监听进程归属，CDP 连接建立后用 `attach_transport` 绑定传输，启动等待超时与实验结束都经 `SessionLifecycle::stop` 依次关闭传输、停止 Job 并回收目录。`attach_transport` 在会话已停止或已有传输时拒绝，避免覆盖仍在使用的连接；新增离线用例 `transport_attached_after_start_is_closed_on_stop` 覆盖启动后绑定、重复绑定拒绝、停止时传输只关闭一次且目录回收、停止后拒绝、`verify_listener` 委托给监视器。真实 Edge 实验仍为 `#[ignore]`，本轮未运行。

DACL 核查结论：QA 报告的 10 项生命周期与 8 项 `safe_dir` `security_mismatch` 属测试环境差异，不是产品实现缺陷，未放宽任何校验或绕过隔离。依据：(1) 在 Doubao 工具沙箱 shell 内用与产品相同的 API 复刻 `NtCreateFile` + `OBJECT_ATTRIBUTES.SecurityDescriptor` 探针（传入由产品 SDDL 转换的完整安全描述符），调用成功返回 `status=0x00000000`，但落盘对象读回的 SDDL 为 `O:BAD:AI(...)` 的继承 ACE，显式安全描述符被该沙箱丢弃；同一 SD 在内存中的规范形式仍是 `O:LAD:P(A;OICI;FA;;;LA)(A;OICI;FA;;;SY)`。(2) 同一台机器、同类 elevated Administrator 高完整性令牌（`whoami`：`maoluois\administrator`、`BUILTIN\Administrators` 启用组、High Mandatory Level、`SeRestore/SeBackup/SeTakeOwnership/SeSecurity` 均为 Disabled）下，不带工具沙箱的 Orca 终端测试运行在 `cache-*` 里保留的 35 个候选目录读回 SDDL 均为 `O:LAG:S-1-5-21-3720632639-1767270633-1751530599-513D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;LA)`（owner 为本地 Administrator，受保护 DACL 只含 SYSTEM 与当前用户），与 `Security::current_user` 构造并复核的 canonical 一致；`verify` 只在显式 SD 真正落盘时通过。(3) 在 2D-13 与本轮返工代码上，用同一 elevated 令牌的 Orca 终端离线重编并运行：`computer_use::` 54 项通过、0 失败、1 项真实 Edge 实验忽略（串行与 8 线程并行一致），其中 `session_lifecycle::tests` 12 项全部通过。`secure_directory` 与 `safe_dir` 未做任何改动。

返工验证（2026-12-18，离线、未启动真实浏览器、未联网、未用 WMI、未提权）：Windows 目标离线测试编译 `cargo test --offline --lib --no-run -j 4` 通过，耗时 102.66 秒。因 F: 盘当时仅余约 2.5 GiB（首次默认 debug=2 构建在链接阶段因磁盘写满失败：`rustc-LLVM ERROR: IO failure on output stream: no space on device`，已删除本轮刚生成的失败 target：5236 个文件、2950206734 字节，确认无重解析点），改用独立目录 `F:\temp\t58-kimi-rework-20261218` 并设置 `CARGO_PROFILE_DEV_DEBUG=0`、`CARGO_PROFILE_TEST_DEBUG=0`、`CARGO_INCREMENTAL=0` 重编。测试使用复制到 `bin\` 并嵌入 Common Controls v6 manifest 的副本（26149888 字节，SHA-256 `8515E749BA8309C63F65AE627C6E20D973D4BF2EB60214FCEBA03116C9363CA4`），收窄子进程 PATH，结果：`computer_use::` 串行 54 通过 / 0 失败 / 1 忽略（17.04 秒，外层 17.99 秒），8 线程并行 54 通过 / 0 失败 / 1 忽略（5.01 秒，外层 5.02 秒）；`session_lifecycle::tests` 定向 12 通过（0.49 秒）；`session_watch` 受控父子进程 4 项通过；`cdp_transport::` 回环 2 通过。`cargo check --offline --tests -j 4` 耗时 40.52 秒通过。`tsc --noEmit` 使用从 `E:\Maltese\node_modules\typescript` 只读复制到离线目录 `F:\temp\t58-kimi-rework-20261218\offline-tools\typescript` 的 TypeScript 5.8.3（不经过 pnpm、store 或 AppData 锁），耗时 5.11 秒通过、无输出。全部日志与测试副本保留在该目录；旧 target（含缺 `CACHEDIR.TAG` 的 `F:\temp\t58-task-1a9f679\target` 与含 junction 的 cache）继续保留，未触碰。未验项：真实 Edge 实验（含接入后的 `attach_transport` 与 `finish_lifecycle` 路径）仍需在受控 Windows 机器显式运行；生产代码中仍无 `SessionLifecycle` 的调用入口，本阶段不启用正式功能。
