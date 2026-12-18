# T-60 切片 B：原生桌宠（开发中）

老板在 Item #153 e2170 确认保留原版 GIF，不裁剪、拉伸或替换；动作包围盒使用该动作全部素材的全部帧 alpha 非零像素并集。同一动作的画布锚点在逐帧播放期间保持不变，全部可见像素包含于并集中；原静态逐帧偏差 ≤2px 口径放宽。

`pet_asset_catalog` 启动时仅建立路径索引，按需扫描动作并集并解码动画。预乘 BGRA 和 alpha 掩码使用 12 MiB 有界 LRU；单个动画超出上限时降采样重试，解码临时缓冲与进程其他内存不包含在此上限内。资源并集保留原始画布坐标，显示缩放应通过几何权威转换。全资源扫描单测标记为 `ignored`，可按需使用 `--ignored` 运行。

独立窗口线程已实现分层窗口、帧时钟、透明像素命中、输入事件投递和 DWM/显示变化防抖重建。资源目录 `get_for_action` 提供与缓存帧匹配的并集坐标，包括降采样滤波产生的边缘像素。跨 DPI 的拖拽通过几何权威原子提交，DPI 变化时以动作级包围盒重新计算狗槽。

实验性原生开关开启后，收起态在后台准备小白 idle 动画；原生窗口先创建为隐藏状态，创建成功后隐藏旧窗口并显示原生窗口，失败保留旧窗口。手势通过通道交给后台消费者，拖拽和显示器变化写入同一几何权威并按既有节流入口落盘，退出时先关闭线程再强制刷新。展开或隐藏桌宠会关闭原生窗口；关闭开关后回到旧窗口。显示器使用非阻塞快照，快照更新时本次拖拽会放弃提交。

B-8 已接入现有角色配置与动作选择（小白、小鸡毛、duo/shared 素材、动作切换与缺失回退，详见文末）；完整动作状态机、原生面板定位、真实跨屏/DPI 和私有工作集尚未验收。右键和双击暂借旧快捷面板事件，面板生命周期留给切片 C。开关默认关闭；这一实验路径尚未完成 Slice B 的完整验收。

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

## B-8 接入原生角色与动作帧（2026-12-18）

- 角色/动作配置：新增 `src-tauri/src/pet_characters.rs`，镜像 `src/petCharacters.ts`、`src/petDuoEmotionTags.ts` 与共享池的 `STATE_TO_ACTION`、`ACTION_FALLBACK`、`FIXED_SHARED_FILES`、`EXTRA_POOLS`（stickers manifest / legacy rest.gif→relax）、`STATE_DUO_EMOTIONS` 与 `duo_frame_emotions`。`PetLibrary::load` 装载 `chars/xiaobai`、`chars/xiaojimao`、`chars/shared` 及 stickers/legacy 附加池；`select_frames`/`select_primary` 复刻 `characterFramePaths`，`load_clip` 用 `Catalog::take_for_action` 与动作级并集 `action_box` 生成整段 `LoadedClip`（`box_key = "<pool>:<action>"`），保持原 GIF 全帧并集与画布坐标，不裁剪帧数据。
- 原生窗口：`WindowConfig` 增加 `box_key`、`generation`、`library`；`WindowState` 以单个 `Clip{generation,box_key,source_bounds,frames,delays}` 同时驱动 `present` 与 `WM_NCHITTEST`，显示帧与命中同代。`select` 将带代次的角色/状态命令排入窗口线程；`native-pet-action-loader` 后台线程只做选择和加载并回传结果；窗口线程只接受 `generation == requested_generation && > applied_generation` 的结果，过期/已应用结果计入 `stale_loads` 并丢弃。关闭（`WM_CLOSE`/`WM_DESTROY`/`WindowState::drop`）置位 `loader_closed` 并断开通道，在途加载结果不会尝试改窗口或几何。
- 动作切换几何：`apply_loaded_clip` 插入 `ActionBoxTable` 后通过新增的 `Intent::Action`（additive 扩展，序列化名 `action`、兼容解析 `action-box`）原子提交狗槽；`commit_action_box` 用旧动作盒反推画布锚点，再按新动作并集盒（并按中心解析到的显示器 DPI）计算 `visual_rect`，更新 `box_key` 并重建表面；同动作逐帧播放不改几何。`Animator::reset_playback` 在新片段应用时归零帧号和累计时间但保留状态。
- 生命周期与前端桥接：`native_pet_lifecycle` 新增 `SELECTION`/`report_selection`，未知角色忽略、空/超长状态归一为 `idle`、代次单调递增；无活跃窗口时只更新待选，`prepare` 按当前选择装载库与片段，窗口注册前若选择代次更新则补发 `select`。`lib.rs` 新增并注册 `report_native_pet_state(character, state)`；`App.tsx` 在 `displayedPetGifSrc` 后增加 `useEffect`，Tauri 环境下在角色/状态/睡姿变化时上报 `showingSleepPose ? "sleeping" : petState`。正式开关未改动。

验证（隔离测试副本嵌入 Common Controls v6 manifest；最终二进制 `pet-tests-b8-5.exe`，全量素材扫描运行于同源码且仅 `lib.rs` 注释归属不同的 `pet-tests-b8-4.exe`）：

- Windows MSVC `cargo check --tests --locked --target x86_64-pc-windows-msvc` 通过（最终 15.32s；首轮 25.44s）；`cargo test --lib --no-run --locked --target x86_64-pc-windows-msvc` 通过（31.87s）。
- 单测：pet_characters 5、native_pet_lifecycle 15、pet_animator 2、geometry_authority 13、geometry_invariant 5、pet_asset_catalog 7、native_surface 1、pet_gifs 6、state_store 11、native_pet_window 11（真实 HWND；含新增动作切换几何/命中同代、stale 异步加载不覆盖新选择、关闭后在途加载不复活窗口/几何 3 项）全部通过。
- 真实素材全量扫描 `pet_asset_catalog::tests::representative_actions_have_stable_union`（43.42s）与 `real_assets_union_contains_every_frame_and_is_stable`（290.65s）通过。
- `tsc --noEmit` 通过；标准 Vite 默认配置构建通过（输出目录重定向到 F 盘任务 cache，30.83s）；`git diff --check` 通过。

未测项与风险：

- 未验证完整 Tauri 应用：真实主窗口 + WebView + 原生窗口的实际交接、真实前端 invoke `report_native_pet_state` 的 IPC 路径、真实 `ExitRequested`/`app.exit(0)`、以及真实主窗口隐藏失败回退只有代码审读与模拟单测，没有启动完整应用验收；独立 HWND 单测不等于完整应用验收。
- 未做真实跨屏/混合 DPI 拖拽或跨屏动作切换；完整动画状态机、原生面板、切片 C 与 D 守护策略未扩展；私有工作集未测。
- `cargo test --no-run`（全目标）仍受仓库既有示例 `doubao_acp_selftest` 的 unresolved import 阻塞，故只构建 `--lib`；其余库测试未全量运行。
- 契约风险：`Intent::Action` 是对已冻结 `geometry_authority` 契约的 additive 扩展（新增序列化值 `action`，兼容解析 `action-box`），请 owner/审查确认是否接受；旧持久化数据只含旧枚举值，读取不依赖新值。
- 窗口风险：`apply_loaded_clip` 先插入 `ActionBoxTable` 再 `commit_action_box`；若提交 3 次重试仍失败，表中会留下该动作盒条目但当前片段/几何不变（下次切换可覆盖，键集合受角色/动作枚举限制）。加载错误只记录 `NATIVE_PET_ACTION_DROPPED` 并保留上一个有效片段，不切换动作；若最新动作全部缺失，窗口继续显示旧片段和旧命中。
- 线程收尾：后台 `native-pet-action-loader` 未纳入 lifecycle `WORKERS` 跟踪；窗口关闭会置位停止标志并断通道，`close()` 等待窗口线程而不等待加载线程返回，加载线程在下次检查时退出，测试以 `loader_stopped` 验证最终停止；若底层解码阻塞，线程退出会延迟。窗口线程永久挂起仍按 B-7 风险处理。
- 初始非默认选择（2026-12-18 返工已修复）：原缺陷为预选非默认角色/动作时首次显示沿用旧狗槽矩形，直到下一次动作切换才提交并集盒；现由 `NativeWindow::start` 在创建窗口前用 `commit_action_box` 对齐（详见下节返工记录），由单测与独立 QA 探针覆盖。
- 其它：`report_native_pet_state` 在旧开关关闭时只记录待选、不启动窗口，但前端每次角色/状态/睡姿变化都会 invoke 一次（`catch` 静默忽略）；`native_pet_lifecycle` 的归一化测试直接修改进程级 `SELECTION` 静态，仅该测试读取它，不影响其它用例。

本轮 08:58 开始、09:41 结束（约 43 分钟），无用户暂停；未推送、合并、发布或改正式开关/正式数据。构建产物与日志仅在本轮 `F:\temp\maltese-t60-b8-20261218-target`、`-tmp`、`-cache`（cache 内含 `b8-dist`）；清理结果见收尾记录。

## B-8 返工：预选非默认动作首次显示（2026-12-18）

独立 QA（`t60-qa-6f89b07`，提交 `6f89b07`）判定 DEFECT-1：预选 `Xiaojimao/sleeping` 后首次显示仍为旧狗槽 `slot_key=idle`、`(100,100,10×10)`，窗口矩形和命中与新动作全帧并集盒 `(102,102,16×12)` 不一致。返工内容：

- 根因：`NativeWindow::start` 直接取 `authority.snapshot().visual_rect` 作为初始窗口矩形，从不把持久化旧狗槽（旧键 `idle` 在动作盒表中只有 `default` 回退，旧盒实际未知）与被预选片段的 `box_key`（如 `xiaojimao:sleep`）对齐；只有运行期 `select → apply_loaded_clip → commit_action_box` 才经 `Intent::Action` 提交并集盒。
- 修复：把 `WindowState::commit_action_box` 的三次重试提交抽为自由函数 `commit_action_box(authority, boxes, monitors, box_key, legacy_unknown_at_origin)`；运行期调用传 `false`，几何算法与行为不变。`NativeWindow::start` 在帧校验后、创建窗口前比较 `snapshot.action_box_key` 与 `config.box_key`：相同则跳过（幂等，不推进 epoch）；不同则调用 `commit_action_box(..., true)`，旧键在表中无真实条目（解析为 `default`）时按旧可见矩形左上角作为画布锚点，与运行期由同键旧槽反推的锚点一致。提交成功以新槽 `visual_rect` 创建窗口并记录 `NATIVE_PET_INITIAL_ACTION_APPLIED generation=.. box=.. rect=(x,y,w,h) epoch=..`；提交失败记录 `NATIVE_PET_INITIAL_ACTION status=error ...` 并沿用旧槽，不阻断启动。4–8 DIP 与动作全帧并集包围盒契约未改，`ActionBoxTable`、`Intent` 与加载线程未改。
- 回归测试（`native_pet_window::tests` 新增 2 项，共 13 项）：`preselected_nondefault_multifile_union_first_display_matches_runtime_switch` 使用与 QA 等价的多文件 fixture（`xiaojimao/sleep` 两帧并集 `(2,2,16,12)`，持久化槽 `(100,100,10,10)` 键 `idle`），断言首次显示后 `slot_key=xiaojimao:sleep`、槽与窗口矩形 `(102,102,16,12)`、`epoch=1`、首帧 alpha 命中 `(102,102)/(103,103)=HTCLIENT`、`(107,103)/(115,105)=HTTRANSPARENT`；`matching_initial_action_key_skips_the_action_commit` 断言槽键已匹配预选时启动不产生任何提交（快照完全不变）。

验证（隔离目录 `F:\temp\maltese-t60-b8-rework-20261218`，离线构建，测试副本嵌入 Common Controls v6 清单）：

- `cargo check --tests --locked --offline --target x86_64-pc-windows-msvc` 通过（129.7s）；`cargo test --lib --no-run` 通过（首轮 124.3s，修正 fixture 后增量 18s）。最终测试二进制 `bins\rework-tests.exe` SHA256 `4D8767704C8833A33E7353CF9AC03CA6A6350B292B7527A3F8A3AD3E92F40D6B`。
- 原始定向模块：native_pet_window 13（含新增 2 项）、pet_characters 5、pet_animator 2、geometry_authority 13、geometry_invariant 5、native_surface 1、native_pet_lifecycle 15、pet_asset_catalog 7（2 ignored）、pet_gifs 6、state_store 11，合计 78 passed、0 failed。
- 独立 QA 探针 `b8_qa_probe::` 6 项全部通过（2.80s）；其中 `qa_preselected_nondefault_first_display_must_match_union_and_hit` 输出 `QA_PRESELECT observed slot_key=xiaojimao:sleep slot_rect=(102, 102, 16x12) window_rect=(102, 102, 16x12) hit_102_102=1 hit_115_105=-1 applied=0 displayed_gen=2`，与运行期切换对照 `(102,102,16×12)` 一致；其余 5 项仍通过。
- 代表动作真实素材全帧并集扫描 `representative_actions_have_stable_union` 通过（40.55s）；全量真实素材扫描 `real_assets_union_contains_every_frame_and_is_stable` 本轮未重跑（QA 已在 `6f89b07` 通过，本轮未改素材代码），交回 maltese-qa 复验。前端未改动，本轮未重跑前端门禁。
- `git diff --check` 通过。本轮约 12:57 开始、13:08 结束（约 11 分钟），仅改 `src-tauri/src/native_pet_window.rs` 与本文件；未联网、未推送、未合并、未发布、未改正式开关或正式数据。构建产物、日志与 QA 探针副本保留在本轮隔离目录，待 maltese-qa 复验后再处理清理。
