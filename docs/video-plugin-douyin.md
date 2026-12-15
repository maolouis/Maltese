# 抖音采集契约（T-50 P1：URL / 作品 ID / 详情类型）

> 目标版本 2.0.12（P1 **未升版本号**，只本地 commit）。研究依据：`research-t50-douyin.md`。
> 代码：`src-tauri/src/video/{douyin,extract,queue,adapter,model,session}.rs`。

## 一、边界

- 新增纯逻辑模块 `video/douyin.rs`，只服务抖音：详情 URL 识别/规范化、作品 ID、
  详情类型。B 站 `BV`/`av` 与小红书 `/explore/<id>?xsec_token=…` 的规则不经过它。
- `session.rs` 不加平台分支，只把 `detail_kind` 原样写进 `ContentItem`；
  平台差异停留在 `adapter`（页面脚本）、`extract`（canonical/伪条目）、`queue`（去重/导航）三处。
- 老板拍板：抖音**继续关闭自动点赞与收藏**，`DOUYIN.interact_script` 对 Like/Favorite
  都返回 `None`；只保留采集、小结、预演、确认后评论。

## 二、详情 URL

只认两种作品路径（host 白名单 `www.douyin.com` / `douyin.com` / `m.douyin.com`）：

- `/video/<digits>` → `DouyinDetailKind::Video`
- `/note/<digits>` → `DouyinDetailKind::Note`（图文）

规范化规则：

- 接受 `http(s)://`、协议相对 `//host/…`、站内相对 `/video/…`；host 大小写不敏感，
  端口/末尾点忽略；统一输出 `https://www.douyin.com/<kind>/<id>`；
- 剥离 query 与 fragment，允许末尾斜杠；id 取 5–32 位纯数字；
- **保留 `/note/` 原始路径，绝不改写 `/video/`**（改写会把图文导航到错误作品）；
- 拒绝：首页 `/`、`/discover`、`/search/…`、`/user/…`、`/live/…`、`/hot`、`/rank`、
  `/follow`、`/collection/…`、`/music/…`、短链 `v.douyin.com/…`（需跳转，离线不猜）、
  非数字 id、`/video/`（缺 id）、`/video/<id>/comment`（多余路径段）。

## 三、ID 与去重

- 队列去重 id 带详情类型：`video:730…` / `note:730…`；
  `itemKey` 由该 id 派生，所以同号 video 与 note 是两条，不撞键；
- `canonical_video_url` 保留 kind；裸数字 id 沿用旧行为（`/video/<id>`），旧队列/旧接口不破；
- URL 命中判定：两边都带 kind 时严格比较（`note:` ≠ `video:`）；任一侧是裸数字时
  退化为数字比较，兼容外部只传纯 id 的调用。

## 四、字段

`PageFacts` / `ContentItem` 新增（`serde(default)`，旧会话反序列化为 `None`）：

| 字段 | 说明 |
| --- | --- |
| `detail_kind` | 抖音专用：`video` / `note`；其它平台 `None` |

与小红书 `note_type`（`image`/`video`，描述载体形态）是两套语义，**不共用、不互转**。
`extract.rs` 的 `RAW_FIELDS` 白名单同步加入 `detailKind`。

## 五、图文不被误过滤

图文页面没有 `<video>`，时长为 0 是结构性缺失。对抖音 `note`：

- 跳过「短时长 + 无作者 = 伪条目」（`short_without_author`）；
- 跳过「标题/标签含直播·广告且无时长」的视频规则。

正文摘要/封面缺失等其它伪条目规则仍然生效。采集脚本从 `pathname` 同时匹配
`video|note` 并带出 `detailKind`；候选脚本同时收 `/video/` 与 `/note/` 链接，
host/路径合法性仍由 Rust 侧统一校验。

## 六、测试与已知遗留

- P1 新增 21 条 Rust 单测（`douyin` 16 条 + adapter/extract/queue 5 条），覆盖：
  `/video`、`/note`、query/fragment/末尾斜杠、首页/搜索/用户页/直播拒绝、
  itemKey 不冲突、图文不被伪条目误删、B 站 `BV`/`av` 与小红书 `xsec_token` 回归。
- `cargo test --lib video`：205 passed / 7 failed。这 7 条在基线 `2956925`
  上同样失败（已 stash 复跑核对），属基线遗留，非 P1 引入：
  - 5 条夹具用了非法 BV 号（`BV1`/`BV1xx`）且部分断言停留在旧观看时长规则：
    `adapter::classifies_four_page_kinds`、`extract::strips_query_and_fragment_from_url`、
    `session::{same_item_is_merged_not_duplicated,like_signal_is_monotonic,seek_jump_records_signal_without_watch_time}`；
  - 2 条依赖真实 Chrome/本机数据目录：`browser::{launch_without_browser_returns_stable_code,migrate_profiles_copies_then_renames_legacy}`。
  - 建议单开夹具修复任务，由 QA 决定是否把「本机无浏览器」改成可注入的探测接口。
- `pnpm exec tsc --noEmit` 通过；`node --test tests/video-*.test.mjs` 44/44 通过；
  `node scripts/verify-parity.mjs` 17/17 通过。

## 七、下一阶段（P2 起）

### T-50 P6 feed 状态探针

Feed 补货会在读取候选链接前执行适配器的只读 `extract` 探针。验证码、滑块或风控特征立即以 `RISK_CONTROL` 停机；明确登录墙以 `LOGIN_REQUIRED` 停机并提示人工登录。探针覆盖抖音根路径、`/discover` 与站点重定向后的 `/jingxuan`，不执行点击、OCR、滑块或 token 注入。

`video_probe_channels` 接收当前平台并返回平台能力矩阵；抖音仅 CDP 为 `full`，其他通道降级为 `basic`。前端自检结果会在短时间内保持可见，避免被后台诊断日志覆盖。无候选三次结束时使用 `noCandidates` stop reason；启动时会把平台通道能力写入会话。

feed 虚拟列表与滚动采集、保守风控探针（验证弹层即停）、评论预演与平台回执校验
（无回执时截屏回读或按文本前缀 + 作者/时间灰度确认）。P1 只交付 URL/ID/类型契约。


## P2/P3 feed ?????

????????????????? `/video/<digits>`?`/note/<digits>` ????? hydration ???Rust ??? `parse_detail_url` ????/???? `video:`/`note:` ??????? 50 ??????????????????????????? Feed?????????? `NO_CANDIDATES`????????

????????????????????????????????????????????????????????????????? `RiskControl`????? URL ?? `RISK_CONTROL` ????????????????????


B 站、抖音和小红书均需在隔离专用浏览器中人工扫码登录后才能采集。等待登录超时后停止；若出现验证码、滑块或风控则立即停止。

Feed 和详情页读取前先观察完整加载后的页面三秒，期间持续检查风控；文档切换或重新加载会重新计时，最后读取时再次检查风控和文档身份。此窗口只能覆盖观察期间出现的信号，并不保证发现任意延迟出现的风控。自检矩阵直接展示各通道名称、后端报告的能力等级及受限原因，结果与诊断轮询分开保存。

## 八、精选页（`/jingxuan`）登录探针与候选适配

- 登录探针（`src-tauri/src/video/login_probe.js`）：抖音新版 `/jingxuan` 与 `/video/<id>` 详情页不再暴露 `window.__INITIAL_STATE__`，顶栏已登录头像位于 `header` / `#douyin-header` / `#douyin-header-menuCt` 内的 `a[href*="/user/self"]`（`href` 为 `/user/self` 或 `//www.douyin.com/user/self`）下含可见 `img` 或 `[data-e2e="live-avatar"]`。探针严格限定在顶栏作用域且校验链接归属 `(www.|m.)?douyin.com` 的 `/user/self`，绝不把左侧栏「我的」纯文本入口或详情页视频作者头像误判为已登录。
- `interactive` 就绪门禁（`src-tauri/src/video/session/login.rs`、`login_probe.js`）：当 `/jingxuan` 保持 `document.readyState === "interactive"` 但探针已明确返回 `loggedIn=true && !loginWall && !captchaVisible && !riskBanner` 时，`ready_for_read` 允许在满足 3 秒风控静默观察窗后放行采集，避免在 `awaitingLogin` 死等 120s；`loading` 与未登录/风控状态仍严格拦截。
- 候选链接与内层容器翻页（`src-tauri/src/video/adapter.rs`）：`/jingxuan` 瀑布流视频卡片为带 `href="//www.douyin.com/video/..."` 属性的 `div`，`DOUYIN_CANDIDATES` 同步查询 `[href*="/video/"],[href*="/note/"]`；`DOUYIN_CANDIDATE_NUDGE` 优先向上查找承载视频卡片的内层可滚动容器（而非左侧栏或 `window`），以 `window.scrollBy` 兜底。
- 详情抽取增强（`src-tauri/src/video/adapter.rs`）：`DOUYIN_EXTRACT` 兼容 `[data-e2e="user-info"] a[href*="/user/"]` 与 `description` 兜底解析作者，解析 `likeCount`/`collectCount`（支持万/千），并过滤 `jxWeakBtnBg`/图标/表情等 UI 资源，优先从 `video.poster`、`og:image` 与 `lark:url:video_cover_image_url` 获取真实视频封面。
- 评论占位激活与独立回读（`src-tauri/src/video/comment.rs`、`session.rs`）：`DOUYIN_COMMENT_TEMPLATE` 先点击 `.comment-input-inner-container` 激活编辑器；检测到 Draft.js（`.public-DraftEditor-content`）时不强改 DOM，返回 `needs-trusted-input` 交由 `session.rs` 走 CDP 可信点击 + `Input.insertText` + `.commentInput-right-ct` 发送图标点击（Enter 兜底）。`SessionEngine::run` 在触发真实评论（`!dry_run`）后会等待评论发送与独立回读任务完成（或 `stop` 信号中断）再切页，并在发送/回读前后通过 `url_matches_video_id` 校验仍在同一目标视频页；`COMMENT_SUBMIT_PROBE_JS` 与 `verify_comment_readback` 扫描全部可见 `[data-e2e="comment-item"]`（不局限于 `items[0]`，且仅靠 `listDelta > 0` 不匹配正文不会放行），确保热门/置顶排序下位于非首条的新发评论也能准确判定 `verified=true`。

## 九、会话安全边界、实发授权与脱敏约定（P1-01..P1-08）

- 实发授权绑定（`VideoAutomationPlugin.tsx`、`config.rs`、`session.rs`）：修复「仅预演评论」复选框 `<label>` 绑定错位，新增绑定当前平台与账号的实发二次确认 `liveCommentConfirmation`；无显式确认一律保持预演；普通 `update_config` 或重复 `start` 不能升级运行中会话的实发权限，而开启预演或关闭 `autoComment` 会实时撤销等待中和生成中的自动评论任务。
- 目标/编辑器绑定与互锁（`session.rs`、`comment.rs`、`cdp.rs`）：自动评论与手动评论共用 `comment_exec_lock` 与 `CdpSession::connect_to_target(port, platform, targetId)` + `docId` 校验，拒绝覆盖已有用户草稿（`draft-present`），核验焦点与写入全文一致后再触发所属容器内的提交按钮；回读核验统一要求同页、同 `docId`、编辑器存在且清空、完整正文与新增/唯一回执证据，未通过否决门时记录「已尝试，未验证」而不自动重发。
- 跨站导航、账号归属与端口所有权（`model.rs`、`queue.rs`、`browser.rs`）：所有平台导航/兜底链接强制 HTTPS + 平台精确 host + 类型化作品键校验；显式传入未知账号直接报错不退回默认档案；`9333–9338` 端口清理仅关闭确认归属当前隔离 `profile` 的实例，外部浏览器仅记录 `PORT_CONFLICT`。
- 风控终止、运行代隔离与脱敏白名单（`session.rs`、`store.rs`、`extract.rs`）：`run_id` + `OwnedBrowser` 防止旧任务/旧实例越权干扰或留下 `running=true` 僵尸态；`xsec_token`、query 参数、原始按钮/文档 HTML 与非白名单 `diag` 对象禁止落盘或写入诊断日志。
