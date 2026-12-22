# Maltese 插件

Maltese 的「插件」页同时管理内置功能和第三方插件。当前的「自动刷视频」就是
内置插件；第三方开发者不需要重新编译 Maltese，只要提供插件文件夹即可。

> 刷视频插件的实际用法（安装、首次登录、参数、在视频下评论、数据位置与故障排查）
> 见 [video-plugin-usage.md](video-plugin-usage.md)。
>
> 2026-11-17 起面板按 QA 反馈精简为「一行状态条 + 平台/登录 + 小结 + 高级设置折叠 +
> 评论折叠」，首屏只留必要控件；同一轮还修了「残留专用浏览器导致开始必失败 / 登录窗假成功 /
> 失败提示丢失 / 失败不写日志 / 0 条记成异常崩溃」。验收与处置记录见
> [qa-video-plugin-2026-11-17.md](qa-video-plugin-2026-11-17.md) §6。

## 插件目录

点击插件页的「打开插件目录」会打开：

```
%APPDATA%\<应用标识>\plugins\
```

每个插件是其中一个子文件夹，根目录必须有 `plugin.json`。也可以点击
「安装插件」，粘贴插件文件夹或 zip 路径，Maltese 会复制/解压到插件目录。

> 安装入口支持**文件夹或 zip**：zip 会解压后只取含 `plugin.json` 的那一层目录；
> 手动解压后再选文件夹也可以（文件夹里应直接看到 `plugin.json`）。

## plugin.json

```json
{
  "id": "hello-world",
  "name": "Hello World",
  "version": "0.1.0",
  "description": "一个最小插件示例",
  "author": "your-name",
  "homepage": "https://github.com/you/hello-world",
  "capabilities": ["process"],
  "actions": [
    {
      "id": "say-hello",
      "label": "打招呼",
      "description": "弹出一个小窗口",
      "command": "powershell.exe",
      "args": [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        "${pluginDir}\\hello.ps1"
      ]
    }
  ]
}
```

字段说明：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | 唯一标识，只能包含字母、数字、`.`、`_`、`-`，不能以 `.` 开头 |
| `name` | 是 | 显示名称 |
| `version` | 否 | 插件版本，默认 `0.0.0` |
| `description` | 否 | 插件说明 |
| `author` | 否 | 作者 |
| `homepage` | 否 | 项目地址，只用于展示 |
| `ui` | 否 | 插件自带页面的文件名（相对插件目录，例如 `index.html`）；有它时「打开」会加载这个页面 |
| `capabilities` | 否 | 能力声明数组；含可执行动作的插件必须声明 `process`。v1 未知能力忽略；v2 严格校验（见下文「2.1.1 插件安全契约」） |
| `actions` | 否 | 可执行动作列表；没有动作时插件只作为说明展示 |

每个 action：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | 动作唯一标识 |
| `label` | 是 | 按钮文字 |
| `description` | 否 | 悬停提示 |
| `command` | 是 | 要启动的可执行文件，例如 `powershell.exe`、`python.exe`、插件自带的 exe |
| `args` | 否 | 参数数组，不经过 shell，避免拼接注入 |

`command` 和每个参数里的 `${pluginDir}`（也兼容 `${plugin_dir}`）会替换成插件
所在文件夹的绝对路径，适合调用插件自带的脚本或资源。

## 能力声明（capabilities）

`capabilities` 是可选数组，老清单没有该字段时按空集合处理。宿主只把清单声明过的能力显示为可执行动作；v1 未知能力忽略，v2 对能力做严格白名单校验。

包含 `actions` 的插件必须显式声明 `process` 能力。该能力只表示插件请求启动本机进程，
不会提升权限；宿主仍按当前用户权限启动，并在插件卡片中显示安全提示。

刷视频插件当前声明 5 项：

| 能力 | 语义 |
| --- | --- |
| `autonomousBrowse` | 小狗用自己的浏览器实例看推荐流，不需要用户保持前台 |
| `collectFacts` | 采集标题、作者、时长、进度、标签与互动状态 |
| `interestScoring` | 按信号权重与用户画像判定强/弱兴趣 |
| `digestDelivery` | 整理成小结，经聊天与气泡回传 |
| `readOnlyInteraction` | 只读与护栏内的有限互动；不包含关注、评论、投稿、开播 |

「关注 / 评论 / 发布 / 开播」不在能力集合内，这是设计约束，不是缺失功能。

拓展表情包相关能力（T-67，详见 [sticker-pack-plugin.md](sticker-pack-plugin.md)）：

| 能力 | 语义 |
| --- | --- |
| `stickerPack` | 数据型表情包插件：在插件目录放 `sticker-pack.json` + GIF，只读覆盖层按状态/动作/情绪/贴纸追加帧；**不得**同时声明 `actions` 或 `process`（整包拒绝） |
| `stickerPackManager` | 表情包管理插件专用；仅 `id = sticker-pack` 且 `ui = host` 的插件有效，其它插件声明会被忽略并记 `manager-capability-ignored` |

## 插件自己的页面（ui 字段）

每个插件在「插件窗口」里有独立的一页，不再挤在插件中心的列表里：

- 第三方插件在清单里写 `"ui": "index.html"`，宿主就把插件目录里的这个文件装进
  iframe 显示。页面可以是任何前端技术写的静态文件，页面内的相对路径资源同样
  会从插件目录加载。
- **iframe 安全边界（2.0.9 起）**：第三方 HTML 的 sandbox 只有
  `allow-scripts allow-forms allow-popups`，**不再包含 `allow-same-origin`**。页面因此
  落在 opaque origin：拿不到主壳 `localStorage`，也不能用 `fetch`/XHR 读取
  `asset.localhost` 上的其它文件（包括 `data_root` 下的剪贴板历史、视频 profile、聊天记录）。
  相对路径的经典 `<script>` / `<link>` / `<img>` 仍可加载；`<script type="module">`、
  `import`、`fetch` 这类需要同源/CORS 的写法会被拦截，请内联或打包进单个 HTML，
  状态放在内存里（不要依赖 `localStorage`）。
- **iframe CSP（2.1.1 起，T-49）**：独立插件窗口、主面板动态 Tab、桌面固定窗三处 iframe 共用
  `src/plugins/pluginSandbox.ts` 的常量：`PLUGIN_IFRAME_SANDBOX = "allow-scripts allow-forms allow-popups"`
  与 `PLUGIN_IFRAME_CSP`。CSP 默认 `default-src 'none'`，只允许 `script/style/img/font/media` 从
  `http://asset.localhost`、`https://asset.localhost`、`asset:`、`data:`、`blob:` 加载自身与内联资源，
  `connect-src 'none'`、`frame-src 'none'`、`object-src 'none'`、`base-uri 'none'`、
  `form-action 'none'`、`worker-src 'none'`。页面因此不能发 fetch/XHR/WebSocket，也不能再嵌套
  iframe；插件升级时独立插件窗口收到 `upgraded` 事件会重新校验并重挂 iframe。
- 独立插件窗口的 `PluginInfo.integrity` 非 `ok` 时也会显示校验异常提示，不再挂载插件界面；
  主面板插件页（`PluginTabPage`）与桌面固定窗（`PinnedPluginHost`）同样在 `integrity` 非 `ok`
  时拦截渲染并显示安全提示，主面板与固定窗解析也会跳过校验异常的第三方插件（旧的缺省快照向上兼容）。
- 清单里的 `ui` 路径必须是插件目录内的相对文件名：`..`、盘符路径（`C:...`）、
  UNC（`\\server\...`）、以 `/` 或 `\` 开头的写法一律拒绝，解析后的真实路径还必须
  落在插件目录内（符号链接也逃不出去）。
- 写 `"ui": "host"` 表示界面由宿主渲染。**自动刷视频、关系、Orca 监控、抖音运营、拓展表情包就是这样分发的**：它们的
  `plugin.json` 在 `examples/plugins/video-automation`、`examples/plugins/relationship`、
  `examples/plugins/orca-monitor`、`examples/plugins/douyin-open-cli`、`examples/plugins/sticker-pack`，用 `scripts/pack-plugins.ps1`
  打成 zip 后由用户自行安装，应用本身不内置、不预置任何插件。
- **拓展表情包**（`sticker-pack`，T-67）：管理宿主插件，`capabilities: ["stickerPack", "stickerPackManager"]`、
  `ui: "host"`，面板展示已安装数据包、来源/校验状态与懒加载预览，支持单包开关、设置区与插件停用/卸载，
  所有变更立即回退内置表情；数据型表情包插件（`capabilities: ["stickerPack"]`）只允许 `sticker-pack.json` + GIF，
  不得声明 `actions` 或 `process`，素材只读、绝不写回 `assets/pets`。契约见 `docs/sticker-pack-plugin.md`。
- **抖音运营**（`douyin-open-cli`，T-32 / T-61）：宿主面板接入官方 `douyin-open-cli`，支持 Windows
  检测/安装、扫码登录、账号公开资料与作品/评论数据；登录凭据由 CLI 存放在 Windows 注册表 +
  DPAPI，插件只保存昵称/头像等公开资料。2.1.1（T-61）起 AI 与评论区只能读数据或生成回复提案，
  必须由主人在「AI 回复提案」确认卡勾选确认后才由后端唯一写路径发送并回读；旧的自证
  `douyin_cli_comment_reply` 已禁用，真实回复待兼容 comment CLI。命令面与限制见
  `docs/t32-douyin-open-cli.md`、`docs/t61-douyin-ops-mvp.md`。
- **桌面图标台球也是独立插件**：`examples/plugins/billiards`（`ui: "host"`），装好后插件页出现
  「桌面图标台球」，它的「打开」走覆盖桌面的独立窗口（`open_billiards_window`），
  玩法与安全设计见 `docs/billiards.md`。
- **宿主插件滚动布局（2.0.9 起）**：独立插件窗口由 `.plugin-window__body` 的 flex 定高约束，
  插件根节点自己设 `min-height: 0; overflow-y: auto`（如 `.relation`）；主面板标签页统一由
  `.plugin-tab-page__scroll` 作为唯一滚动层，`.plugin-tab-page` 本身不设 `overflow-y`。
  视频页还多 `.plugins-page` / `.plugin-video-card` 两层，独立窗内两层都要
  `flex:1; min-height:0`，由 `.video-automation` 自身滚动；Tab 页由外层滚动层负责，
  `.video-section__body` 在独立窗/Tab 页不再开内层滚动，避免双滚动条。
  新增 host 插件时不要再套第二层滚动容器，否则会出现双滚动条或提示条被裁切。

插件页面里的 iframe 与宿主隔离，只能用自己的前端能力；需要启动本机程序时，仍然
在插件中心点它声明的动作。

## 分发、安装、停用和卸载

- **默认不安装任何插件**，插件中心初始是空的。
- 每个插件打成一个独立 zip：`powershell -File scripts/pack-plugins.ps1 -OutputDir <目录>`，
  压缩包里带一层同名目录，根目录含 `plugin.json`。
  **默认排除 `billiards` 与 `hello-world`**（Item #138：台球插件仍有问题、hello-world 只是示例，
  不跟随 2.0.11 上线），所以默认产出 6 个：`video-automation.zip`（自动刷视频）、
  `relationship.zip`（关系）、`relation.zip`（关系·邀请制）、`orca-monitor.zip`（Orca 监控）、
  `douyin-open-cli.zip`（抖音运营）、`sticker-pack.zip`（拓展表情包）。本机自用要打全量时加 `-IncludeExcluded`，
  会额外产出 `billiards.zip`（桌面图标台球）与 `hello-world.zip`（最小示例）共 8 个；
  这两个源码仍在 `examples/plugins/`，只是不进正式发版资产。
- **安装**：把插件 zip 或文件夹路径粘进插件中心点「安装插件」。2.1.1 起先调用
  `preview_plugin_package` 在隔离 staging 目录完成安全校验，弹出能力确认框（列出能力、信任级别、
  来源、版本与动作），确认后才调用 `install_plugin`；已安装同 id 插件时走升级确认
  （`upgrade_plugin`），权限/动作变化需勾选同意，降级需额外确认。zip 仍由宿主解压
  （只取含 `plugin.json` 的那一层目录）；也可以把文件夹放进插件目录后点「刷新」，但未登记目录
  会标为「未登记」（`integrity: unknown`）并在打开/运行动作时被后端拒绝。
- **zip 安装预检（T-67）**：`preview_plugin_package` / `install_plugin` / `upgrade_plugin`
  在探测文件系统与预检前先校验来源参数，空串、URL 与 UNC（`\\server\...`、`//server/...`）
  直接返回 `source_invalid`（安装/升级写入 `denied` 审计），不会触发 `.zip` 元数据/SMB 探测。
  随后只读解析 zip 的 EOCD 与中央目录——条目数 ≤ 5000、声明的解压后总大小 ≤ 200 MB、
  压缩包 ≤ 200 MB；拒绝 zip64 / 多卷 / 损坏包，以及含 `..`、`.`、前导分隔符、盘符/冒号、NUL
  的条目名。预检错误统一带冻结错误码前缀（`package_too_large`、`package_too_many_files`、
  `package_unsafe_path`、`package_layout_invalid`、`package_unsupported_entry`、`source_invalid`），
  失败直接报错并记 `denied` 审计，不进入解压；T-49 的 `zip` 结构解包校验（条目数、大小、压缩比、
  路径、符号链接）仍在其后作为第二道防线。
- **停用**：只在本机记录停用状态，不删除文件；重新启用后动作恢复。停用不只让卡片按钮
  置灰：后端 `open_plugin_window` / `run_plugin_action` 都会强制检查停用名单并写
  `action.deny` 审计；插件窗口收到打开事件或刷新时会同步校验 `maltese-disabled-plugins`，
  已停用的第三方插件只显示「插件已停用，请在插件中心启用」，不渲染页面。停用与卸载会终止
  该插件名下由宿主跟踪的动作子进程（Windows Job Object）。
- **卸载**：默认只删除 `%APPDATA%` 插件目录里的副本与安装登记，不动你原来的开发目录和 zip；
  确认框默认勾选「同时删除插件数据（大小）」，取消勾选可保留 `<data_root>/plugin-data/<id>`。
  卸载后清掉 Tab 显隐、插件 UI 偏好与停用标记。
- **预置目录**：宿主也会扫描 `<安装目录>\resources\plugins`（标「预置」、只读），
  但默认发布不带任何预置插件；用户目录里同 id 的插件会覆盖它。

## 安全模型

插件动作会以当前 Windows 用户权限启动本机程序。它**不会**被注入到 WebView，
也不会获得 Maltese 的内部 API；但被启动的程序本身拥有和你在终端运行它相同的
权限。因此：

- 只安装你信任的来源；
- 发布插件时把源码放在仓库里，方便用户审查；
- 不要要求用户以管理员身份运行 Maltese；
- 如果插件需要长期后台运行，应自己提供退出方式，避免残留进程。

资产协议（`asset.localhost`）只放行插件页面本身和桌宠素材：

- 打包资源只开 `$RESOURCE/assets/**` 与 `$RESOURCE/resources/**`，不再整盘放行
  `$RESOURCE/**`（Windows 下 `$RESOURCE` 就是 exe 所在目录，`data/` 里有剪贴板历史、
  视频 profile/cookie、聊天记录与 WebView2 数据）；
- 启动时按真实 `paths::data_root()` 精确 `allow_directory()` 放行
  `plugins/`、`pet-gifs/`、`sounds/` 三个目录，兼容便携目录、`%LOCALAPPDATA%`
  回退和 `MALTESE_DATA_DIR` 自定义路径；拓展表情包插件的 GIF 位于 `plugins/<id>/` 下，
  复用同一放行范围，**不会**被复制回内置 `assets/pets/` 或 `pet-gifs/`；
- 第三方 HTML 的 opaque origin 再叠一层：即使协议范围意外放宽，页面里的
  `fetch` 也读不到跨源文件。

## 最小示例

仓库里的 `examples/plugins/hello-world/` 是最小示例。它**不在默认打包范围**内
（Item #138：示例插件不跟随发版），要打成 `hello-world.zip` 必须显式加
`-IncludeExcluded`：

```powershell
powershell -File scripts/pack-plugins.ps1 -OutputDir dist-plugins -IncludeExcluded
```

1. 在插件中心把 zip 路径粘进去点「安装插件」；
2. 装好后点「打开」，会看到插件自带的 `index.html` 页面；
3. 它同时声明了一个「打招呼」动作，会用 PowerShell 弹一个窗口；
4. 想改着玩：复制整个文件夹到别处改完，卸载旧的再装新的。

## 版本约定

- `plugin.json` 的 `id` 一旦发布就应保持稳定；升级时用相同 `id` 覆盖安装目录
  中的文件（或先卸载再安装），不要改 id。
- 宿主不会自动更新第三方插件；插件作者应在自己的仓库发布新版本。
- 自动刷视频、关系等宿主渲染的插件跟随 Maltese 主版本一起打包成 zip，不单独升级。

## 验收记录

2026-11-16 的插件验收（台球 / 刷视频 / 关系）与新增能力见 [plugins-verification.md](plugins-verification.md)。

## 2.1.1 插件安全契约（T-49，S1–S7）

2.1.1 把插件清单升级到 **manifest v2** 并冻结错误码、包校验、安装/升级/卸载事务、
后端停用名单与完整性强制校验、能力确认 UX、动作运行加固和最小审计。
**v1 旧清单保持宽容兼容**；S8–S10（签名信任、宿主 API 桥、OS 级进程沙箱）不在本版实现，
边界见本节末尾。

### 目录与状态文件

数据根目录 `<data_root>` 下：

```
<data_root>/plugins/<id>/               用户插件目录（目录名必须等于 manifest.id）
<data_root>/plugins/.staging/<txnId>/   安装/升级隔离校验目录（完成后清理）
<data_root>/plugins/.backup/<txnId>/    升级/卸载回滚备份（完成后清理）
<data_root>/plugin-state/installed.json 已安装登记（版本、trust、manifest/tree/package SHA-256、来源、时间）
<data_root>/plugin-state/lifecycle.json 事务日志（swapping / removing，用于崩溃恢复）
<data_root>/plugin-data/<id>/           插件私有数据目录（卸载时可选择删除）
<data_root>/plugin-audit/audit-YYYYMMDD[-N].jsonl  最小审计日志
```

预置插件仍从 `<安装目录>/resources/plugins` 扫描（`trust: preset`、locked、只读，不写登记）。
宿主的 `list_plugins` 跳过 `.` 开头目录；用户目录名必须等于 `plugin.json` 的 `id`。
`list_pet_sticker_packs` 走同一权威路径：跳过 `.staging`/`.backup` 等点目录、校验目录名等于 id，
用户目录还必须先通过 `installed.json` 登记与整树完整性校验；未登记记 `plugin-not-installed`、
被篡改记 `plugin-modified` 并整包跳过，且保留目录名占位（fail-closed），绝不让同名预置插件回退复活。

### manifest v2 契约

`plugin.json` 省略 `schemaVersion` 或写 `1` 走 v1 宽容路径；写 `2` 走 v2 严格契约。
其它 `schemaVersion` 返回 `manifest_unsupported_schema`。

```json
{
  "schemaVersion": 2,
  "id": "hello-world",
  "name": "Hello World",
  "version": "1.0.0",
  "description": "一个最小插件示例",
  "author": "your-name",
  "homepage": "https://example.com/hello-world",
  "license": "MIT",
  "minHostVersion": "2.1.0",
  "ui": "index.html",
  "capabilities": ["process"],
  "actions": [
    {
      "id": "say-hello",
      "label": "打招呼",
      "description": "弹出一个小窗口",
      "command": "powershell.exe",
      "args": ["-NoProfile", "-File", "hello.ps1"]
    }
  ]
}
```

v2 字段与限制（宿版本取 `Cargo.toml` 的 `CARGO_PKG_VERSION`，本版为 2.1.0）：

| 字段 | 规则 |
| --- | --- |
| `id` | ASCII 字母/数字/`.`/`_`/`-`，1–64 字符，不以 `.` 开头、不含 `..`；保留名 `video-automation`、`relation`、`relationship`、`orca-monitor`、`douyin-open-cli`、`billiards`、`sticker-pack` 以及 `maltese.*` / `maltese-*` 命名空间（大小写不敏感）拒绝：`reserved_plugin_id` |
| `name` | 1–80 字符，必填 |
| `version` | 必填合法 semver（`version_invalid`）；未写按无效处理 |
| `minHostVersion` | 可选合法 semver；若高于当前宿主版本返回 `host_too_old`；非法返回 `version_invalid` |
| `description` / `author` / `license` | 分别 ≤ 2000 / 120 / 120 字符（`manifest_invalid`） |
| `homepage` | 可空；非空必须是 `http://` 或 `https://` 地址且 ≤ 500 字符（`manifest_invalid`） |
| `ui` | 可空；`"host"` 仅允许 `preset` / `official` 信任级别，本地安装返回 `host_ui_reserved`；否则必须是插件目录内真实存在的 `.html`/`.htm` 相对路径，越界/不存在返回 `ui_path_invalid` |
| `capabilities` | 允许 `process`、`ui.html`、`stickerPack`（去重）；`stickerPack` 只允许数据型表情包，与 `process` 或非空 `actions` 同时声明返回 `manifest_invalid`；保留能力 `storage.local`、`clipboard.read`、`clipboard.write`、`notifications`、`pet.bubble`、`pet.interactions`、`network`、`hostUi` 返回 `unsupported_capability`；其它字符串/空串返回 `unknown_capability`。声明 `actions` 时必须同时声明 `process`，否则 `manifest_invalid` |
| `actions` | 最多 32 个；`id` 唯一、匹配 `[A-Za-z0-9._-]{1,40}`；`label` 1–40 字符；`description` ≤ 200 字符；`args` ≤ 32 项且每项无 NUL、≤ 2048 字符（超限统一 `action_invalid`） |

v2 `actions[].command` 启动策略（`command_not_allowed`）：

- 允许不带路径/盘符/斜杠的白名单解释器 basename（大小写不敏感）：`powershell.exe`、`pwsh.exe`、`python.exe`、`python3.exe`、`node.exe`；
- 或者插件目录内的相对可执行文件，解析（canonicalize）后必须仍在插件目录内且是普通文件，扩展名仅限 `.exe` / `.com` / `.bat` / `.cmd`；
- v2 的 `command` 禁止 `${pluginDir}` / `${plugin_dir}` 占位符（v1 兼容允许）；`args` 里的占位符在启动时仍会替换为插件目录绝对路径；
- 绝对路径、盘符、UNC、`..`、`cmd.exe`、`wscript.exe` 等一律拒绝；参数数组不经过 shell 拼接。

### 信任级别与完整性

`PluginInfo.trust` 与 `PluginInfo.integrity` 会随 `list_plugins` / 打开校验返回，并在插件卡片和
确认弹窗展示：

| trust | 含义 | `ui: "host"` |
| --- | --- | --- |
| `preset` | 随应用安装目录预置（locked、只读） | 允许 |
| `official` | 预留的官方签名级别（2.1.1 仅保留枚举与校验分支，不验签） | 允许 |
| `local` | 用户目录安装的未签名第三方插件 | 拒绝（`host_ui_reserved`） |

| integrity | 含义 | 行为 |
| --- | --- | --- |
| `ok` | 已登记且整树 SHA-256 与 manifest SHA-256 匹配，或预置插件 | 正常打开/运行 |
| `modified` | 登记文件被修改、manifest 被改或目录文件缺失 | 卡片提示「文件已修改」，打开/动作被拒绝并写审计，提示重装/升级 |
| `missing` | 已登记但插件目录缺失 | 与 `modified` 同样拒绝并提示重装 |
| `unknown` | 用户目录存在但 `installed.json` 无登记（如手动拷入） | 后端返回 `plugin_not_installed`，需重新安装登记 |

后端强制校验顺序（`open_plugin_window` 与 `run_plugin_action` 共用，失败写 `action.deny`）：
`id` 合法性 → 停用名单（`plugin_disabled`）→ 用户目录必须存在登记记录（`plugin_not_installed`）
且整树/目录清单校验通过（`plugin_modified`）→ 清单校验（v1/v2 规则）→ 预置目录回退。
停用插件启用时也会先做完整性/可用性校验，校验失败不允许启用。
`list_plugins` 对违规目录返回 `[错误码]` 提示；发现篡改首次写 `tamper` 审计。

### 安全包校验与安装/升级/卸载事务

`preview_plugin_package(source)` 只读校验并把包解到 `<plugins>/.staging/<txnId>/`，返回
`PluginPackagePreview`：解析后的清单摘要（id/name/version/schemaVersion/description/author/
homepage/license/ui/actions/capabilities）、`sourceKind`（`zip` / `folder`）、包/清单/树哈希、
`trust: local`、已安装版本 `existingVersion`、`nextAction`（`install` / `upgrade` / `downgrade` /
`repair` / `blocked`）、`permissionDiff` 与 `requiresConsent`。预览结束清理 staging，不落盘。

包校验上限与规则：

- zip 仅支持 Stored / Deflated，拒绝加密条目、符号链接条目、重复（大小写不敏感）路径；
- 条目数 ≤ 1000（`package_too_many_files`），单文件 ≤ 50 MiB、解压总量 ≤ 100 MiB（`package_too_large`），压缩比 > 100 且解压后 > 10 MiB 视为 zip bomb（`package_too_large`）；
- 条目路径统一为 `/`，拒绝 `..`、绝对路径、盘符、UNC、ADS（`:`）、Windows 保留名、非法控制字符、尾点/尾空格、超过 240 字符或深度超过 16 层（`package_unsafe_path`）；
- zip 布局：根目录直接含 `plugin.json`，或唯一一层顶层目录内直接含 `plugin.json`；根目录散落其它文件或有多个候选顶层目录返回 `package_layout_invalid`；文件夹来源必须根目录直接含 `plugin.json`；
- 非目录/文件或其它不支持的条目类型返回 `package_unsupported_entry`；来源不存在/类型不支持返回 `source_invalid`；空串、URL、UNC 来源在任何文件系统探测与 zip 预检之前即返回 `source_invalid` 并记 `denied` 审计。

整树哈希 `treeSha256`：按相对路径字节序排序，跳过任何以 `.maltese-` 开头的元数据路径，逐文件写入
`路径 \0 内容长度 \0 sha256(内容)` 再整体 SHA-256；目录树中若出现符号链接/重解析点直接拒绝。

事务与恢复（`lifecycle.json` + 进程内互斥锁串行执行）：

- **安装**：解包/校验到 staging → 创建 `plugin-data/<id>` → rename 到 `plugins/<id>`（目标已存在返回
  `already_installed`；若存在无登记目录则预览 `nextAction = blocked`）→ 回读目录重新计算 manifest/tree 哈希 →
  原子写 `installed.json` → 清理 staging 与审计。失败清理临时物并保留已有目录。
- **升级**：仅允许已登记插件。semver 规则：低版本需 `options.allowDowngrade = true`（否则
  `version_downgrade_denied`）；同版本需 `options.repair = true`（否则 `repair_required`）；
  `permissionDiff` 新增能力、新增动作或动作 command/args 变化时 `requiresConsent = true`，需
  `options.acceptPermissionChanges = true`（否则 `permission_consent_required`）。
  流程：写 `lifecycle.json`（phase `swapping`，带 old/new record）→ 旧目录移到 `.backup/<txnId>` →
  staging 改名到 `plugins/<id>` → 回读校验 → 原子写 `installed.json` → 清理 backup/journal；
  任一步失败按 journal 回滚旧目录与旧登记。`plugin-data/<id>` 保留。
- **卸载**：幂等返回成功；预置且无用户残留返回 `plugin_locked`。写 journal（phase `removing`）→
  删除目录 → 删除登记 → 按 `delete_data`（默认 `true`）删除或保留 `plugin-data/<id>` → 清理
  backup/journal。前端确认框展示 `plugin_data_size(id)` 并要求勾选/取消「同时删除插件数据」。
- **启动恢复** `reconcile_plugin_state`：`swapping` 日志按现场（旧目录/新目录/登记）完成切换或回滚；
  `removing` 日志补完删除；损坏日志直接清理；清理超过 24h 的 `.staging` / `.backup`；写 `recovery` 审计。
  启动时在 `lib.rs` setup 阶段执行并打印恢复日志。

### 能力确认 UX

- 安装入口改为「预览 → 确认弹窗 → 落盘」：`PluginInstallDialog` 展示名称/id/版本（升级时
  `旧 → 新`）、作者、许可证、仅 `http(s)` 的主页、来源类型、信任级别（本地未签名/预置/官方）、
  清单契约（v1/v2）、能力列表（`process` = 启动本机进程、`ui.html` = 自带界面）、动作列表
  （label/description/command+args）和安全警告。
- 升级弹窗展示 `permissionDiff`：新增能力、移除能力、新增动作、动作命令/参数变化、界面变化；
  `requiresConsent` 时确认按钮需勾选「同意新增权限与动作变化」才可用；降级需额外勾选确认；
  `repair` 显示同版本覆盖说明；`blocked` 只允许取消并提示先卸载重装。
- 插件卡片显示信任徽标（本地/官方，预置沿用原「预置」）与完整性异常徽标（文件已修改/未登记/文件缺失）；
  `integrity !== ok` 时禁用打开、固定、设置、Tab 与动作按钮（停用/卸载仍可用以便修复）。
- 卸载二次点击时展示 `plugin-data` 大小与「同时删除插件数据」复选框，默认勾选；取消勾选则
  `remove_plugin({ id, deleteData: false })` 保留数据。
- 所有后端插件错误统一为 `[error_code] 中文消息`；前端 `pluginErrors.ts` 解析冻结错误码并映射到
  i18n 文案（`plugins.errors.*`），未知错误原样显示。

### 动作运行加固

`run_plugin_action` 在可用性校验通过后：

- 同一 `(pluginId, actionId)` 单飞：运行期间再次启动返回 `action_already_running`；
- 子进程 `current_dir` 为插件目录，`env_clear` 后只透传系统白名单变量（`PATH`、`PATHEXT`、
  `SYSTEMROOT`、`WINDIR`、`COMSPEC`、`TEMP`、`TMP`、`USERPROFILE`、`HOMEDRIVE`、`HOMEPATH`、
  `APPDATA`、`LOCALAPPDATA`、`PROGRAMFILES*`、`PROGRAMW6432`、`PROGRAMDATA`、`COMMONPROGRAMFILES*`、
  `OS`、`NUMBER_OF_PROCESSORS`、`PROCESSOR_ARCHITECTURE`、`PROCESSOR_IDENTIFIER`、`SYSTEMDRIVE`、
  `PUBLIC`、`USERNAME`、`COMPUTERNAME`、`PSMODULEPATH`、`LANG`、`LC_ALL`；过滤所有 `MALTESE_*`）；
  并注入 `MALTESE_PLUGIN_ID`、`MALTESE_PLUGIN_DIR`、`MALTESE_PLUGIN_DATA_DIR`；
- Windows 使用 `CREATE_NO_WINDOW` 启动，进程加入带 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 的
  Job Object；waiter 线程回收后清理运行标记与句柄；停用/卸载/升级/退出会通过
  `TerminateJobObject` 终止该插件名下被跟踪的动作进程；
- 启动失败返回 `action_spawn_failed`；参数不写入日志或审计。

### 最小审计

位置 `<data_root>/plugin-audit/audit-YYYYMMDD[-N].jsonl`（UTF-8 JSON Lines，单行一个事件）。
事件类型：`install`、`upgrade`、`uninstall`、`enable`、`disable`、`action.run`、`action.deny`、
`tamper`、`recovery`。字段仅元数据：`ts`、`event`、`outcome`（`ok` / `failed` / `denied`）、`id`、
`action`、`version`、`fromVersion`、`toVersion`、`schemaVersion`、`trust`、`sourceKind`、`packageSha256`、
`manifestSha256`、`treeSha256`、`runId`、`pid`、`argsCount`、`argsHash`（参数 SHA-256 前 8 字节的
16 位十六进制摘要）、`errorCode`、`reason`。**不记录参数原文、命令行、用户目录绝对路径或主页 URL。**
单文件超过 5 MiB 轮转到 `audit-YYYYMMDD-1.jsonl` 等编号文件；启动/写入时清理超过 30 天或超过
60 个文件的旧审计。审计写入失败不影响主操作（best-effort）。

### 冻结错误码

Rust `plugin_package::ERROR_CODES`、`src/plugins/pluginErrors.ts` 与下表三处保持一致：

| 错误码 | 触发场景 |
| --- | --- |
| `manifest_invalid` | `plugin.json` 非 UTF-8/非 JSON 对象/字段缺失或超长/id 非法/`stickerPack` 与 `process` 或 `actions` 混用/v1 声明动作却无 `process` 等 |
| `manifest_unsupported_schema` | `schemaVersion` 非 1/2 或非整数 |
| `unknown_capability` | v2 声明未知能力或空字符串 |
| `unsupported_capability` | v2 声明已冻结但 2.1.1 未开放的保留能力 |
| `reserved_plugin_id` | v2 使用第一方保留 id 或 `maltese.*`/`maltese-*` |
| `host_ui_reserved` | 本地/未受信插件 v2 声明 `ui: "host"` |
| `version_invalid` | v2 版本号或 `minHostVersion` 非法 semver / 缺少版本 |
| `host_too_old` | 当前宿主版本低于 `minHostVersion` |
| `ui_path_invalid` | `ui` 文件不存在、越出插件目录或非法路径 |
| `action_invalid` | 动作数量/字段/id 重复/参数超限/缺少 `command` 或未声明 `process` 运行 |
| `command_not_allowed` | 命令不在白名单解释器/插件内可执行文件策略内 |
| `package_too_large` | 单文件 > 50 MiB、总解压 > 100 MiB 或高压缩比 zip bomb |
| `package_too_many_files` | 包条目超过 1000 |
| `package_unsafe_path` | 路径穿越、绝对路径、盘符、UNC、ADS、保留名、尾点空格、过深/过长 |
| `package_unsupported_entry` | 不支持的条目类型（符号链接、非普通文件等） |
| `package_layout_invalid` | zip/文件夹布局不符合根或唯一顶层目录含 `plugin.json` |
| `source_invalid` | 安装来源为空/URL/UNC、不存在、不是 zip 也不是文件夹，或 zip 预检读取失败 |
| `io_failed` | 文件读写/清理等 IO 失败（含卸载目录已删但登记清理失败） |
| `already_installed` | 安装时目标目录已存在 |
| `not_installed` / `plugin_not_installed` | 预览/升级/卸载目标无登记 / 打开或运行动作时用户目录无登记 |
| `version_downgrade_denied` | 升级包 semver 低于已装版本且未传 `allowDowngrade` |
| `repair_required` | 同版本升级未传 `repair` |
| `plugin_disabled` | 插件在停用名单中（打开/运行/启用校验） |
| `plugin_modified` | 插件目录缺失、manifest 或整树哈希与登记不一致 |
| `plugin_locked` | 尝试卸载无用户残留的预置插件 |
| `permission_consent_required` | 升级新增能力/动作或改变动作命令参数但未确认 |
| `action_already_running` | 同一插件同一动作正在运行 |
| `action_spawn_failed` | 子进程启动失败 |
| `signature_invalid` | 预留错误码（S8 签名信任，2.1.1 不产生） |

### 兼容矩阵

| 插件 | schemaVersion | trust | ui | 2.1.1 行为 |
| --- | --- | --- | --- | --- |
| `video-automation`、`relation`、`relationship`、`orca-monitor`、`douyin-open-cli`、`billiards`、`sticker-pack`（正式 6+1 件套） | v1（省略） | preset 或 local 安装后登记 | `host` | 保留 id 与 `host` 允许；自定义能力按 v1 忽略；v1 动作命令走白名单/插件内可执行策略（允许 `${pluginDir}`）；经新安装器安装后登记哈希，可正常打开与启停；`sticker-pack` 的 `stickerPack` 数据包经 `installed.json` 登记与完整性校验 |
| `hello-world` 示例 | v1 | local | `index.html` | `powershell.exe` 动作通过命令策略；iframe 走共享 sandbox + CSP |
| 新建第三方 v2 插件 | 2 | local | 相对 html 或空 | 严格按本节契约；`ui: "host"`、保留 id、保留能力均拒绝；`stickerPack` 仅允许纯数据插件（不得带 `actions`/`process`） |

v1 官方清单兼容由 Rust 单测 `origin_compat_v1_official_manifests_install_without_actions`、
`v1_*` 系列与 `list_plugins_reports_v2_violations_and_v1_official_compatibility` 覆盖。
注意：v1 插件若含白名单之外的动作命令，同样会被 `command_not_allowed` 拒绝（这是 2.1.1 对旧动作的
硬化边界）；现有正式 6 件套不含 v1 `actions`，不受影响。

### 未实现边界（S8–S10，延至 2.1.2+）

- **S8 签名信任**：`trust: "official"` 目前只是预留枚举/校验分支，安装器不验证任何包签名；
  `signature_invalid` 为预留错误码。本地安装一律标记 `local`（未签名）。
- **S9 宿主 API 桥与权限沙箱**：iframe 没有 `postMessage` 宿主桥或直接调用后端命令的通道；
  `storage.local`、`clipboard.*`、`notifications`、`pet.*`、`network`、`hostUi` 等能力在 v2 中
  明确返回 `unsupported_capability`，不提供 JS API；`process` 仅表示可声明动作。
- **S10 OS 级进程沙箱**：动作仍以当前 Windows 用户权限运行，不是容器/低权限令牌/文件与网络隔离；
  Job Object 只负责进程生命周期跟踪与终止，环境变量白名单和禁网 CSP 是纵深防御而非完整沙箱。
  仍需只安装可信来源插件、不以管理员运行 Maltese。
- WebView2 iframe `csp` 属性与 `asset.localhost` 允许列表按当前 Chromium/WebView2 实际行为实现，
  后续如宿主升级 WebView2 内核需在实机复核页面资源加载。
