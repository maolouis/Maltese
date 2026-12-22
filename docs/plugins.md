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
| `capabilities` | 否 | 能力声明数组；含可执行动作的插件必须声明 `process`，未知能力会被忽略 |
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

`capabilities` 是可选数组，老清单没有该字段时按空集合处理。宿主只把清单声明过的能力显示为可执行动作；未知能力忽略。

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
- **抖音运营**（`douyin-open-cli`，T-32）：宿主面板接入官方 `douyin-open-cli`，支持 Windows
  检测/安装、扫码登录、账号公开资料与作品/评论数据；登录凭据由 CLI 存放在 Windows 注册表 +
  DPAPI，插件只保存昵称/头像等公开资料，回复评论前必须二次确认。命令面与限制见
  `docs/t32-douyin-open-cli.md`。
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
- **安装**：把插件 zip 或文件夹路径粘进插件中心点「安装插件」即可，zip 由宿主解压
  （只取含 `plugin.json` 的那一层目录）；也可以把文件夹放进插件目录后点「刷新」。
- **zip 安装预检（T-67）**：调用 `Expand-Archive` 之前先只读解析 zip 的 EOCD 与中央目录——
  条目数 ≤ 5000、声明的解压后总大小 ≤ 200 MB、压缩包 ≤ 200 MB；拒绝 zip64 / 多卷 / 损坏包，
  以及含 `..`、`.`、前导分隔符、盘符/冒号、NUL 的条目名。预检失败直接报错，不进入解压；
  解压或定位 `plugin.json` 失败时会清理临时 staging 目录。
- **停用**：只在本机记录停用状态，不删除文件；重新启用后动作恢复。停用不只让卡片按钮
  置灰：插件窗口收到打开事件或刷新时会同步校验 `maltese-disabled-plugins`，已停用的
  第三方插件只显示「插件已停用，请在插件中心启用」，不渲染页面。
- **卸载**：只删除 `%APPDATA%` 插件目录里的副本，不会动你原来的开发目录和 zip。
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
