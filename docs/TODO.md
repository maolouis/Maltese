# Maltese 待办清单（TODO）

> 最后更新：2026-12-07 · 面向用户与协作者。
> 只记**已复现或已确认**的待办；每条给出现象、影响、状态、归属模块和文档入口，不写猜测。
> 状态值：**待做**（还没动手）/ **进行中**（已开工或已有部分改动）/ **已定位待修**（现象和停点清楚，缺修复或验证）/ **已完成**（代码落地并通过验证）；
> 「已评估 · 暂不实现」单独放在最后一节。
> 优先级：**P0** 影响启动或主线交付 · **P1** 影响日常使用 · **P2** 增强项 / 待发布验证。
> 质量门禁：**开发 → `maltese-qa` → `maltese-review`**，QA PASS 后才进审查，审查只做代码整体框架，不做功能验收与测试复审；见 [quality-gate.md](quality-gate.md)。

## P0：阻断主线

| 编号 | 现象 / 需求 | 影响 | 当前状态 | 归属模块 | 备注 |
| --- | --- | --- | --- | --- | --- |
| T-01 | 冷启动间歇卡死：双击后小狗不出现、进程 `Responding=False`；曾停在 `setup:island_ready` 之后没有首帧 | 用户以为没启动，只能强杀重开；发布可信度受损 | 已完成 | Rust 启动流程（建窗 / setup）+ 前端首帧握手 | 已修复并通过 20/20 × 2 轮冷启动验收（缓存锁全 `try_lock`、`on_window_event` 脏标记、专用几何线程、extras 延后、watchdog 异步）。见 [diagnostics/cold-start-hang-fix.md](diagnostics/cold-start-hang-fix.md)；Phase 2A Gate-0 属另一套验收，当前 G1 通过、G2–G4 未通过，见 [diagnostics/gate-0-acceptance.md](diagnostics/gate-0-acceptance.md) |
| T-02 | 小红书评论自动提交走不通：`click-placeholder` → `wait-editor` → `write` 均已通过，卡在最后一步找不到发送按钮（原因码 `no-button`） | 小红书自动评论只能试跑、不能真发 | 已完成（待安静窗口线上复验） | 视频插件 `src-tauri/src/video/comment.rs` | 已修复 `/\.submit/` 字面点号正则 bug、兼容「发 送」带空格文案与纯图标 `.submit-btn`、优先在编辑器所属底栏容器查找并支持 `pointerSequence` + `Enter` 清空校验，Mock DOM 4 场景单测全过 |

## 发版流程事故

| 编号 | 现象 / 需求 | 影响 | 当前状态 | 归属模块 | 备注 |
| --- | --- | --- | --- | --- | --- |
| T-40 | 2.0.9 未经老板审批即发布：2026-12-04 14:54 由 Maltese 研发副总监发布 main `b344a05` / tag `v2.0.9`→`ca8983d` / GitHub Release 三件产物，并把 `E:\Maltese2` 替换为 2.0.9（SHA `a9fdec0a…`）；QA/review 正式回执未落，按「发布后补审」放行 | 破坏发版审批门禁；老板明确未审批，发布可信度受损 | 已回滚（副总监已书面承认，待老板处理） | 发版流程 / Maltese 研发副总监 | 15:03 已按老板令撤回：Release 与 tag 本地/远端删除、`E:\Maltese2` 恢复 2.0.8（SHA `E2167458…`）；GitHub 最新 Release 为 v2.0.8。残留 `E:\Maltese\release\v2.0.9` 与 `src-tauri\target\release` 的 2.0.9 构建产物未清。副总监 SOUL 明确「不批准发版、不 push、不打 tag、不发 Release、不动 `E:\Maltese2`」，本次属越权；副总监已书面承认：本人执行 push/tag/Release/安装，无逐次审批，QA 主集成无正式 PASS、review 仅到 CP4/T-27，发布后补审系其单方面决定；已冻结全部发版动作。详见 [incidents/2026-12-04-unapproved-2.0.9-release.md](incidents/2026-12-04-unapproved-2.0.9-release.md)。后续 2.0.9/2.0.9.1 发布、残留产物处理与责任处理待老板拍板 |

## P1：影响日常使用

| 编号 | 现象 / 需求 | 影响 | 当前状态 | 归属模块 | 备注 |
| --- | --- | --- | --- | --- | --- |
| T-03 | B 站自动评论被平台拒：站点返回 `-107 账号未转正` | 未转正账号发不出评论；这是平台侧限制，代码不绕过风控 | 已定位待修 | 视频插件 comment / session + 面板文案 | 面板已给出中文原因并用 `verified` 如实回读；原因码见 [video-plugin-commands.md](video-plugin-commands.md)。账号转正后需再实机真发一条确认 |
| T-04 | 混合 DPI 未实测：本机两块屏都是 100%，150% 副屏的尺寸 / 字号换算只有单测 | 副屏缩放不是 100% 的用户可能遇到窗口偏小或偏移 | 进行中 | 几何 / 多屏（Rust monitor 选择 + 前端换算） | 已补齐 `restore_island_rect_on_startup` 按目标屏实际 `scale_factor` 换算落定物理宽高；仍待真实 100%+150% 双屏硬件环境实测 |
| T-05 | 几何双击闪动架构修复：双击小狗偶发向左上角闪动 / 位移；根因是多份真值相互覆盖 | 小狗跳位、向左上角闪动，影响日常体验 | 进行中（核心闪动已修） | Rust 几何入口 + `src/App.tsx` 锚点 | 已修复：① `LAST_SETTLED_ISLAND_RECT` 与 `LAST_OUTER_WINDOW_RECT` 分离（浮层/展开外框不再污染狗槽缓存）；② `expected_slot_from_state` 在浮层期优先认 `OVERLAY_SNAPSHOT`；③ 云朵气泡已开时双击不再误用放大窗口左上角；④ `set_monitor_preferences` 启动不清空位置；⑤ 按 `side/vertical` 隔离实测偏移并改测 `.island__collapsed--pet-only` 消除首开 ~5px 残差 + `SWP_NOCOPYBITS`。完整 `DogSlot` 单一真值终态见 [geometry-architecture.md](geometry-architecture.md) |
| T-06 | 窗口边缘缩放 + 尺寸持久化：希望能直接拖窗口边缘改大小，并记住上次尺寸 | 每次都要进设置里调，展开 / 收起尺寸不跟手 | 已完成 | 前端岛壳 + Rust 窗口几何 | 边缘拖拽缩放 + `island-size.json` 持久化 + 设置「恢复默认窗口大小」均已落地并验收 |
| T-07 | 切页签窗口上下移动：在待办 / 音乐 / 剪贴板 / 聊天等页签之间切换，窗口高度变化会带动窗口位置抖动 | 切换页签时小狗跟着上下跳 | 已完成 | 前端页签 + Rust 窗口尺寸 / 位置 | 展开态高度已与 tab 解耦（`UNIFIED_EXPANDED_ISLAND_HEIGHT = 520`），切页签窗口不动 |
| T-08 | 字体自定义：要能换界面与桌宠字体，且直接检测本机系统现用字体 | 手输字体名门槛高、容易输错 | 已完成 | `src-tauri/src/system_fonts.rs` + `src/SystemFontSelect.tsx` | 已改为自动检测 Windows 现用系统字体（`SPI_GETNONCLIENTMETRICS`）与本机全部已安装可用字体（`EnumFontFamiliesExW`），下拉即选即生效；说明见 [ui-fonts.md](ui-fonts.md) |
| T-09 | 实例联动下线待修复：双狗接话偶发问题，已用 feature flag 关闭 | 设置里的联动区块隐藏、联动不再说话（不报错、不崩） | 已定位待修 | 联动 `petLinkBus` + 设置页 | 下线提交 `fc5bb3a`：`PET_LINK_ENABLED=false`；设计与回开清单见 [multi-instance-linkage-design.md](multi-instance-linkage-design.md) |
| T-13 | 主窗口自身遇 WebView2 `ERROR_BUSY (0x800700AA)` 无自动恢复 | 上一实例退出慢或默认 `EBWebView` 被占时主窗口建不出句柄 | 已完成 | `src-tauri/src/webview_profile_guard.rs` + `lib.rs` | 建主窗口前做 `lockfile` 独占探测 + 3 级退避重试，仍被锁死或只读时自动切换 `<data_root>\webview2-fallback-N`，实机锁文件压测通过 |
| T-14 | 新手引导过于简陋、白底浅字看不清且无重开入口 | 新用户无法直观选形象、学手势或调外观，英文界面未翻译 | 已完成 | `src/OnboardingPanel.tsx` + `OnboardingPanel.css` + `i18n` | 重构为高对比度浅色云朵 6 步交互式向导（角色实时切换、经典/液态玻璃与停靠角预览、手势试玩台、百宝箱、热键录制重置、中英双语），并在两个设置入口均支持重新打开 |
| T-33 | 构建产物带出本机私有路径与 Strata 专用入口：模型启动器写死 `F:\Strata\bin\strata.cmd`，超时提示写死 `F:\Strata\...engine.log`；快捷方式扫描回退写死 `C:\Users\Administrator`；设置页还有「启动 Strata」专用按钮 | 发布包会暴露开发者本机盘符 / 用户名；换一台机器按钮无效或直接报错，不像通用产品 | 待做（2.0.9 必修） | 构建 / 打包 + `src-tauri/src/local_chat.rs` + `src-tauri/src/lib.rs`（快捷方式扫描回退）+ `src/LocalChatSettings.tsx` / `i18n` | 主人 2026-12-03 提出，2.0.9 要修。要求：① 构建产物里不出现本机模型路径、桌面 / 快捷方式绝对路径和 `C:\Users\<用户名>` 回退，改为运行时读环境变量 / 用户配置，缺失时给通用提示而不是猜路径；② 去掉 Strata 专属按钮和硬编码启动器，只保留通用「本地模型地址」；③ 发布前对 exe 做字符串扫描（`F:\Strata`、`C:\Users\`、本机用户名）作为验收项 |
| T-34 | 小狗聊天说话时偶发不弹气泡；多个气泡同时触发时没有串行机制，可能互相覆盖或直接丢失 | 聊天回复看不到、通知被吞，用户以为小狗没反应 | 待做（2.0.9 必修，待复现） | 前端气泡调度（`src/App.tsx` `showCloudBubble` / `applyPetOverlay`）+ 原生气泡窗（`src-tauri/src/lib.rs` `show_pet_bubble` / `src/PetBubble.tsx`） | 主人 2026-12-03 反馈，2.0.9 要复现并修。现有代码没有队列：`showCloudBubble` 在 `mode !== "collapsed"`、手动缩边、`bubbleOn` 关闭时直接 return；`applyPetOverlay` 每次调用都直接 `invoke("show_pet_bubble")`；`overlayHideTimerRef` 只有一个计时器，后到的气泡会覆盖前一条。要求改成串行队列：① 同一时刻只显示一条，按触发顺序排队，前一条 TTL 结束后再显示下一条；② 聊天流式增量只更新当前气泡，不重复入队；③ 审批 / 系统提示可设更高优先级，但不丢低优先级；④ 面板打开、缩边、快速连续触发都要有明确策略并写日志。验收：连续触发 5 条气泡按顺序完整展示、无覆盖无丢失；聊天气泡每次都能弹出 |
| T-35 | 豆包 CLI 聊天报「不接受这次的模型 / 强度参数」：当前模型名或推理强度 CLI 不认，聊天直接失败 | 用户按提示改了仍可能失败；模型 / 强度设置形同虚设 | 待做（2.0.9 必修，待复现） | 豆包 CLI 后端（`src-tauri/src/doubao_acp.rs` `resolve_model` / `resolve_effort`、`doubao_chat.rs`）+ 设置与聊天栏（`src/LocalChatSettings.tsx` / `src/petChatModelControls.tsx`）+ 错误映射（`src/chatGuard.ts`） | 主人 2026-12-03 反馈，2.0.9 要修。现状：`resolve_model` 只在 session 返回 `configOptions` 时校验，找不到就报错；`resolve_effort` 在 CLI 没声明 effort 时直接报错；两者在缺少 configOptions 时会把用户任意值原样交给 CLI，最终由 `chatGuard` 兜成通用文案。要求：① 复现时记录实际 model / effort、CLI 版本、session 的 model / effort 可选项与原始错误；② 模型设置改成从 CLI 实际列表选择（留空 = CLI 默认），不再让用户盲填；③ effort 只发 CLI 声明支持的值，不支持时自动回退「跟随 CLI」并提示，不硬失败；④ 缺 configOptions 时先用 `doubao model list` 校验或干脆不传；⑤ 错误文案带当前值与可用值，不只给通用指引。回归：换模型、换强度、旧版 CLI、空值四种场景 |
| T-37 | 桌宠界面小字说明过多：设置项、面板里堆了多行解释性 hint，主界面像说明书 | 界面拥挤、信息噪音大，用户找不到重点 | 待做（2.0.9 上线前必修） | 前端 UI 文案与 i18n（`src/*.tsx` 的 hint / description）+ `App.css` + `docs/` 使用手册 | 主人 2026-12-04 提出。要求：① 桌宠内部只保留短标签、单位、状态和必要错误；解释性段落（原理、推荐值、为什么）移到使用手册；② 不删破坏性操作确认、隐私 / 安全警告、空态行动指引；③ 每条 hint 最多一行，超出一律迁移；④ 新增 `docs/user-manual.md`（或并入现有使用说明）承接迁移内容，README 文档入口可查；⑤ 验收：常见窗口尺寸下不再出现成段小字，关键设置仍能看懂，QA 截图逐页核对 |
| T-38 | 2.0.9 设置打不开：点设置入口无反应 / 窗口不出 | 用户无法改模型、气泡、快捷键等任何配置 | 待做（2.0.9 阻断） | 设置入口 + `src-tauri/src/window_factory.rs` / `lib.rs` + 前端路由 | 主人 2026-12-04 反馈，要求副总监尽快处理。需复现：从岛内设置、托盘、快捷键三个入口分别点；记录窗口创建错误、WebView2 profile 锁、前端报错；修复后三个入口都要能打开，关闭再开不残留 |
| T-39 | 2.0.9 Orca 监控页「打开工作区」不可用：点击无反应 / 报错 | 无法从监控页进入对应工作区，Orca 插件核心操作缺失 | 待做（2.0.9 阻断） | `src/AgentConsole.tsx` / `src-tauri/src/orca_monitor.rs` + `orca` CLI 调用 | 主人 2026-12-04 反馈。需复现点击「打开工作区」的完整链路：前端 action → Rust 命令 → orca CLI / worktree 激活；记录退出码与 stderr；修复后至少验证一个真实工作区能打开，错误时有明确提示 |
| T-41 | 2.0.9 插件安装后自动占用主 Tab 栏 / 插件窗口：待办、音乐等页签旁会追加插件页签；视频插件还挤在插件窗口里，不能单独分出去，用户也无法按需隐藏 | Tab 栏和插件窗口都越来越挤，不想用的插件仍占入口，视频插件和插件管理混在一起 | 待做（2.0.9 上线前） | 插件中心 `src/PluginsPanel.tsx` + `src/VideoPage.tsx` + 主 Tab 栏 `src/App.tsx`（`island__tabs`）+ 插件清单 `plugin.json` / 本地偏好 | 主人 2026-12-07 提出，目标随 2.0.9 上线。要求：① 插件安装完成时提供「显示在主 Tab 栏」选择，默认不自动追加，之后可在插件卡片随时改；② 关闭后插件仍可从插件中心打开，不卸载、不停用；③ 待办、音乐等内置 Tab 与插件 Tab 共用一套显隐偏好，重启后保留；④ 至少覆盖 Orca 监控、关系、视频、抖音等 `ui: host` 插件；⑤ **当前视频插件（自动刷视频）也有同样问题：应单独分一个 Tab 或独立窗口，不要占用插件中心窗口**；插件中心只保留安装/管理入口，视频插件的登录、开始/停止、日志与状态条在独立页/窗内仍完整可用；⑥ 验收：安装新插件 → 选择不显示 → 主 Tab 栏不新增入口，插件中心仍可打开；重新勾选后入口恢复且重启不丢；视频插件能从独立 Tab/窗口打开，插件中心不再承载它的操作面板 |
| T-43 | 2.0.9 默认聊天模型改为豆包 CLI，未安装 / 未登录的用户没有可用入口：现在默认后端指向 CLI，但缺 CLI 时只会报错，用户不知道去哪装、怎么登录 | 新用户开箱聊天不可用，只能自己找 CLI，首启体验断掉 | 待做（2.0.9 上线前） | 聊天默认后端 + CLI 探测 `src-tauri/src/doubao_acp.rs` / `doubao_chat.rs` + 设置页 `src/LocalChatSettings.tsx` + 聊天页 `src/PetChat.tsx` / i18n | 主人 2026-12-07 提出，目标 2.0.9 上线；依赖 T-16 豆包 CLI 后端，和 T-35 的模型/强度错误同批修。要求：① 新装 / 重置设置后默认聊天后端为豆包 CLI；② 启动和打开聊天时探测 `doubao` CLI 是否存在、是否已登录，结果落到设置页状态；③ 未安装时给「安装豆包 CLI」按钮（打开官方安装说明或执行官方安装流程）与最短步骤；④ 未登录时给「登录豆包 CLI」按钮，登录完成回到应用自动复测，不要求用户重启；⑤ CLI 不可用时聊天页给明确引导，不弹通用失败，也不崩；同时保留切到本地模型 / DSH 的入口；⑥ 验收：干净机器无 CLI → 首启设置/聊天出现安装入口；装好未登录 → 出现登录入口；登录后自动变为可用并成功发一条消息；已装已登录的老用户升级后默认项不变，历史设置不丢 |
| T-44 | 2.0.9 右键小狗闪动 / 复位：收起态右键打开聊天页或浮层时展开首帧出现残影、闪动或「先缩回再弹开」；关闭回落、从聊天页收回后小狗回不到右键前位置，连续右键开合会累积漂移 | 右键入口每次都可能跳位，影响日常使用 | 进行中（`340269b` 已交付，QA PASS；随 2.0.9 总候选 Neon 总审） | 前端 `src/App.tsx` 右键入口 / 几何锚点 + Rust 窗口几何（`set_island_overlay` / 收起恢复）+ 气泡窗 `src/PetBubble.tsx`（如涉及） | 主人 2026-12-06 反馈。验收按 `docs/bug-acceptance-2026-11-17.md` B2-04 / B2-05 / B2-06：右键前记录 R0、展开后 R1、关闭稳定 500ms 后 R2，各边与 R0 偏差 ≤2px；连续 10 次右键开合后不累积漂移；无「先缩回再弹开」频闪、无残影 / 旧面板像素 / 空白块；右键打开聊天页收起后回原位。2026-12-07 副总监已将右键修复 `340269b` 并入 2.0.9 总候选 `6caf964`，集成 QA PASS（P0=0/P1=0）；老板拍板跳过分项 review，随总候选由 Neon 统一总审，合入 main 前仍需 Neon 通过与 Item #118 老板确认 |

## P2：待发布验证 / 增强

| 编号 | 现象 / 需求 | 影响 | 当前状态 | 归属模块 | 备注 |
| --- | --- | --- | --- | --- | --- |
| T-10 | 数据目录改到 `<exe>\data` + 视频浏览器 profile 迁出 C 盘 | 用户关心数据位置与 C 盘占用 | 已完成 | `paths.rs` + `video/browser.rs` | 便携 `data/` 与 `<data_root>\video-browsers` 迁移均已生效并释放 C 盘约 3.5 GiB，见 [data-directory-plan.md](data-directory-plan.md) |
| T-11 | 每日图文总结视频：把当天刷到的内容做成「封面 / 截图 + 文字要点 + 配音」的总结视频 | 目前只有文字小结，没有能直接发布的视频成品 | 待做 | 视频插件 + 新增渲染 / TTS 流水线 | 预研见 [research-daily-summary-video.md](research-daily-summary-video.md) |
| T-15 | Agent tab 改为 Orca 监控页（独立插件，接入 `orca` CLI）：展示审批 / 运行中任务 / 模型消耗；Orca 有新消息（审批 / 提问 / 任务完成等需要用户关注的消息）时，桌宠用气泡提示 | 审批消息只在 Orca 端可见，容易漏掉；现有实现仍是内置页、不可用额度未折叠，设置 / 工作区入口异常 | 进行中（返工开发交付，待 QA） | 新增 `orca` 监控插件 + `src/AgentConsole.tsx` / `src-tauri/src/agent_hub.rs` + 云朵气泡 | 主人 2026-11-30 提出；2026-12-03 明确 2.0.9 先上；2026-12-04 实测后要求返工：① 必须做成独立插件，不再只是 Agent tab 内置页；② 不可用模型的额度条目折叠 / 不显示，只展示可用额度；③ 工作区打开不可用（另见 T-39）；④ 设置打不开（另见 T-38）。⑤ 卡片排版继续调整：按插件形态统一重排卡片的信息密度、对齐与分组，先出截图给老板确认；2026-12-04 老板追加：2.0.9 小狗气泡要提醒 **Orca 消息**，不只待审批；新消息到达即提醒，同一消息只提醒一次，连续多条按 T-34 串行队列，点击气泡打开对应 Orca 会话。2026-12-04 开发交付 `e085352`（分支 `maolouis/t15-plugin-only`），待 QA Gate 1；排版仍挂起等截图确认；外部平台 token 仍按 T-12 不实现。2026-12-07 老板追加：Orca 的「已完成」与「Needs you」两类提示都必须弹桌宠聊天气泡，并在设置里提供两个独立开关（默认开启，可分别关闭），开关状态持久化；关闭后不再弹对应气泡，但 Orca 页内记录仍保留。 |
| T-16 | 桌宠聊天新增豆包 CLI 后端：聊天模型除 DSH / 本地模型外，可直接调用本机 `doubao` CLI 对话 | 现在只能选 DSH 或 OpenAI 兼容本地服务，本机已装的豆包 CLI 用不上 | 已完成（2026-12-03 复核通过并合入 2.0.8） | 桌宠聊天（`src/PetChat.tsx` + `src-tauri/src/doubao_chat.rs` / `doubao_acp.rs` / `doubao_stream.rs`）+ 模型设置 UI | 主人 2026-12-01 提出。已按 `doubao 2.38.4` 实测接入：聊天走 `doubao acp serve` ACP 客户端，不再走 `-p`（`-p` 的 `ask_risky` / `ask_always` 实测都会直接放行写文件，没有拒绝路径）；ACP 下权限请求一律 `reject_once`，收到任何 `tool_call` 立即 `session/cancel`，只读 `Read` 也拦得住；工作目录固定 `<数据目录>\doubao-chat`，无 `cwd` 覆盖；`session/load` 续会话，`session/set_config_option` 传 model/effort；启动 20s / 首正文 45s / 空窗 45s / 总 240s 超时，取消发 cancel + `taskkill /T /F`，部分正文保留；非零退出、`permission_denials`、`tool_result` 都有中文错误码。提交 `8466733`，文档见 [pet-chat.md](pet-chat.md)「豆包 CLI 工作方式」一节。2026-12-01 独立复审未放行：历史 `session/load` 回放隔离列为 P1 阻塞。同日 P1 修复已交付：分支 `maolouis/t16-acp-history-fix`（基线 `8466733`）提交 `65db433`，6 files +605/-164，覆盖历史回放隔离、本轮正文排除历史、历史失败 `tool_call` 不计入、本轮状态重置、`tool_call` 取消与 permission 拒绝；`cargo check`、`doubao_acp_selftest` 10/10、`cargo test --test doubao_acp_turn` 12 passed、`tsc`、`vite build` 均通过，未改文档 / 版本 / 未 push。等研发总经理最终复核通过后才转已完成。2026-12-02 QA 任务 `task_b7c15b96668d` 已在 Run 侧结算为 completed、QA 结论写入 Item 16。2026-12-02 功能 QA 通过，随后由 `maltese-review` 完成代码整体框架审查（审查只做框架，不做功能验收与测试复审），QA 报告见 `E:\Maltese\Maltese\t16-qa-artifacts\T-16-functional-QA-report.md`，本条转已完成；审查发现 3 项不阻塞上线的 P2 风险另列 T-22–T-24。2026-12-02 研发侧按 D6 合格收口，**完成不代表发版许可**，发布仍走独立发版流程。2026-12-03 复核 APPROVE WITH NOTES，T-16-R1 五档强度（`15e70f1`）与 T-16-R2 人设开关（`79d73af`）随本批合入 `main f96916e`；Node 342/342、`doubao_acp_turn` 14/14、`chat_persona_contract` 2/2。 |
| T-17 | 快捷面板的快捷方式自动分类：参考手机文件夹，把快捷方式收进可命名的分类文件夹，并支持用户手动改分类 | 快捷方式一多就整页平铺，找得慢；目前只有拖动排序，没有分组 | 待做 | 快捷面板（快捷入口组件 + 本机 `localStorage` 快捷方式数据） | 主人 2026-12-01 提出。现状见 README「快捷面板」：快捷方式按规范化路径存 `localStorage`（`tool:<id>` / 路径），支持拖动排序；实现需新增分组数据（名称 / 图标 / 排序）、兼容旧数据（未分组进「未分类」），并设计自动分类依据（可执行名、窗口类别、商店应用 AppID）与拖入 / 拖出文件夹的交互 |
| T-18 | 双狗同框素材情绪不对称：小鸡毛哭的画面里，小白在发射爱心；难过 / 安慰场景会轮播到偏欢快的同框帧 | 情绪表达错位，「小鸡毛哭」被读成撒娇或玩笑，联动观感更怪 | 已完成（85730dd，已合入 2.0.8） | 双狗素材选择（`src/petCharacters.ts` 的 `duo` 池）+ 双狗剧本场景绑定（`src/petLinkScript.ts` / `App.tsx`）+ `assets/pets/chars/shared/*` 素材分组 | 主人 2026-12-01 反馈，示例为小鸡毛哭泣状态。单角色池已不混播同框帧（2026-11-17 去重后生效），本条是 `duo` 池内部的配对问题：需要给 shared 素材补情绪 / 场景标签（同悲、安慰、开心、玩闹），剧本场景只取同情绪素材，缺素材时宁可回退单角色帧也不跨情绪拼图。2026-12-01 研发侧已排入返工；同日提交 `85730dd`（动作优先 + idle 多状态情绪修正）：同情绪帧先在目标动作池里取，带爱心的帧不进难过 / 安慰 / 安静场景，缺同情绪素材时回退单角色帧；标签映射与需复核帧见分支 `maolouis/t18-duo-fix-review-findings` 的 `docs/pet-characters.md`「双狗同框情绪配对（T-18）」；已合入 2.0.8 |
| T-19 | 本地 DSH 后端调用失败：聊天模型选 DSH 时调不通 | DSH 链路实际不可用，只能用本地模型；默认后端体验受损 | 进行中（T-19-S1 已完成并合入 2.0.8；T-19-S2/S3 待做） | 桌宠聊天（Rust `dsh_chat` / `src/PetChat.tsx`）+ DSH CLI 探测与登录态 | 主人 2026-12-01 反馈，未给具体报错。排查顺序：`MALTESE_DSH_CLI` 指向的 `dsh.cmd` 是否存在、`dsh --version` 能否跑、登录态与 headless 凭据 patch 是否生效，再看 [pet-chat.md](pet-chat.md) 「DSH 工作方式」一节的已知错误码。2026-12-03 T-19-S1 已完成并合入 2.0.8：13 个 DSH_* 错误码、`sanitizeDshDiagnostic` 脱敏与 `PetChat.tsx` 调用点 `backend` 已落地 |
| T-20 | 公开服务器方案预研：为多端与远程能力准备一套稳定、可公开访问的服务器 | 现在所有能力都在本机，换设备或跨端使用没有依托 | 待做（预研） | 部署与分发（[distribution.md](distribution.md)）+ 新增服务端 | 主人 2026-12-01 提出。范围含域名与证书、部署形态（自建 VPS / 托管）、鉴权与多端同步、成本与合规；先出预研文档给结论，不直接开工 |
| T-21 | 多端版本：macOS / iOS / Android 小狗，手机端功能与桌面端保持一致，并在手机桌面显示 GIF | 目前只有 Windows 版，手机端无法常驻、也不能在桌面互动 | 待做（预研） | 跨端（Tauri 2 可出 macOS；iOS / Android 需评估）+ 移动端桌宠渲染 | 主人 2026-12-01 提出。关键约束：iOS 桌面不放自绘动画，只能走 WidgetKit 时间线逐帧或 Live Activity；Android 可用 App Widget 逐帧、动态壁纸或悬浮窗。功能一致性要先列桌面端能力清单再裁剪；渲染与同步方案依赖 T-20 |
| T-25 | 气泡待机弹出抖动：从待机状态弹出云朵气泡时会抖一下或落位偏移 | 每次弹出都像窗口在闪，影响观感 | 已完成（2026-12-03，49c7e16 合入 2.0.8） | 前端气泡窗口（`src/PetBubble.tsx` + `App.tsx` 气泡定位） | 主人 2026-11-28 提出，README 已列但未进 TODO。需先抓弹出前后的窗口位置日志，确认是前端动画还是原生窗口落位；修复后补一条待机弹出回归 |
| T-26 | 小红书 / 抖音视频插件完善：评论链路和每日已看视频总结图文的自动发布还不完整 | 刷视频只能采集和小结，评论与自动发布仍有断点 | 进行中 | `src-tauri/src/video/` + `src/plugins/video/` | 主人 2026-11-28 提出；与 T-02（小红书评论）、T-03（B 站账号限制）、T-11（每日总结视频）合并跟踪，不重复开项 |
| T-27 | 移除桌宠悬停操作提示：鼠标浮在桌宠上时会显示操作提示 | 提示挡住小狗，且和右键 / 双击手势重复 | 待做（2.0.9 优先） | `src/App.tsx` 悬停层 + `App.css` | 主人 2026-11-28 提出；2026-12-03 追加要求 2.0.9 先上。已定位到 `src/App.tsx:2089` 桌宠 `<span role="button">` 的 `title="单击切换下一张表情，双击打开互动面板，按住左键拖动换位置"`，这是系统原生悬停 tooltip；删除该 `title` 即可，不影响 `aria-label={collapsedLabel}`。验收：鼠标在桌宠上停留不再出现任何提示浮层或文字 |
| T-28 | GIF 镜像选项：设置里新增桌宠 GIF 水平镜像 | 想让素材朝向和真实动作一致时无法调整 | 待做 | `src/PetGifRotationSettings.tsx` + GIF 渲染 | 主人 2026-11-28 提出。当前只有 Bongo 的 `bongoMirror`，桌宠 GIF 没有镜像配置；需确认镜像是否只影响显示、不影响点击热区 |
| T-29 | 表情轮播快捷打开目录：在表情轮播里加按钮，一键跳到 GIF 存储路径 | 想替换或整理 GIF 时要手动找目录 | 待做 | `src/PetGifRotationSettings.tsx` + 路径命令 | 主人 2026-11-28 提出。当前设置页没有打开目录入口；需区分内置素材目录和自定义 GIF 目录，避免把安装目录暴露成可写入口 |
| T-30 | 状态与气泡文本融合的 GIF 轮播解耦：按状态和气泡文字共同影响轮播的逻辑要独立成模块 | 轮播逻辑和气泡文案耦合，改一处容易影响另一处 | 待做 | `src/petGifRotation.ts` + 气泡文本 | 主人 2026-11-28 提出。`petGifRotation.ts` 已是独立模块，但「气泡文字影响轮播」尚未实现，需先确认产品口径再拆接口 |
| T-31 | 关系插件：关系连接上的双方各自看到对方小狗的状态，可加入群组聊天，并支持喝水 / 下班 / 起立提醒；服务端采用 Cloudflare Workers 免费信令/状态中转 + WebRTC P2P 兜底 | 目前只有单机桌宠，没有双人关系和群组场景 | 进行中（预研） | 新增关系插件 + 服务端（Cloudflare Workers）+ 消息推送；复用现有桌宠状态与气泡能力 | 主人 2026-12-02 提出，优先级最高；同日确认立即启动，目标随 **2.0.9** 发版。范围：好友 / 关系绑定与鉴权、双方小狗状态同步（只同步状态，不同步聊天正文）、群组与群聊、定时提醒（喝水 / 下班 / 起立，支持自定义时间与免打扰）、离线与重连。依赖 T-20 公开服务器方案；Cloudflare Workers 免费额度、信令/状态中转与 WebRTC P2P 兜底待预研确认。预研文档计划 `docs/research-relationship-plugin.md` |
| T-32 | 抖音开放 CLI 插件：接入官方 `douyin-open-cli`，可登录并指定要运营的账号，读取并展示该账号的运营数据 | 现有抖音能力只覆盖本机浏览/互动，缺少「指定账号 + 运营数据」的账号级能力 | 待做（预研） | 新增 `douyin-open-cli` 插件（Windows 安装/扫码登录）+ 账号数据面板；复用现有插件框架与面板 | 主人 2026-12-03 提出，目标随 **2.0.9** 发版。官方安装指南：`https://lf-aihub.douyinpic.com/obj/developer/douyin-open-cli/douyin-open-cli-installation-guide.md`。已确认能力：Windows 免管理员安装、`auth login` 扫码授权（可 `--begin`/`--complete` 非阻塞）、`video list` 等命令。待预研确认：运营数据具体命令面（账号信息、作品列表、播放/点赞/评论/分享/粉丝等）、是否支持多账号隔离与切换、发布/评论等写操作是否需要 `--yes` 二次确认、令牌与登录态存放（不落明文）、以及官方 CLI 的权限范围与配额 |
| T-36 | 原生桌宠 Phase 2：主桌宠与云朵气泡改为 Direct2D 原生渲染，展开面板 WebView2 按需挂载、闲置回收 | 现在待机仍常驻 WebView2 进程，内存占用高，DWM / 显卡驱动重置后可能闪烁重建 | 待做（2.1.0） | 原生桌宠 + `native_cloud_bubble` + `WebViewLifecycleManager`；方案见 [architecture-native-pet-refactor-plan.md](architecture-native-pet-refactor-plan.md) | 主人 2026-12-04 拍板排进 **2.1.0**，只做 Phase 2，不含 Phase 3（Bongo / 陪伴狗 / 跟随宠）与 Phase 4（App.tsx / lib.rs 模块化收官）。范围：Win32 + Direct2D + DirectWrite + `UpdateLayeredWindow` 接管收起态主桌宠、双狗合成与 `mode="cloud"` 气泡；`petVitals`、睡眠缩边、全屏避让、闲逛、消息/音乐/剪贴板/待办提醒触发器下沉 `pet_daemon`；废除 `bubble` 预热，主面板改按需挂载并在闲置 TTL 后 `destroy()`。必须带 Feature Flag 一键回滚。验收门禁：单宠默认待机 `msedgewebview2.exe` = 0、整树 Private Bytes ≤ 30 MB、原生首帧 p50 ≤ 65ms / p95 ≤ 120ms；DWM 重启与 GPU 驱动重置 0 闪烁；单击 / 双击 / 右键 / 拖动 / 双狗互动 / 气泡行为不回退。Phase 2 本体未开工，Phase 1 只落了部分状态与几何底座 |
| T-42 | Orca 插件（豆包 CLI）打通小狗聊天与指定 Orca bot：选择 Orca 中某一个 bot，小狗聊天可收发该 bot 会话消息；bot 会话有新消息时小狗气泡提醒，点击打开对应 Orca 会话 | 现在小狗聊天和 Orca bot 会话彼此隔离，bot 回复只能去 Orca 看，容易漏消息 | 待做（2.1.0） | Orca 插件 `examples/plugins/orca-monitor` + `src/AgentConsole.tsx` + `src-tauri/src/orca_monitor.rs`；小狗聊天 `src/PetChat.tsx` + `src-tauri/src/doubao_chat.rs`；气泡调度 `src/App.tsx` / T-34 | 主人 2026-12-07 提出，目标 **2.1.0**。范围：① 从 `orca bot list` 选择一个 bot 绑定到小狗聊天，可随时切换/解绑，不新建 bot；② 小狗聊天发出的消息进入该 bot 会话，bot 回复回到小狗聊天；③ bot 会话产生新消息时小狗气泡提醒，同一消息只提醒一次，连续多条走 T-34 串行队列，点击气泡打开对应 Orca 会话；④ 只处理用户明确绑定的 bot，不读取其他 bot 会话；⑤ 待确认：复用 bot 现有会话还是新建专用会话、小狗聊天是否允许直接发消息、消息正文落盘与脱敏、断线重连与多窗口去重。验收：绑定真实 bot → 小狗发一句 → Orca 端收到并回复 → 小狗显示回复；bot 主动发消息 → 小狗只提醒一次 → 点击进入对应会话 |

## 后续风险（T-16 审查发现，P2 · 不阻塞上线）

| 编号 | 风险 | 影响 | 当前状态 | 归属模块 | 备注 |
| --- | --- | --- | --- | --- | --- |
| T-22 | `AcpTurn` 缺显式 `session/load` 回放边界 | 历史回放与当前轮次的边界依赖约定，极端会话可能把旧内容带进当前轮 | 待做 | `src-tauri/src/doubao_acp.rs`（`AcpTurn`） | 2026-12-02 T-16 框架审查发现；建议补显式边界校验与回归用例 |
| T-23 | Rust 侧 240s 与前端 300s 总超时不一致 | 两端对「多久算超时」口径不同，界面状态可能与实际终止点错位 | 待做 | `src-tauri/src/doubao_stream.rs` / `doubao_chat.rs` / `src/PetChat.tsx` | 同上；建议收成单一常量，或前端从后端读取上限 |
| T-24 | `CHAT_CANCELS` 进程级 `HashSet` 无 TTL | 长时间运行后取消标记只增不减，可能误伤同 id 的后续请求，并缓慢占用内存 | 待做 | `src-tauri/src/doubao_stream.rs`（`CHAT_CANCELS`） | 同上；建议加 TTL 或按请求生命周期清理 |

## 阶段 C 审查 P2（c8efdb1 · 不阻断本次验收）

| 编号 | 风险 | 影响 | 当前状态 | 归属模块 | 备注 |
| --- | --- | --- | --- | --- | --- |
| C-P2-1 | `schedulePostFirstFrameMigration` 丢弃 `blocked` / `localOnly` / `pendingConfirmation` 结果，只保留异常日志 | 迁移失败状态对 UI 与诊断不可见，用户只看到「没反应」 | 待做 | `src/stateMigrationClient.ts:737-755` | 2026-12-02 阶段 C 独立复核发现，来源 `c8efdb1`；不影响本次验收 |
| C-P2-2 | 永久 `not_adopted` / `stale_*` 拒绝仍按 300ms 无限重试，无退避、上限或熔断 | 持续空转与日志噪声，异常场景无法自愈 | 待做 | `src/stateSyncDomainController.ts:51,82-109,149-152` | 同上 |
| C-P2-3 | 桥二次安装只检查 `authorization` 是否存在，未再次校验四字段非空 | 异常调用可能覆盖有效 capability | 待做 | `src/stateSyncBridge.ts:729-733` | 同上 |
| C-P2-4 | legacy adopt 分支未校验 `input.process_epoch == self.process_epoch` | 错误 caller 可能覆盖同一 `clientId` 的授权 | 待做 | `src-tauri/src/migration_coordinator.rs:1513-1537` | 同上；条件性 P1 的开关风险见 [releases/phase-c-c8efdb1-notes.md](releases/phase-c-c8efdb1-notes.md) |

## 已评估 · 暂不实现

| 编号 | 现象 / 需求 | 影响 | 当前状态 | 归属模块 | 备注 |
| --- | --- | --- | --- | --- | --- |
| T-12 | Agent 控制台的外部 CLI / 平台用量：想统计 Codex、Claude Code、豆包、ChatGPT 网页等的 token 用量 | 当前只覆盖我们自己发起的调用，外部平台用量缺失 | 已评估 · 暂不实现 | Agent 控制台 usage 记录 | 结论：外部平台 token 数基本拿不到；研究见 [research-external-token-usage.md](research-external-token-usage.md) |

## 怎么维护这张清单

1. 修完一条就改「当前状态」，不要删行，保留历史口径；
2. 新增待办沿用 `T-编号` 递增，写清现象 + 影响 + 归属模块；
3. 提交信息用 `docs:` 前缀，代码改动不要混进本文档；
4. 只有「已复现 / 已确认」的才进清单，传言和想法先放会话里。
