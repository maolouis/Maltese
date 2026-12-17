# T-60 切片 B：原生桌宠（开发中）

老板在 Item #153 e2170 确认保留原版 GIF，不裁剪、拉伸或替换；动作包围盒使用该动作全部素材的全部帧 alpha 非零像素并集。同一动作的画布锚点在逐帧播放期间保持不变，全部可见像素包含于并集中；原静态逐帧偏差 ≤2px 口径放宽。

`pet_asset_catalog` 启动时仅建立路径索引，按需扫描动作并集并解码动画。预乘 BGRA 和 alpha 掩码使用 12 MiB 有界 LRU；单个动画超出上限时降采样重试，解码临时缓冲与进程其他内存不包含在此上限内。资源并集保留原始画布坐标，显示缩放应通过几何权威转换。全资源扫描单测标记为 `ignored`，可按需使用 `--ignored` 运行。

独立窗口线程已实现分层窗口、帧时钟、透明像素命中、输入事件投递和 DWM/显示变化防抖重建。资源目录 `get_for_action` 提供与缓存帧匹配的并集坐标，包括降采样滤波产生的边缘像素。跨 DPI 的拖拽通过几何权威原子提交，DPI 变化时以动作级包围盒重新计算狗槽。

实验性原生开关开启后，收起态在后台准备小白 idle 动画；原生窗口先创建为隐藏状态，创建成功后隐藏旧窗口并显示原生窗口，失败保留旧窗口。手势通过通道交给后台消费者，拖拽和显示器变化写入同一几何权威并按既有节流入口落盘，退出时先关闭线程再强制刷新。展开或隐藏桌宠会关闭原生窗口；关闭开关后回到旧窗口。显示器使用非阻塞快照，快照更新时本次拖拽会放弃提交。

目前只接入小白 idle 帧，角色选择、完整动作状态机、原生面板定位、真实跨屏/DPI 和私有工作集尚未验收。右键和双击暂借旧快捷面板事件，面板生命周期留给切片 C。开关默认关闭；这一实验路径尚未完成 Slice B 的完整验收。

几何持久化路径在原生窗口实际接管时不再把 WebView 矩形镜像进狗槽；开关开启但启动失败时仍由旧窗口提供测量。保存串行化且仅当保存的 epoch 仍为当前 epoch 时清除脏标记，退出时旧模式重新采集狗槽后再强制写入。`GEOMETRY_SAVE` 记录实际写入的狗槽，`GEOM_WRITE` 记录的是旧窗口矩形，二者字段含义不同。

## 2026-12-17 续测记录

- Windows MSVC 目标 `cargo check --locked`、TypeScript `--noEmit` 和 `git diff --check` 通过。标准 Vite 构建两次在删除 F 盘 esbuild 临时文件时报 `Access is denied`；`--minify false --target esnext` 可构建，但不能视为标准构建通过。
- `cargo test` 编译完成，原测试程序因缺失 Common Controls 清单以 `0xc0000139` 启动失败。向隔离副本嵌入 Common Controls v6 清单后，窗口 6 项、素材 7 项、交接 1 项、几何权威 12 项通过；窗口测试覆盖 `GeometryChanged`、隐藏显示、关闭及回收，交接测试用模拟闭包验证失败回退和顺序。素材包含映射向外取整及滤波边缘测试，两个完整扫描测试未运行。
- 尚未验证真实主应用启动失败、并发切换的唯一可见渲染、退出时最后几何落盘与回读。当前交接先隐藏旧窗口，再登记原生窗口；这段间隙其他显示入口可能再次显示旧窗口，唯一渲染不能仅凭模拟交接测试认定。
- 完整动画状态机和全部素材帧扫描未验收；隔离全量测试未运行；真机跨屏和混合 DPI 未实测。仅做以上定向测试，未扩展切片 C。
- 本轮约 12 分钟，中断本机目标的重复编译（已改用补清单的目标测试副本）；未暂停用户工作，未推送、合并或发布。由于主应用交接并发与默认构建门禁尚未完成，本轮不提交，保留工作树供续做。清理本任务 F 盘三个隔离目录的命令被自动审批拒绝，目录保留；清理前检查未发现链接，分别为 target 12569 文件/8136211249 字节、cache 134 文件/121877492 字节、vite-cache 256 文件/15545209 字节。

## 2026-12-17 交接续测

- 旧主窗口显示路径包括 `show_island` 和 `show_island_no_focus`、启动看门狗直接 show、可见性重试、离屏修正、气泡唤醒、WebView 软恢复，以及第二实例监听器的 unminimize；主窗口重建最终也调用 `show_island`。独立设置、气泡和台球窗口的 show 不属于旧宠物渲染窗口。
- 新增的 `concurrent_legacy_show_during_handoff_must_not_create_two_renderers` 使用通道在旧窗隐藏后确定性暂停、模拟旧窗重显再继续交接，当前按预期失败并观察到双渲染；它是模拟窗口的竞争复现，尚未验证真实 Tauri 集成。不能直接把普通阻塞锁包住 Tauri 窗口调用：后台线程可能等主线程执行 hide，而主线程同时等待锁，退出时尤需考虑在途任务收尾。尚未实现互斥，也未验证双启动、真实失败回退、退出无死锁和无残留；不得据此提交。
- TypeScript 检查、Windows MSVC `cargo check --locked` 通过；补入 Common Controls v6 清单的隔离测试副本中窗口 6、素材 7、几何权威 12、原交接模拟 1 项通过，新增并发复现 1 项失败。完整素材扫描 2 项、完整动画状态机、隔离全量及真机跨屏 DPI 均未测试。
- 独占 F 盘目录默认 Vite 配置可构建（输出目录重定向，压缩和目标配置未改），但本地依赖布局改变使分包不同，不证明此前 esbuild 问题已解决。esbuild 0.28.1 对 2 MB 输入仍报临时文件删除 `Access is denied`；文件位于任务专用 NTFS 目录，权限为继承的管理员完全控制及已认证用户修改权限，未改变权限或系统设置；报错后即使 Node 与 esbuild 服务进程仍在，文件也可独占打开，瞬时占用者与根因未确定。
- 首次运行 `pnpm exec` 时 pnpm 自动增量安装了原缺失的本地 `node_modules`，同时提示 `ERR_PNPM_IGNORED_BUILDS`；未批准依赖脚本，未删除或重建依赖。中断过两次用于定位的 esbuild 输入实验，未暂停用户工作；不推送、不合并、不发布。
- 本轮约 8 分钟；未触碰上轮被拒绝清理的三个目录。本轮独立 target 与 cache 均无链接或在用进程，清理前分别为 7633 文件/5287256804 字节和 328 文件/50865864 字节；target 的清理命令被自动审批拒绝，两个目录均保留，没有重试。

## 交接互斥续作（B-6，未完成验收）

生产路径新增原子预约：旧窗 show/unminimize 在主线程实际执行时检查归属，交接隐藏旧窗前先保留归属，退出后不再接受预约；原生 show 等待窗口线程确认，关闭限时两秒，关闭未确认时禁止恢复旧窗。恢复请求带代次校验，等待恢复期间保护原生几何，原先的看门狗直显与第二实例额外 unminimize 已收口。未跨 Tauri 窗口调用持有阻塞互斥锁。

最终代码经补入 Common Controls v6 清单的隔离测试副本，生命周期模拟 6 项（含原竞争重现、双预约、已排队操作、失败回退与退出）和 Win32 窗口 7 项（含故障线程关闭限时）通过；素材 7 项、几何 12 项在最后两处退出与恢复防护改动之前通过。最终 Windows MSVC `cargo check --locked` 通过，TypeScript 与默认 Vite 构建在最后 Rust 修改之前通过。两项完整素材扫描仍忽略；完整动画、全量隔离测试和真机跨屏 DPI 未测。

这些模拟及独立窗口测试不等于完整 Tauri 主应用集成；真实双启动、显示竞争、失败后的旧窗几何、退出及无残留尚未实测。后台准备线程未建立退出时的可等待收尾，退出可禁止接管，但不能据此宣称所有准备线程均已回收；隐藏旧窗失败时新窗口由 Drop 收尾，未验证关闭超时结果即恢复旧窗，亦不满足严格的撤销确认条件；故不提交。复用上轮 F 盘缓存，未重试被拒绝的清理，缓存和上轮残留继续保留；未改依赖或权限，未推送、合并或上线。本次 19:30 开始，约 19:37 至 22:39 会话暂停，恢复后继续约 4 分钟。

## B-7 接手补完（2026-12-18）

- 生命周期接线：`PREPARING` 改为带 token 的原子槽（`WorkerSlot` 在正常退出与 panic 展开时都会释放自己的 token）；用 `START_WANTED` 记录在途启动请求，在 worker 退出、恢复显示成功、后台收尾成功时重试，`stop`/退出会清空。修复了 stop 后循环正常结束却不复位 `PREPARING`、原生窗口无法再次启动的问题。
- 交接：旧窗隐藏改为 `run_on_main_thread` 在主线程执行，并通过有界通道等待真实的 `hide()` 结果（2 秒超时）；闭包执行时重新检查 `GATE==HANDOFF` 与代次，过期则跳过隐藏。`show_native` 先执行 Win32 `show`（不持 `WINDOW` 锁、不调 Tauri），再短暂持锁复核代次/gate/空槽后 `commit` 并登记。`stop()` 只在锁内取走窗口、立刻放锁；只有实际取到原生窗口并确认关闭的一方才会 `release_native`；在途交接期间槽为空时 stop 不再误释放 gate。停止/退出与慢 `show` 的竞态由 `registration_allowed` 在锁内复核，未登记成功的可见候选由 worker 显式关闭。
- 关闭确认与回退：`close_or_return` 超时保留线程句柄；`revoke_candidate` 置 `CLOSE_UNCONFIRMED`，由 `WORKERS` 跟踪的 reaper 反复尝试，确认线程结束且窗口不存在后才清标志、结算 gate（`finish_unconfirmed_close`，gate 为 EXITING 时不恢复旧窗），再按 `ISLAND_SHOWN` 恢复旧窗并触发重试。`owns_geometry` 与所有 legacy 操作都包含 `CLOSE_UNCONFIRMED` 屏障；隐藏失败、显示失败、预检查取消与预约失败均走候选显式关闭路径，关闭未确认时不会恢复旧窗。
- 独立窗口：`shutdown()` 无句柄时用 `IsWindow` 判定；线程已结束但窗口仍存在时返回错误而非当作已关闭；`close()`/`Drop` 超时把句柄交给 detach joiner 线程回收，不再丢失 `JoinHandle`。
- 工作线程与退出：`Workers::finished` 在锁内摘出已结束线程、锁外 join，poison 锁用 `into_inner` 恢复；worker panic 记日志后仍算已结束，不再永久阻塞退出；`EXIT_WAITER` 仅在首次 ExitRequested 派生等待线程，等全部 tracked 线程 join 后调用 `app.exit(0)`。退出先 `begin_exit`/`gate.exit`/`stop`，事件循环继续执行排队任务，准备或交接线程在 `desired()` 失效后取消并释放槽位；重复 ExitRequested 幂等。
- 恢复：`RESTORING` 改为显式屏障（停止交接时置位，恢复显示成功后才清除；桌宠隐藏态的 stop 直接清除），不再因额外 stop 推进代次而提前失效。`restore_legacy` 成功显示后清 `RESTORING` 并重试挂起启动；展开态由 stage geometry 定位窗口，迟到的恢复不会把展开窗口拉回收起位置。
- 测试补充：生命周期模拟由交接时 8 项增至 14 项（未确认关闭屏障与迟到确认、原生停止后迟到确认、退出后不恢复、几何屏障组合、慢 show 期间 stop 阻止登记、Workers 收尾/panic）；独立窗口由 7 项增至 8 项（关闭超时不算成功、迟到停止可确认）。

验证（隔离测试副本嵌入 Common Controls v6 manifest，运行最终二进制 `pet-tests-b7-final4.exe`）：

- Windows MSVC `cargo check --locked --target x86_64-pc-windows-msvc` 通过（37.67s）；`cargo test --lib --no-run` 通过（1m24s）。
- 生命周期 14、独立窗口 8（真实 HWND 线程的创建/显示/命中/重建/关闭与超时路径）、素材 7、几何权威 12、几何不变量 5、state_store 11、pet_animator 1、native_surface 1、pet_gifs 6 全部通过。
- 完整扫描 `pet_asset_catalog::tests::representative_actions_have_stable_union`（48.77s）与 `real_assets_union_contains_every_frame_and_is_stable`（525.46s，覆盖 xiaobai/xiaojimao/shared 全部动作全部帧）通过；完整扫描在 final1 副本运行，之后仅改生命周期，素材代码未再改动。
- `tsc --noEmit` 通过；标准 Vite 配置默认构建通过（仅把输出目录重定向到 F 盘任务专用 cache），2m49s；`git diff --check` 通过。

未测项与风险：

- 未验证完整 Tauri 应用：真实主窗口 + WebView + 原生窗口的实际交接、主线程 hide 超时/失败、真实 ExitRequested 重入与 `app.exit(0)` 二次退出、真实 `request_start` 挂起重试路径只有闭包模拟与代码审读，没有启动完整应用验收；真实 HWND 单测不是完整应用双窗验证。
- 未做真实跨屏/混合 DPI 拖拽；完整动画状态机、角色切换、原生面板、私有工作集仍属后续；未扩展到切片 C。
- `cargo test --no-run`（全目标）在仓库既有示例 `doubao_acp_selftest` 报 `unresolved import crate::doubao_permission` 等错误（本轮未改该示例），故测试二进制用 `--lib` 构建；其余 742 项库测试未全量运行。
- 风险：原生窗口线程若永久挂起，gate 会保持关闭未确认，旧窗不恢复、几何屏障锁定、退出持续延迟（不会强杀线程）；UI 线程若超过 2 秒不能执行 hide，会按隐藏失败回退（关候选、恢复旧窗），可能闪烁一次；恢复时旧窗 `show()` 失败会保留 `RESTORING` 屏障（需隐藏态 stop 或下一次恢复成功才解除）；worker panic 会释放槽位但不会自动重启，需下一次触发。
- 本轮约 00:19 开始、01:00 结束，约 41 分钟，无用户暂停；未推送、合并或发布。前轮 `maltese-t60-handoff-42a880-target`、`maltese-t60-handoff-42a880-cache` 与更早 F 盘目录全部保留，未重试曾被拒的清理；本轮仅在上两个目录内新增日志、`pet-tests-b7-final{1,2,3,4}.exe`、`b7-dist` 与 `b7-dist-final`，未改依赖或权限。
