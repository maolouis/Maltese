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

这里是**第三方本地（Local）插件**的用户目录，每个本地插件是其中一个子文件夹，根目录必须有
`plugin.json`。点击「安装插件」，粘贴本地插件文件夹或 zip 路径，Maltese 会复制/解压到插件目录。
官方 6 个预置宿主插件（`video-automation`、`relation`、`orca-monitor`、`douyin-open-cli`、
`sticker-pack`、`douyin-minigames`）不放在这里，而是随安装包预置在只读的预置根目录（见下文「分发、安装、停用和卸载」）。

> 安装入口支持**文件夹或 zip**：zip 会解压后只取含 `plugin.json` 的那一层目录；
> 手动解压后再选文件夹也可以（文件夹里应直接看到 `plugin.json`）。

## plugin.json

```json
{
  "schemaVersion": 2,
  "id": "hello-world",
  "name": "Hello World",
  "version": "0.1.0",
  "description": "一个最小插件示例",
  "author": "your-name",
  "homepage": "https://github.com/you/hello-world",
  "license": "MIT",
  "minHostVersion": "2.1.1",
  "ui": "index.html",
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
| `id` | 是 | 唯一标识，只能包含字母、数字、`.`、`_`、`-`，不能以 `.` 开头；v2 的 Local 安装不能使用保留名（`reserved_plugin_id`） |
| `schemaVersion` / `license` | v2 必填 | `schemaVersion` 写 `2`；v2 `license` 必填非空（≤ 120 字符），缺失/空白报 `manifest_invalid`；v1 清单可省略这两项 |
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

刷视频插件在旧 v1 清单里声明过下面 5 项（v1 宽容忽略未冻结的自定义能力词；**v2 预置 `video-automation` 界面由宿主渲染，`capabilities` 为 `[]`**，下列 v1 词若写进 v2 会报 `unknown_capability`）：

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
| `stickerPackManager` | v1 历史管理器标记；**v2 白名单不含此词**（v2 声明报 `unknown_capability`），管理器身份按 `id == "sticker-pack"` 与目录扫描的 `manager_disabled` 判定；预置 `sticker-pack` 只声明 `stickerPack` |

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
- 写 `"ui": "host"` 表示界面由宿主前端（`src/plugins/` 下的 `pluginHostRegistry.tsx`）渲染，仅限 `preset` / `official` 信任。
  **自动刷视频、关系（邀请制）、Orca 监控、抖音运营、拓展表情包、[抖音小站小游戏合集](douyin-minigames.md)这 6 个官方宿主插件随应用以 Preset 预置分发**：
  分发清单在 `examples/plugins/video-automation`、`examples/plugins/relation`、
  `examples/plugins/orca-monitor`、`examples/plugins/douyin-open-cli`、`examples/plugins/sticker-pack`、`examples/plugins/douyin-minigames`（均为 `"schemaVersion": 2`、`license: "MIT"`、`"ui": "host"`），
  随 NSIS 安装包（`<安装目录>/plugins`）与便携 zip（`<安装目录>/resources/plugins`）直接落盘，装好即用，**不再打 zip 让用户手装**。
- **`examples/plugins/orca-monitor` 与 `src/plugins/orca-monitor` 的分工**：前者是随包预置的 v2 分发清单目录
  （`capabilities: []`、`license: "MIT"`、`"ui": "host"`）；后者是宿主 React 界面组件源码目录，里面的
  `src/plugins/orca-monitor/plugin.json`（`capabilities: ["readOnly"]`）只是开发期描述文件，不进入安装或预置校验链。
- **拓展表情包**（`sticker-pack`，T-67）：预置宿主插件，`plugin.json` 为 v2 `"ui": "host"`、`capabilities: ["stickerPack"]`、`actions: []`
  （v2 不再声明 `stickerPackManager`，也不含 `process`），自带 CC0 示例包 `sticker-pack.json` + `demo/wave.gif` 并作为预置数据包直接加载。
  面板展示已加载数据包、来源/校验状态与懒加载预览，支持单包开关与设置区；预置 `sticker-pack` 支持停用/启用
  （停用即暂停覆盖层并回退内置表情），不可卸载。第三方数据型表情包插件（`capabilities: ["stickerPack"]`）仍走本地安装登记，
  只允许 `sticker-pack.json` + GIF，不得声明 `actions` 或 `process`，素材只读、绝不写回 `assets/pets`。契约见 `docs/sticker-pack-plugin.md`。
- **抖音运营**（`douyin-open-cli`，T-32 / T-61）：宿主面板接入官方 `douyin-open-cli`，支持 Windows
  检测/安装、扫码登录、账号公开资料与作品/评论数据；登录凭据由 CLI 存放在 Windows 注册表 +
  DPAPI，插件只保存昵称/头像等公开资料。2.1.1（T-61）起 AI 与评论区只能读数据或生成回复提案，
  必须由主人在「AI 回复提案」确认卡勾选确认后才由后端唯一写路径发送并回读；旧的自证
  `douyin_cli_comment_reply` 已禁用，真实回复待兼容 comment CLI。命令面与限制见
  `docs/t32-douyin-open-cli.md`、`docs/t61-douyin-ops-mvp.md`。
- **桌面图标台球（`billiards`）与退役 `relationship`**：按 Item #138，`billiards`（源码在 `examples/plugins/billiards`）
  **不随包预置、不产出 zip**，不再在预置插件页生成卡片；但宿主原生台球窗口（`open_billiards_window`，覆盖桌面的独立窗口）
  以及既有的 `plugin:billiards` 专用固定卡入口仍然可用（玩法与安全设计见 `docs/billiards.md`）。
  旧版装在 `data/plugins/billiards` 的目录会在首次启动/列表刷新时被无损迁移到 `.migrated-backup/` 备份。
  旧 id `relationship` 已退役（由 `relation` 取代），同样不随包预置；`plugin-data/relationship` 里的用户数据**原样保留、不自动合并**到 `plugin-data/relation`。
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

- **官方预置随包自带（T-71 hotfix）**：`video-automation`、`relation`、`orca-monitor`、`douyin-open-cli`、`sticker-pack`、`douyin-minigames`
  共 6 个官方插件以 `Preset` 信任随包预置，全新安装无需任何手装即可在插件中心看到。卡片字段为
  `builtin: false`（因此可停用/启用、可加入 Tab 与固定窗，走 host 渲染路径）、`locked: true`（不可卸载）、
  `trust: "preset"`、`integrity: "ok"`（与 `preset-baseline.json` 核对一致时）。前端 `isPluginIntegrityBlocked`
  只在非内置且 `integrity` 非 `"ok"` 时拦截，预置 `integrity: "ok"` 直接放行；被篡改时显示「预置」及预置专属修复提示，
  提示「修复或重新安装应用（无需手动安装插件 zip）」，绝不引导用户手装 zip。历史文案里的 `sticker-pack.zip`
  仅作旧分发方式对照：本版起不再产出 `sticker-pack.zip` 等官方插件 zip（旧的官方 zip 如 `relationship.zip` 只会被
  `pack-plugins.ps1` 在输出目录中清理，不再进入发版资产）。
- **`pack-plugins.ps1` 职责与护栏**：运行 `powershell -File scripts/pack-plugins.ps1 -OutputDir <目录>` 只把 6 个
  预置源目录复制为**展开的预置目录**并在输出根目录生成 `preset-baseline.json`（含 `manifestSha256` 与整树 `treeSha256`），
  **不再使用 `Compress-Archive`、不生成任何 zip**。默认同时刷新仓库 `examples/preset-baseline/preset-baseline.json`；
  传 `-SkipRepoBaseline` 则只写输出目录、不动仓库基线。`-Exclude` 可额外排除指定预置 id（用于诊断，输出基线同步只含实际选中的预置）；
  旧参数 `-IncludeExcluded` 已退役，传入即在写盘前抛错（非 0 退出）。**Item #138 排除 `billiards` 与 `hello-world`**，
  退役 ID `relationship` 也不进入预置（三者的源码仍保留在 `examples/plugins/`）。脚本安全护栏拒绝磁盘根目录、
  路径段含 `node_modules` / `.git` / `data` 的输出路径以及 `E:\Maltese2`（禁止脚本自动写正式实例目录），
  清理旧文件前会打印绝对路径与文件数/字节数。
- **预置根三种路径解析（`preset_plugins_root`）**：按优先级检查候选目录（`resource_dir` 与 `current_exe` 父目录都参与，
  同时覆盖 `cargo dev` 下 `resource_dir` 指向 target 的情况）：
  1. `<resource_dir>/resources/plugins` 与 `<exe_dir>/resources/plugins`（便携包 / SOP 覆盖布局，**优先**于平铺 `plugins`）；
  2. `<resource_dir>/plugins` 与 `<exe_dir>/plugins`（NSIS 安装包经 `tauri.conf.json` `bundle.resources` 释放的布局，以及 `tauri build` 平铺布局）。

  候选必须通过 `is_valid_preset_root`：普通目录非重解析点、**根目录含 `preset-baseline.json`**、至少一个非 `.` 开头且含
  `plugin.json` 的子目录，且与 `data_root/plugins` 不重叠。因此旧版遗留的散装 `<安装目录>/plugins`（只有几个 `.zip` 或
  没有基线文件）**不会**被误认成预置根。
- **安装包与发版资产中的预置**：NSIS 安装包由 `tauri.conf.json` `bundle.resources` 把 6 个 `examples/plugins/<id>` 映射到
  `plugins/<id>/`、把 `examples/preset-baseline` 映射到 `plugins/`（其中只有 `preset-baseline.json`）。
  `release.mjs` 在压缩便携 zip 前调用 `pack-plugins.ps1 -OutputDir <stage>/resources/plugins -SkipRepoBaseline` 并把
  `<stage>/resources/plugins` 打进便携包，且打包后断言基线与 6 个预置目录存在、无排除/退役项、无任何 `.zip`；
  GitHub Release 上传资产只有 setup exe / `.sig` / `latest.json` / 便携 zip / 便携 exe / `SHA256SUMS`，**不再上传插件 zip**。
- **安装（仅第三方本地 Local 插件）**：把第三方插件 zip 或文件夹路径粘进插件中心点「安装插件」（官方预置不需要也不应走这里）。2.1.1 起先调用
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
- **卸载（仅非预置插件可用）**：预置插件前端隐藏卸载按钮、后端 `remove_plugin` 一律返回 `plugin_locked` 且不删 `plugin-data`；
  第三方卸载只删除插件目录里的副本与安装登记，不动你原来的开发目录和 zip；
  确认框默认勾选「同时删除插件数据（大小）」，取消勾选可保留 `<data_root>/plugin-data/<id>`。
  卸载后清掉 Tab 显隐、插件 UI 偏好与停用标记。
- **预置优先（消除 `user_dir` 遮蔽）**：`list_plugins_in_roots` 与 `ensure_plugin_usable` 都先查预置根、再查用户目录：
  预置卡片先把 id 放入 `seen_ids` 占位，用户目录同名目录不能覆盖或顶替预置（即使迁移窗口期本地旧目录尚未搬完，或预置自身
  校验失败也不会回退到用户目录同名副本）；用户目录扫描跳过 `.` 开头目录（`.migrated-backup`、`.staging`、`.backup`）、
  重解析点以及 `RETIRED_USER_PLUGIN_IDS`（`relationship`、`billiards`、`hello-world`）。

## 安全模型

插件动作会以当前 Windows 用户权限启动本机程序。它**不会**被注入到 WebView，
也不会获得 Maltese 的内部 API；但被启动的程序本身拥有和你在终端运行它相同的
权限。因此：

- 只安装你信任的来源；
- 发布插件时把源码放在仓库里，方便用户审查；
- 不要要求用户以管理员身份运行 Maltese；
- 如果插件需要长期后台运行，应自己提供退出方式，避免残留进程。

资产协议（`asset.localhost`）只放行插件页面本身和桌宠素材：

- 静态 scope 只开 `$APPDATA/plugins/**`、`$APPDATA/pet-gifs/**`、`$APPDATA/sounds/**` 以及
  `$RESOURCE/assets/**` 与 `$RESOURCE/resources/**`，不整盘放行 `$RESOURCE/**`（Windows 下 `$RESOURCE` 就是
  exe 所在目录，`data/` 里有剪贴板历史、视频 profile/cookie、聊天记录与 WebView2 数据）；
- 启动时按真实 `paths::data_root()` 精确 `allow_directory()` 放行
  `plugins/`、`pet-gifs/`、`sounds/` 三个目录，兼容便携目录、`%LOCALAPPDATA%`
  回退和 `MALTESE_DATA_DIR` 自定义路径；拓展表情包插件的 GIF 位于 `plugins/<id>/` 下，
  复用同一放行范围，**不会**被复制回内置 `assets/pets/` 或 `pet-gifs/`；
- 启动时 `allow_runtime_asset_scope` 还会对解析到的预置根 `preset_plugins_root(app)` 调用
  `scope.allow_directory(&preset_root, true)`，使 NSIS 平铺 `<安装目录>/plugins` 或便携 `<安装目录>/resources/plugins`
  下的预置 `sticker-pack` 自带示例 `demo/wave.gif` 能通过 `asset:` / `asset.localhost` 协议正常加载；
- 第三方 HTML 的 opaque origin 再叠一层：即使协议范围意外放宽，页面里的
  `fetch` 也读不到跨源文件。

## 最小示例

仓库里的 `examples/plugins/hello-world/` 是最小 v2 第三方插件示例（`schemaVersion: 2`、`license: "MIT"`、
`ui: "index.html"`、`capabilities: ["process"]`，动作 `command: "powershell.exe"`，`args` 中用 `${pluginDir}\hello.ps1`）。
它**不随包预置、也不进入预置输出**（Item #138：示例插件不跟随发版；`pack-plugins.ps1` 只产出 6 个预置目录与基线，
不再产出任何 zip，`-IncludeExcluded` 已退役并会直接报错）。它专门用于测试**本地文件夹安装 Local 插件**的完整链路：

1. 复制 `examples/plugins/hello-world/` 到一个临时测试文件夹（避免污染仓库源目录）；
2. 在插件中心点 `安装插件`，把该**文件夹路径**粘进去，预览确认 `process` 能力后确认安装（Local 信任，写入 `installed.json` 登记）；
3. 装好后点 `打开` 查看插件自带的 `index.html` 页面，或点 `打招呼` 运行 `powershell.exe` 动作（弹一个窗口）；
4. 想改着玩：修改副本文件夹内容后，先在插件中心卸载旧的再重新安装（直接改已安装目录会因整树哈希不符报 `plugin_modified`）。

## 版本约定

- `plugin.json` 的 `id` 一旦发布就应保持稳定；升级时用相同 `id` 覆盖安装目录
  中的文件（或先卸载再安装），不要改 id。
- 宿主不会自动更新第三方插件；插件作者应在自己的仓库发布新版本。
- 自动刷视频、关系等宿主渲染的官方预置插件跟随 Maltese 主安装包/便携包整体分发与升级，不再单独打包 zip 升级。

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
<data_root>/plugins/.migrated-backup/<id>-<ts>[-N]/  官方旧用户目录迁移备份（永久保留，含 .maltese-migration.json）
<data_root>/plugin-state/installed.json 已安装登记（版本、trust、manifest/tree/package SHA-256、来源、时间）
<data_root>/plugin-state/lifecycle.json 事务日志（swapping / removing，用于崩溃恢复）
<data_root>/plugin-data/<id>/           插件私有数据目录（卸载时可选择删除）
<data_root>/plugin-audit/audit-YYYYMMDD[-N].jsonl  最小审计日志
```

预置插件从 `preset_plugins_root` 解析出的预置根扫描（候选必须含 `preset-baseline.json`；`trust: "preset"`、
`locked: true`、`builtin: false`、只读、**不写 `installed.json` 登记**）。
宿主的 `list_plugins` 与用户目录扫描都跳过 `.` 开头目录；插件目录名必须等于 `plugin.json` 的 `id`。
`list_pet_sticker_packs` 走同一权威路径（生产 `scan_packs_in_roots` 使用 `preset_plugins_root(&app)` 与
`PluginRoots::from_data_root`）：跳过 `.staging`/`.backup`/`.migrated-backup` 等点目录、校验目录名等于 id；
预置根下的数据包（如预置 `sticker-pack` 自带的 CC0 示例包）按 `Preset` 契约校验并核对 `preset-baseline.json` 哈希，
不一致记 `plugin-modified`（issue code `plugin-modified`）整包跳过；用户目录下的第三方数据包必须先通过 `installed.json`
登记与整树完整性校验，未登记记 `plugin-not-installed`、被篡改记 `plugin-modified` 并整包跳过，且保留目录名占位
（fail-closed），绝不让同名用户目录插件或预置插件回退复活。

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

v2 字段与限制（宿主版本取 `Cargo.toml` 的 `CARGO_PKG_VERSION`，本版为 2.1.1；T-71 hotfix 在 2.1.1 上原地修复，不升版本号）：

| 字段 | 规则 |
| --- | --- |
| `id` | ASCII 字母/数字/`.`/`_`/`-`，1–64 字符，不以 `.` 开头、不含 `..`；Local（`trust == Local`）的保留名 `video-automation`、`relation`、`relationship`、`orca-monitor`、`douyin-open-cli`、`billiards`、`sticker-pack`、`douyin-minigames` 以及 `maltese.*` / `maltese-*` 命名空间（大小写不敏感）拒绝：`reserved_plugin_id`。该拦截只针对 Local 本地安装链（预览/安装/升级一律以 Local 调用校验），Preset / Official 信任不触发 `reserved_plugin_id` |
| `name` | 1–80 字符，必填 |
| `version` | 必填合法 semver（`version_invalid`）；未写按无效处理 |
| `minHostVersion` | 可选合法 semver；若高于当前宿主版本返回 `host_too_old`；非法返回 `version_invalid` |
| `description` / `author` | 分别 ≤ 2000 / 120 字符（`manifest_invalid`） |
| `license` | **v2 必填非空**（去空白后不能为空，≤ 120 字符）；缺失或纯空白返回 `manifest_invalid` |
| `homepage` | 可空；非空必须是 `http://` 或 `https://` 地址且 ≤ 500 字符（`manifest_invalid`） |
| `ui` | 可空；`"host"` 仅允许 `preset` / `official` 信任级别，本地安装返回 `host_ui_reserved`；非 `host` 时必须是插件目录内真实存在的相对路径，解析（canonicalize）后不越出插件目录，越界/不存在返回 `ui_path_invalid`（Rust 端不强制扩展名必须是 `.html`，前端 iframe 固定窗页面校验要求 `.html`/`.htm`；`ui.html` 能力只是声明标签，不额外强制） |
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
| `ok` | 第三方本地插件已登记且整树/manifest SHA-256 匹配；或预置插件通过 Preset 契约且与 `preset-baseline.json` 哈希一致 | 正常打开/运行 |
| `modified` | 本地登记文件被修改、manifest 被改、文件缺失，或预置文件/基线哈希不符、基线缺项或基线损坏 | 卡片提示「文件已修改」，打开/动作被拒绝并写审计；第三方提示重装/升级，预置提示修复或重新安装应用（无需手装插件 zip） |
| `missing` | 已登记但插件目录缺失 | 与 `modified` 同样拒绝并提示重装 |
| `unknown` | 用户目录存在但 `installed.json` 无登记（如手动拷入） | 后端返回 `plugin_not_installed`，需重新安装登记 |

后端强制校验顺序（`open_plugin_window` 与 `run_plugin_action` 共用 `ensure_plugin_usable`，失败写 `action.deny`）：
`id` 合法性 → 停用名单（`plugin_disabled`）→ **预置目录分支（优先，不回退用户目录同名项）**：预置根下存在该 id 目录与
`plugin.json` 时，直接做 Preset 清单契约校验（失败原样返回 `manifest_invalid` / `unknown_capability` 等）与
`preset-baseline.json` 基线哈希核对（不符返回 `plugin_modified`），通过后返回 `trust = Preset` 的可用句柄，**不读 `installed.json`、
不受用户目录同名残留影响**；仅当预置目录本身不存在时才继续查用户目录 → **用户目录分支**：目录非重解析点 → `installed.json`
必须存在登记记录（否则 `plugin_not_installed`）→ 整树/manifest 哈希校验（`plugin_modified`）→ Local 清单契约校验。
`list_plugins_in_roots` 同样先扫描预置再扫描用户目录，并对用户目录先 best-effort 触发一次官方旧目录无损迁移再读取
`installed.json`（迁移失败只把提示放进 `errors`，不阻断预置卡片列出）。预置被篡改首次写 `tamper` 审计。
停用插件启用时（`ensure_plugin_enable_allowed`）也会先做预置基线完整性/可用性校验，校验失败不允许启用。

预置基线 `preset-baseline.json` 位于预置根根目录，结构为
`{ "version": 1, "plugins": { "<id>": { "manifestSha256": "...", "treeSha256": "..." } } }`，由 `pack-plugins.ps1` 生成；
整树 `treeSha256` 算法与下文安装登记完全一致（跳过 `.maltese-` 元数据，按相对路径 UTF-8 字节序排序）。
`verify_preset_root_integrity` 用于发布与测试门禁批量核对基线、额外目录与 Preset v2 清单。
**安全边界说明**：`preset-baseline.json` 是随应用包一起发布的发行哈希基线，提供本地篡改可见性与 fail-closed 拦截，
但它本身不是密码学数字签名（S8 签名信任未实现），防护前提是安装包整体未被攻击者整体替换。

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
- **卸载**：非预置幂等返回成功；**预置插件（预置根存在该 id 目录）一律在最前面返回 `plugin_locked`**，不改 `installed.json`、
  不删用户目录也不删 `plugin-data/<id>`（即使传 `deleteData: true` 也不会删预置数据）。第三方卸载写 journal（phase `removing`）→
  删除目录 → 删除登记 → 按 `delete_data`（默认 `true`）删除或保留 `plugin-data/<id>` → 清理
  backup/journal。前端确认框展示 `plugin_data_size(id)` 并要求勾选/取消 `同时删除插件数据`。
- **启动恢复** `reconcile_plugin_state`：`swapping` 日志按现场（旧目录/新目录/登记）完成切换或回滚；
  `removing` 日志补完删除；损坏日志直接清理；清理超过 24h 的 `.staging` / `.backup`；写 `recovery` 审计。
  启动时在 `lib.rs` setup 阶段经 `reconcile_plugin_state_at_startup` 执行并打印恢复日志。
- **官方旧用户目录无损迁移（T-71，在 `reconcile_plugin_state` 持锁内与 `list_plugins` 前置 best-effort 两处触发，幂等）**：
  - **迁移对象**：用户目录 `data/plugins/<id>` 下的普通非重解析目录，且 id 属于：预置根已提供的预置 ID（6 个预置中对应存在的目录）
    或退役官方 ID `relationship`、`billiards`、`hello-world`。**普通第三方目录绝不迁移**；符号链接/重解析点跳过并记 warning 与 `failed` 审计。
  - **前置读登记**：迁移前先读 `installed.json`；若文件存在但读取/解析失败，**立即中止，不搬任何目录、不改 `installed.json`**，
    由外层降级处理（列表仍能显示预置）。
  - **原子移动与标记**：把目录 rename 到 `<data_root>/plugins/.migrated-backup/<id>-<时间戳>[-N]/`，并在备份内写
    `.maltese-migration.json`（含 `pluginId`、迁移时间、来源与原因等元数据），原始 `plugin.json`、脚本、自定义文件等
    所有字节原样保留。备份目录名以 `.` 开头，不会被列表或表情包扫描误当成插件目录。
  - **原子写登记与失败回滚**：全部移动成功后一次性原子写 `installed.json`（移除被迁移官方 id 的旧登记，**普通第三方记录原样保留**）；
    若写 `installed.json` 失败，把本轮已移动的备份目录逐一 rename 回原位置并删除 `.maltese-migration.json`，恢复 `installed.json` 原状。
  - **审计脱敏与幂等**：成功迁移写 `event: "migrate"`、`outcome: "ok"` 审计，`reason` 只包含 `preset-authoritative` 或
    `retired-official`、`backup=.migrated-backup/<目录名>`、`pluginData=preserved-in-place` 等固定标识，不含绝对路径、**不记录参数原文**。
    第二次启动或刷新 `migrated` 为空、不新增备份目录、不改 `installed.json`。
  - **`relationship` 与 `billiards` 数据处理**：迁移 `relationship` 时**绝不合并 `plugin-data`**——`plugin-data/relationship`
    原样保留在原地（因 `relationship` 与 `relation` 的数据结构/语义未保证兼容，盲合会污染现行 `relation` 数据，用户若需找回可手工查看
    `plugin-data/relationship` 与 `.migrated-backup/relationship-*` 备份）；迁移 `billiards` 只移走本地旧插件目录，原生台球窗口
    `open_billiards_window` 与 `plugin:billiards` 固定卡逻辑不受影响。发生这两项迁移的那一次调用会返回一次性说明文案，后续刷新不再重复。

### 能力确认 UX

- 安装入口改为「预览 → 确认弹窗 → 落盘」：`PluginInstallDialog` 展示名称/id/版本（升级时
  `旧 → 新`）、作者、许可证、仅 `http(s)` 的主页、来源类型、信任级别（本地未签名/预置/官方）、
  清单契约（v1/v2）、能力列表（`process` = 启动本机进程、`ui.html` = 自带界面）、动作列表
  （label/description/command+args）和安全警告。
- 升级弹窗展示 `permissionDiff`：新增能力、移除能力、新增动作、动作命令/参数变化、界面变化；
  `requiresConsent` 时确认按钮需勾选「同意新增权限与动作变化」才可用；降级需额外勾选确认；
  `repair` 显示同版本覆盖说明；`blocked` 只允许取消并提示先卸载重装。
- 插件卡片显示信任徽标（本地/官方，预置沿用原「预置」）与完整性异常徽标（文件已修改/未登记/文件缺失）；
  `integrity !== ok` 时禁用打开、固定、设置、Tab 与动作按钮（停用/启停仍可用以便处理；卸载仅对非预置可用，预置卡片 `locked` 不显示卸载按钮）。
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
| `reserved_plugin_id` | Local v2 使用第一方保留 id 或 `maltese.*`/`maltese-*`（Preset 信任不触发） |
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
| `plugin_modified` | 插件目录缺失、manifest 或整树哈希与登记不一致，或预置与 `preset-baseline.json` 基线哈希不符/基线损坏 |
| `plugin_locked` | 尝试卸载预置插件（随包 Preset 预置一律不可卸载，也不删 `plugin-data`） |
| `permission_consent_required` | 升级新增能力/动作或改变动作命令参数但未确认 |
| `action_already_running` | 同一插件同一动作正在运行 |
| `action_spawn_failed` | 子进程启动失败 |
| `signature_invalid` | 预留错误码（S8 签名信任，2.1.1 不产生） |

### 兼容矩阵

| 插件 | schemaVersion | trust | ui | 2.1.1（含 T-71 hotfix）行为 |
| --- | --- | --- | --- | --- |
| `video-automation`、`relation`、`orca-monitor`、`douyin-open-cli`、`sticker-pack`（6 个随包预置） | v2 | preset（随包预置，`locked: true`） | `host` | 预置根（`<install>/plugins` 或 `<install>/resources/plugins`）优先加载，无需 `installed.json`；`integrity` 核对 `preset-baseline.json`，`ok` 可正常打开、进 Tab、固定到桌面（`embeddable: true`）与启停，不可卸载（`plugin_locked`）；篡改后显示 `modified` 并拦截。旧的 `data/plugins/<id>` 残留目录被无损迁移到 `.migrated-backup/` |
| `relationship`（退役旧关系 id，仍在保留名列表中） | 旧目录 v1 / 新包 v2 | 旧目录曾 local（已退役不随包） | `host` | 不预置、不生成卡片（列表跳过 `RETIRED_USER_PLUGIN_IDS`）；本地旧目录若存在会一次性无损迁到 `.migrated-backup/`；`plugin-data/relationship` **原样保留不合并**；若用户手工伪造该 id 本地安装仍按 `reserved_plugin_id` 拒绝 |
| `billiards`（Item #138 排除项，保留名之一） | 源码 v2，但不随包预置 | 原生功能不经插件 Local 安装链 | `host`（仅原生窗） | 不随包预置、不出预置卡片（列表同样跳过 `RETIRED_USER_PLUGIN_IDS`）；旧 `data/plugins/billiards` 无损备份到 `.migrated-backup/`；**原生台球窗口 `open_billiards_window` 与既有 `plugin:billiards` 固定卡仍可用**；若拿源码本地安装仍被 `reserved_plugin_id` / `host_ui_reserved` 拒绝 |
| `hello-world` 示例 | v2（`license: "MIT"`） | local（仅本地文件夹安装） | `index.html` | 不预置、不进预置输出；通过本地文件夹预览+确认安装到 `data/plugins/hello-world` 并登记；`powershell.exe` 动作通过命令白名单，`args` 中 `${pluginDir}` 正常展开，iframe 走共享 sandbox + CSP |
| 新建第三方 v2 插件 | 2 | local | 相对路径或空 | 严格按本节契约；`ui: "host"` 报 `host_ui_reserved`、保留 id 报 `reserved_plugin_id`、缺 `license` 报 `manifest_invalid`、非白名单能力报 `unknown_capability` / `unsupported_capability`；`stickerPack` 仅允许纯数据插件（不得带 `actions`/`process`），且用户目录安装后需 `installed.json` 登记与整树完整性核对 |

v1 旧插件兼容规则本身未改（v1 省略 `schemaVersion` 时宽容忽略未知自定义能力、`actions` 命令允许 `${pluginDir}` 占位符、
Local 保留 id 限制只在 v2 严格生效），v1 官方清单兼容由 Rust 单测 `origin_compat_v1_official_manifests_install_without_actions`、
`v1_*` 系列与 `list_plugins_reports_v2_violations_and_v1_official_compatibility` 覆盖。
注意：v1 插件若含白名单之外的动作命令，同样会被 `command_not_allowed` 拒绝（这是 2.1.1 对旧动作的
硬化边界）；当前 6 个官方预置已全部升级为 v2 `manifest`，其中 5 个能力数组为 `[]`、`sticker-pack` 为 `["stickerPack"]`，`actions` 均为 `[]`。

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
