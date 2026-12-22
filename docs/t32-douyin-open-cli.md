# T-32 抖音开放 CLI 插件 · 只读预研与命令面清单

日期：2026-12-04
分支：`maolouis/t32-douyin-open-cli`（基线 `main b344a05`）

## 1. 本机现状

| 项 | 结果 |
| --- | --- |
| CLI 是否安装 | 已安装，`where douyin-open-cli` 命中 |
| 可执行文件 | `%LOCALAPPDATA%\douyin-open-cli\bin\douyin-open-cli.exe` |
| CLI 版本 | `0.0.39`（`douyin-open-cli --version`） |
| 官方最新版 | `1.0.4`（`self update --check` 返回 `update_available=true`） |
| 配套 Skill | `%USERPROFILE%\.agents\skills\douyin-open-cli\`（15 KB 的 SKILL.md + references） |
| 登录态 | 有效（`auth status` → `credential_status=valid`，全部默认 scope 已申请） |
| 账号数据 | `user profile`、`video list`、`video get`、`comment list` 均返回真实数据 |

> Windows 官方说明：暂不支持 `self update` 自升级，更新走 `install.ps1 -Force -AddToPath`。

## 2. 命令面（本机实测）

### 2.1 安装与版本

| 命令 | 用途 | 关键输出 |
| --- | --- | --- |
| `install.ps1 -AddToPath` | 官方安装脚本，免管理员 | 安装 CLI 到 `%LOCALAPPDATA%\douyin-open-cli\bin`，Skill 到 `%USERPROFILE%\.agents\skills\douyin-open-cli`，只追加用户级 PATH |
| `--version` | 版本 | `douyin-open-cli version 0.0.39` |
| `self update --check` | 检查更新（联网，只读） | `data.current_version / latest_version / update_available / updated` |

### 2.2 登录

| 命令 | 用途 | 关键输出 |
| --- | --- | --- |
| `auth status` | 只读检查本地票据 | `logged_in / credential_status / open_id / expires_at / token_expired / reauthorization_required / missing_scopes` |
| `auth login --begin` | 非阻塞发起扫码 | 已登录时 `status=success, logged_in=true, reused=true`；待确认时 `status=pending, qr_image_path=<本地 PNG>, expires_at`，按 `retry_after_seconds` 轮询 |
| `auth login --complete` | 检查一次 pending | `status=pending/success`；成功后 `open_id` |
| `auth logout` | 退出并删除本地登录态 | 有副作用，必须显式确认 |

登录凭据存储：Windows 使用**注册表 + DPAPI**；不输出、不落明文 token。
`DOUYIN_OPEN_CLI_AUTH_DIR` 会切到**未加密文件**存储，本插件不使用该变量。

### 2.3 账号资料

| 命令 | 用途 | 关键字段（`data.data` 下） |
| --- | --- | --- |
| `user profile` | 当前授权账号资料 | `UserInfo.OpenUid / Nickname / Signature / AvatarLarger.UrlList[0] / UniqueId / ShortId / FollowerCount / FollowingCount / AwemeCount / TotalFavorited` |
| `user follower-count` | 当前粉丝数 | `data.data.follower_count`（profile 已含同名字段，面板只用 profile 一次请求） |

### 2.4 作品与互动数据

| 命令 | 用途 | 关键输出 |
| --- | --- | --- |
| `video list --count N`（N≤30） | 自己的作品列表 | `data.data.ItemIds[] / Cursor / HasMore`；实测 `AwemeList` 为空，需再取详情 |
| `video get --data {"VideoIds":[...],"PackLevel":3}` | 作品详情（每次≤20 个 ID） | `VideoInfo.<id>.ItemInfo.BaseInfo{Id,CreateTime(秒),ItemTitle,Desc}`；`ItemInfo.VideoInfo.Cover.UrlList[0]`；`ItemInfo.StatisticsInfo{CommentCountI64,DiggCountI64,ShareCountI64,CollectCount}`；`ItemInfo.ShareInfo.Url` |
| `comment list --video-id ID --page-size N` | 作品评论 | `data.http_responses[0].body.data{total,has_more,cursor,comments[]}`；单条评论含 `cid / text / create_time / digg_count / user.nickname / user.avatar_thumb.url_list[0] / reply_id / reply_comment[]` |

**播放量结论**：`video get` 在 PackLevel 3/4 均只返回评论、点赞、分享、收藏四项统计，**没有播放量字段**。面板按「CLI 实际可读字段」展示，播放量标注为不可读，不猜测。

### 2.5 写操作

| 命令 | 用途 | 确认要求 |
| --- | --- | --- |
| `comment reply --video-id ID --comment-id CID --text TEXT` | 回复评论 | 2.1.1（T-61）起只走「回复提案 → 面板确认卡勾选确认 → 唯一写路径带 `--yes` → 回读」；旧 `douyin_cli_comment_reply` 自证写入口已锁定为 `LEGACY_WRITE_DISABLED` |
| `comment create` | 发表一级评论 | 不开放；AI 指令白名单直接 `ACTION_NOT_ALLOWED` |
| `video upload` / `video publish` | 投稿 | 需要用户逐个确认文件、标题、话题、封面；本轮不开放，避免半成品入口 |

`--dry-run` 只是本地预览，不证明服务端接受参数；超时或 `WRITE_OUTCOME_UNKNOWN` 不做自动重试。

> T-61 补充：AI 只读指令协议（`maltese.douyin-ops/1`）、提案-确认-取消/过期状态机、
> 提交前复核、回读判定与旧写命令封禁详见 [t61-douyin-ops-mvp.md](t61-douyin-ops-mvp.md)。
> 真实回复需等待支持 `comment list` / `comment reply` 且能真实确认回读的兼容版本 CLI。

## 3. 面板设计

- **环境卡**：检测 CLI 路径/版本/Skill；未安装时给「安装 CLI」按钮（官方 `install.ps1`），已安装时展示版本与「检查更新」。
- **登录卡**：未登录 → 扫码；用 `--begin` 拿二维码 PNG（后端转 data URL 直接展示），用户点「我已扫码」后 `--complete`；pending 时按 `retry_after_seconds` 提示。
- **账号卡**：头像、昵称、抖音号、open_id、粉丝/关注/作品/获赞。
- **作品列表**：封面、标题、发布时间、点赞/评论/分享/收藏；播放量显示「CLI 未提供」。
- **评论面板**：按作品拉评论、可展开回复明细；回复只生成待确认提案，需到「AI 回复提案」确认卡核对账号/目标评论/全文并勾选确认，后端唯一写路径发送并尝试回读；回读不足时明确提示未验证、切勿重复发送。
- **多账号**：本地只保存账号公开资料（open_id、昵称、头像、抖音号、最近登录时间），不保存 token。切换账号 = 退出当前登录 → 重新扫码；登录后校验 open_id 是否与目标账号一致。
- **空态**：`CLI_NOT_INSTALLED` / `NOT_LOGGED_IN` / `INVALID_ARGUMENT` / `CLI_FAILED` 分别给出明确文案和下一步按钮，不显示空白面板。

## 4. 风险与未完成项

1. 本机 CLI `0.0.39` 落后于官方 `1.0.4`：已在隔离目录安装 `1.0.4` 做只读回归（`auth status` / `user profile` / `video list` / `video get` / `comment list` 字段一致），但真机升级仍走官方 `install.ps1 -Force`。
2. `video list` 只返回 ID，详情需要二次请求；批量上限 20，面板按 20 个一组串行取。
3. 播放量官方未开放，面板不伪造。
4. 视频投稿（上传/发布）不在本轮范围。
5. 多账号切换必须重新扫码（CLI 单实例单登录态、Windows 凭据在 DPAPI 中），不做明文 token 的多目录隔离。

## 5. 自测计划

- 只读实测：`auth status`、`user profile`、`video list`、`video get`、`comment list`。
- Rust 单测：JSON 解析（登录态/资料/作品/评论）、错误码映射、账号簿脱敏（含 token 字段的旧文件保存后必须被剥离）。
- 构建：`cargo check --tests`；`pnpm build`（tsc + vite）。
- UI 冒烟：未安装空态（临时改检测路径模拟）、已登录面板、评论确认框。
