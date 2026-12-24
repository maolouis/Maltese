# 拓展表情包插件契约（T-67 · S0+S1+S5）

本文是数据型表情包插件（`capabilities: ["stickerPack"]`）的清单、类型、校验、只读覆盖层与管理面板契约。
已落地 **S0（契约 / 类型 / 校验 / 红线）**、**S1（只读目录命令 + 覆盖层 + 内置回退链）** 与
**S5（`sticker-pack` 管理宿主插件面板 UI）**；聊天贴纸接线（S6）按原排期后续补上，接口与纯函数已按本文冻结。
目标版本 2.1.1。

## 1. 角色与边界

| 角色 | 说明 |
| --- | --- |
| 表情包插件（数据包） | 普通插件目录，`plugin.json` 的 `capabilities` 含 `stickerPack`；只提供数据（`sticker-pack.json` + GIF），**不允许** `actions` 或 `process` |
| 管理插件（S5，T-71 起随包 Preset 预置） | 唯一合法 id 为 `sticker-pack`。v1 清单可声明 `["stickerPack", "stickerPackManager"]`；**v2 Preset 预置清单只声明 `capabilities: ["stickerPack"]` 与 `"ui": "host"`**（v2 白名单不含 `stickerPackManager`，写进 v2 会报 `unknown_capability`），管理器身份在宿主内按 `plugin_id == "sticker-pack"` 与 `id = sticker-pack` 目录规则判定，负责设置页与启停开关。v1 其它 id 声明 `stickerPackManager` 会被忽略并记 `manager-capability-ignored`（v2 直接 `unknown_capability`） |
| 管理插件未安装 | 数据包仍然生效（默认设置即可轮播覆盖），保证只装数据包也能用 |
| 管理插件被停用 | 前端把 `managerDisabled` 视为暂停**全部**表情包（Q3）；卸载管理插件后设置命名空间清空、恢复默认 |

核心红线：

- **只读**：扫描与覆盖层不写任何文件，**绝不把插件 GIF 复制回内置 `assets/pets/` 或 `pet-gifs/`**，也不改用户已保存的轮播配置（`maltese-pet-gif-rotation:*`）。
- **不依赖 F 盘**：数据只来自 `<数据目录>/plugins` 与预置插件目录，路径由宿主解析；代码与测试不硬编码盘符。
- **失败即内置**：任何坏包、停用、卸载、缺件、超时都无缝回退内置表情（见 §6 回退矩阵）。

## 2. 插件目录与 plugin.json

```
%APPDATA%\<应用标识>\plugins\pack-neko\
├── plugin.json
├── sticker-pack.json
└── stickers\
    ├── happy\01.gif
    └── sleep\01.gif
```

`plugin.json` 最小示例（数据包）：

```json
{
  "id": "pack-neko",
  "name": "猫咪表情包",
  "version": "1.0.0",
  "ui": "host",
  "capabilities": ["stickerPack"],
  "actions": []
}
```

- `id` 遵循现有插件规则（字母数字 `.` `_` `-`，不以 `.` 开头，不含 `..`，≤64 字符）。
- v2 清单同样允许纯数据插件声明 `stickerPack`（T-49 集成补齐）；`stickerPack` 与 `process` 或非空 `actions` 同时声明会被清单校验以 `manifest_invalid` 拒绝。
- 数据包声明 `actions` 非空或声明 `process` 能力 → 整包拒绝，记 `unsupported-capability`（防越权执行命令）。
- `ui` 为空或 `host` 正常；其它值记 warning `non-host-ui`，宿主只读数据、不加载其页面。
- 声明了 `stickerPack` 但缺少 `sticker-pack.json` → `missing-pack-file`。
- 用户目录下的数据包还必须通过 T-49 安装登记与整树完整性校验：未登记记 `plugin-not-installed`、被篡改/缺失记 `plugin-modified` 并整包跳过，且同目录名预置插件不会回退复活（fail-closed）；目录名必须等于 `plugin.json` 的 `id`（不一致记 `manifest-id-mismatch`）。

## 3. sticker-pack.json（schemaVersion = 1）

```json
{
  "schemaVersion": 1,
  "name": "猫咪日常",
  "license": "CC0-1.0",
  "source": "https://example.com/pack-neko",
  "characters": ["xiaobai", "xiaojimao", "duo"],
  "entries": [
    { "file": "stickers/happy/01.gif", "state": "happy", "weight": 1.5, "label": "开心跳跳" },
    { "file": "stickers/sleep/01.gif", "action": "sleep", "emotion": ["calm"] },
    { "file": "stickers/duo/comfort.gif", "state": "chin", "emotion": ["comfort"] },
    { "file": "stickers/chat/love.gif", "state": "love", "sticker": ["love", "happy"] }
  ]
}
```

### 3.1 包级字段

| 字段 | 必填 | 规则 |
| --- | --- | --- |
| `schemaVersion` | 是 | 必须为整数 `1`，否则 `unsupported-schema` |
| `name` | 否 | 缺省用 `plugin.json` 的 `name`；超过 60 字截断并记 `name-truncated` |
| `license` | **是** | 非空字符串且 ≤80 字；缺失/空 → `missing-license`，超长 → `invalid-license`（版权口径见 §7） |
| `source` | 否 | 素材来源说明，≤300 字，超出截断并记 `source-truncated` |
| `characters` | 否 | `["xiaobai", "xiaojimao", "duo"]` 的非空子集；缺省 `["xiaobai", "xiaojimao"]`；非法 → 整包 `invalid-characters` |
| `entries` | 是 | 数组，1–120 条；超过 120 条只保留前 120 条并记 `too-many-entries`（warning） |

### 3.2 条目字段

| 字段 | 必填 | 规则 |
| --- | --- | --- |
| `file` | 是 | 相对插件根目录的 POSIX 路径，必须以 `.gif` 结尾，≤200 字符；禁止 `..`、`.` 段、反斜杠、盘符/冒号（含 NTFS 备用流）、UNC、前导 `/`、控制字符 |
| `state` | 否 | 25 个状态之一（下表）；未知 → 条目跳过并记 `unknown-state` |
| `action` | 否 | 27 个动作目录之一；未知 → `unknown-action` |
| `emotion` | 否 | 6 个同框情绪（`sad` `scared` `comfort` `happy` `playful` `calm`）的非空子集；未知 → `unknown-emotion`；正负向混写（`happy`/`playful` 与 `sad`/`scared` 同时出现）→ `emotion-polarity-mix` |
| `sticker` | 否 | 12 个聊天贴纸 id（`happy` `celebrate` `love` `pet` `play` `sleeping` `eating` `chin` `peek` `cry` `angry` `relax`）的子集；未知 → `unknown-sticker` |
| `weight` | 否 | 数字，默认 `1`；超出 `0.1–3.0` 钳制并记 `weight-clamped`（warning）；非数字按 `1` 处理并记 `invalid-weight`（warning） |
| `label` | 否 | 展示名，≤40 字；超出截断并记 `label-truncated`（warning） |

至少声明 `state` / `action` / `emotion` / `sticker` 之一，否则条目跳过并记 `unmapped-entry`。
注意字段名是单数 `state`（值可为字符串；输出结构里的 `states` 数组是宿主解析结果，不是输入字段）；
官方示例 `examples/plugins/sticker-pack/sticker-pack.json` 已按此契约修复，开箱零 `unmapped-entry` 且可正常加载帧。
同一文件被多条 entry 引用时以**第一条有效条目**为准，后续记 `duplicate-entry`（warning）。

### 3.3 状态 / 动作词表（与 `src/petCharacters.ts` 同步）

| state（25） | → action | state | → action |
| --- | --- | --- | --- |
| `idle` | `idle` | `resting` | `relax` |
| `listening` | `peek` | `working` | `work` |
| `attention` | `paper` | `pet` | `pet` |
| `eating` | `eat` | `pickup` | `pickup` |
| `scared` | `scared` | `sleeping` | `sleep` |
| `celebrate` | `hop` | `happy` | `happy` |
| `relax` | `relax` | `chin` | `chin` |
| `spin` | `spin` | `play` | `play` |
| `hide` | `hide` | `chase` | `chase` |
| `peek` | `peek` | `angry` | `angry` |
| `cry` | `cry` | `love` | `love` |
| `ride` | `ride` | `bath` | `bath` |
| `costume` | `costume` | | |

动作词表（27）= 上述 23 个状态动作的并集 + 仅出现在内置回退链里的 `groom`、`nervous`、`deep`、`walk`。

判定语义（`entryMatchesTarget`，纯函数、不走内置 `ACTION_FALLBACK` 扩散）：

1. `entry.state` 必须与目标状态**精确相等**；
2. 或 `entry.action` 等于目标状态的 `state → action` 映射结果（例如 `sleeping → sleep`、`celebrate → hop`）；
3. 只声明了 `emotion`（没有 `state` / `action`）的条目，按 `STATE_DUO_EMOTIONS` 反推可命中的状态：`sad → cry`、`scared → scared`、`comfort → pet/pickup/chin`、`happy → eating/celebrate/happy/love/costume`、`playful → spin/play/hide/chase/peek/ride`、`calm → idle/resting/listening/working/attention/sleeping/relax/bath`（`angry` 无可靠情绪，不参与推导）；一旦条目显式写了 `state` 或 `action`，不再按情绪推导；
4. `duo` 角色还必须满足：包级 `characters` 含 `duo`，且目标同框情绪（`duoEmotionForState` / 剧本覆盖）出现在 `entry.emotions` 中；未声明 `emotion` 的条目在 `duo` 下永不命中；
5. 包的 `characters` 必须包含当前角色（`xiaobai` / `xiaojimao` / `duo`）。

## 4. 配额与校验规则（V1–V9）

| 常量 | 值 | 超限行为 |
| --- | --- | --- |
| `MAX_GIF_BYTES` | 2 MB / 文件 | 该条目跳过，记 `gif-too-large` |
| `MIN_GIF_DIMENSION` / `MAX_GIF_DIMENSION` | 16 / 512 像素 | 该条目跳过，记 `invalid-gif-dimensions` |
| `MAX_ENTRIES_PER_PACK` | 120 条 / 包 | 只保留前 120 条，记 `too-many-entries` |
| `MAX_PACK_BYTES` | 20 MB / 包 | **整包跳过**，记 `pack-too-large`（避免半残包） |
| `MAX_GLOBAL_ENTRIES` | 360 条（所有启用包） | 按 `pluginId` 字典序保留靠前包，后续包整包跳过并记 `global-cap-limit` |
| `MAX_GLOBAL_BYTES` | 60 MB（所有启用包） | 同上 |
| `maxPerState`（前端设置） | 默认 12，上限 24 | 每状态追加帧数上限，见 §6 |

| 规则 | 内容 | issue code |
| --- | --- | --- |
| V1 | `plugin.json` 合法、声明 `stickerPack`、有合法 `sticker-pack.json`，`schemaVersion = 1`，`license` 必填 | `missing-pack-file` / `invalid-json` / `invalid-manifest` / `unsupported-schema` / `missing-license` / `invalid-license` |
| V2 | `file` 词法安全（相对 POSIX `.gif` 路径，无穿越/绝对/盘符/UNC/控制字符） | `unsafe-path` / `not-gif-extension` |
| V3 | 文件真实存在且为普通文件；符号链接拒绝；`canonicalize()` 后仍须位于插件目录内（目录 junction 逃逸同样拒绝） | `missing-file` / `not-a-file` / `symlink-rejected` / `path-escape` |
| V4 | GIF 魔数 `GIF87a`/`GIF89a`、逻辑屏幕宽高 16–512、结构完整（含全局色表长度与结尾 `0x3B` 哨兵，截断 GIF 拒绝） | `invalid-gif` / `invalid-gif-dimensions` |
| V5 | 单文件/单包/全局字节配额 | `gif-too-large` / `pack-too-large` / `global-cap-limit` |
| V6 | 词表校验（state/action/emotion/sticker/characters）、情绪极性、至少一个映射 | `unknown-state` / `unknown-action` / `unknown-emotion` / `unknown-sticker` / `emotion-polarity-mix` / `unmapped-entry` / `invalid-characters` |
| V7 | 数据包不得声明 `actions` 或 `process`；v1 的 `stickerPackManager` 仅 `id = sticker-pack` 且 `ui = host` 有效（v2 清单只允许 `stickerPack` 数据能力，预置 `sticker-pack` 因 `id = sticker-pack` 天然满足管理器身份且不触发 `manager-capability-ignored`）；预置根下的数据包还会核对 `preset-baseline.json` 发行哈希，不一致整包跳过 | `unsupported-capability` / `manager-capability-ignored` / `plugin-modified` |
| V8 | 全局 360 条 / 60 MB 上限只统计启用中的包（停用包不占额度，但仍返回用于管理展示） | `global-cap-limit` |
| V9 | 输出确定性：`packs` 按 `pluginId` 排序，条目按 `id = <pluginId>:<relativeFile>` 排序；`revision` 为内容指纹 | —（顺序与 `revision` 断言） |

问题（issue）分级：

- **包级 error**：整包不进入 `packs`，记在目录顶层 `issues`（含 `pluginId`、`code`、`message`、`severity`）；
- **条目级 error**：只跳过该条目，记在 `packs[].issues`（带 `entry` 字段：相对文件名或 `#index`）；
- **warning**：包/条目仍生效，但记入 `packs[].issues` 供管理面板展示。

## 5. 安装 zip 预检（防 zip 炸弹 / 路径穿越）

`preview_plugin_package` / `install_plugin` / `upgrade_plugin` 先做来源前置守卫（拒绝空串/URL/UNC，返回 `[source_invalid]`），再对本地 `.zip` 跑 `zip_preflight`（只读 EOCD 与中央目录，不解压、不写盘；错误统一带冻结错误码前缀并写 `denied` 审计）：

- 压缩包文件本身 ≤ 200 MB；
- 条目数 ≤ 5000；
- 声明的解压后总大小 ≤ 200 MB（即使压缩包只有几 KB，声明 300 MB 也会被拒绝）；
- 拒绝 zip64 标记（条目数 `0xFFFF` / 尺寸或偏移 `0xFFFFFFFF`）与多卷 zip；
- 拒绝不安全条目名：`..` / `.` 段、前导 `/` 或 `\`、盘符与冒号（含 `C:` 与 NTFS 备用流）、NUL；允许 `dir/` 形式的目录条目；
- 中央目录越界、签名错误、截断等损坏压缩包直接拒绝，不进入解压。

解压或定位 `plugin.json` 失败时会清理临时 staging 目录。

## 6. 只读目录命令与覆盖层

### 6.1 `list_pet_sticker_packs`

Rust 命令（只读扫描用户插件目录 + 预置插件目录；不依赖 F 盘）。生产入口走 `scan_packs_in_roots`：
跳过 `.` 开头目录、用 `plugin_package::validate_manifest_in_dir` 校验清单，并对用户目录强制核对
`installed.json` 登记与整树完整性（未登记/被篡改整包跳过并记 `plugin-not-installed` / `plugin-modified`，
同 id 预置插件不回退）；`scan_packs` 保留为不做登记校验的纯目录扫描入口供单测使用。

```json
{
  "revision": 3029147291,
  "managerDisabled": false,
  "packs": [
    {
      "pluginId": "pack-neko",
      "pluginName": "猫咪表情包",
      "pluginVersion": "1.0.0",
      "pluginPath": "…\\plugins\\pack-neko",
      "packPath": "…\\plugins\\pack-neko\\sticker-pack.json",
      "name": "猫咪表情包",
      "license": "CC0-1.0",
      "source": "https://example.com/pack-neko",
      "characters": ["xiaobai", "xiaojimao"],
      "disabled": false,
      "entries": [
        {
          "id": "pack-neko:stickers/happy/01.gif",
          "pluginId": "pack-neko",
          "file": "…\\plugins\\pack-neko\\stickers\\happy\\01.gif",
          "relativeFile": "stickers/happy/01.gif",
          "states": ["happy"],
          "actions": [],
          "emotions": [],
          "stickers": [],
          "weight": 1.5,
          "label": "开心跳跳",
          "bytes": 64588,
          "width": 240,
          "height": 240
        }
      ],
      "issues": []
    }
  ],
  "issues": []
}
```

- `revision` 是目录内容的 52 位确定性指纹（FNV-1a，落在 JS 安全整数范围），内容不变则不变、任何字段变化则变化；`0` 表示空/未加载。
- `file` 返回原始普通绝对路径（不带 `\\?\` 前缀），供前端 `convertFileSrc` 匹配资产协议。
- `disabled` 来自 `pinned_window::disabled_plugins()`；停用包仍返回（带标记）便于管理面板展示，但不计入全局配额，前端覆盖层也会跳过。

### 6.2 前端加载器与设置

- `src/petStickerPackTypes.ts`：纯类型、词表常量、`normalizeStickerPackSettings`、`parsePetStickerPackCatalog`（防御性解析）、`withDisabledPlugins`。
- `src/petStickerPacks.ts`：目录 store + hooks。
  - 首次订阅后在浏览器空闲时调用 `list_pet_sticker_packs`，**2s 超时**；失败/超时静默回退空目录（只用内置表情）。
  - 监听 `maltese-plugins-changed`、`maltese-plugin-state-changed`、`maltese-pet-sticker-packs-changed` 与 `storage`（`maltese-disabled-plugins` / `null`）自动重扫。
  - `usePetStickerPackOverlay()` = 目录（叠加前端 `disabledIds` 镜像）+ `sticker-pack` 设置命名空间，主狗 / 陪玩狗 / 跟随狗共用。
- 设置命名空间 `maltese-plugin-ui-settings-v1` → `plugins["sticker-pack"]`：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `petRotation` | `true` | 桌宠轮播是否追加表情包覆盖帧 |
| `chatStickers` | `false` | 聊天贴纸是否追加候选（S6 接线，默认关闭，不改变现有聊天链路） |
| `maxPerState` | `12` | 每个状态追加帧上限，钳制到 `0–24`；`0` 暂停覆盖层 |
| `packOverrides` | `{}` | 单包开关；`false` 表示该包不生效 |

管理面板（S5，`src/plugins/sticker-pack/stickerPackSettings.ts`）读写该命名空间；所有读取先经
`mergePluginSettings` 补齐类型，再经 `normalizeStickerPackSettings` 钳制与过滤。未安装管理面板时缺省即默认值。

### 6.3 覆盖层解析与回退链

- `src/petStickerPackOverlay.ts`（纯函数，Node 单测直接 import）：
  - `overlayBudget(baseCount, maxPerState) = min(maxPerState, max(1, floor(baseCount / 2)))`（`maxPerState <= 0` → 0）。
  - `mergePackFrames(base, overlayFrames, budget)`：内置帧永远在前，覆盖帧去重（含与内置帧相同 URL）并按预算截断；不改输入数组。
  - `packEntriesForTargets` / `packFramesForTargets`：按 `pluginId`、`entry.id` 确定性排序，跨目标去重；过滤 `managerDisabled`、`disabled`、`packOverrides` 与 `petRotation / maxPerState`。
  - `packEntriesForSticker` / `packStickerCandidates`：聊天候选纯函数（`chatStickers: false` 默认返回空）。
- `src/petGifRotation.ts` 的 `rotationFramesForState(config, state, rotationStates?, character?, duoEmotion?, overlay?)`：可选第 6 参数；无 `overlay` 时行为与旧实现逐字节一致；有覆盖时每个目标状态单独计算预算并合并，最后整体去重。
- `src/petFrameFallback.ts`：`applyBuiltinFrameFallback` / `clearFrameFallback`，`img.onError` 切回内置帧且**只回退一次**（`dataset.fallbackApplied = "1"`），`onLoad` 清理标记以便下一次 src 变化仍可回退。
- 三个渲染入口均已接入：主狗（`src/App.tsx` 待机播放列表与轮播帧）、陪玩狗（`src/CompanionPet.tsx`）、跟随狗（`src/CursorPet.tsx`）。

回退矩阵：

| 场景 | 行为 |
| --- | --- |
| 无任何表情包插件 | 目录为空对象 → 覆盖层为空 → 帧列表 = 内置（逐项一致） |
| 数据包被停用（Rust 或前端镜像） | 该包跳过 → 内置 |
| 数据包被卸载 | `maltese-plugins-changed` 触发重扫，包消失；即使事件未到，`img.onError` 回退内置 |
| 管理插件被停用 | `managerDisabled = true` → 暂停全部包 → 内置 |
| 设置 `petRotation: false` 或 `maxPerState: 0` | 覆盖层为空 → 内置 |
| 目录命令失败 / 2s 超时 | 空目录 → 内置 |
| 扫描后文件被删除/移走 | 该帧加载失败 → `onError` 立即切回内置帧（一次），重扫后条目消失 |
| 扫描时文件缺失 / 符号链接 / 损坏 GIF | 该条目被跳过并记 issue，其余条目与内置正常 |
| 整包非法（缺 license / schema 错误 / 越权能力 / 超 20 MB） | 整包跳过并记顶层 issue → 内置 |

内置回退顺序不变：`characterFramesForState()`（动作 → `ACTION_FALLBACK` 链）→ 最终兜底小白 `idle`。覆盖层只做「追加」，从不替换内置帧、不写入 `assets/pets` 或轮播配置。

### 6.4 管理面板宿主插件（S5）

- **预置插件（T-71 起随包 Preset 分发）**：`examples/plugins/sticker-pack/plugin.json`（`schemaVersion: 2`、`license: "MIT"`、
  `ui: "host"`、`capabilities: ["stickerPack"]`、`actions: []`）与自带示例包 `sticker-pack.json` + 自绘 CC0 GIF（`demo/wave.gif`）；
  由 `tauri.conf.json` `bundle.resources`（NSIS `<安装目录>/plugins/sticker-pack`）与 `scripts/pack-plugins.ps1`（便携
  `<安装目录>/resources/plugins/sticker-pack`）随应用预置到预置根，按 `Preset` 信任与 `preset-baseline.json` 哈希加载，
  **应用预置、开箱即用，不再需要用户安装**。旧分发方式里的 `sticker-pack.zip` **不再随版本产出或上传 GitHub Release**，
  也不得让用户手装（本地 Local 安装 `ui: "host"` 或 `sticker-pack` 保留 id 会被 `host_ui_reserved` / `reserved_plugin_id` 拒绝）。
  预置卡片支持停用/启用（停用通过 `disabledIds` 让扫描返回 `managerDisabled: true`，暂停全部表情包并回退内置帧），
  不可卸载（`locked: true`，后端 `plugin_locked`）。
- **宿主注册**：`src/plugins/pluginHostRegistry.tsx` 注册 `"sticker-pack"` → `StickerPackPlugin`；插件中心卡片因
  `ui: "host"` 自动启用既有的 hover「加入标签栏 / 移出标签栏 + 设置」两按钮，纯数据包无界面属预期。
- **面板结构**（`src/plugins/sticker-pack/`）：
  - `StickerPackPlugin.tsx`：头部标题 +「设置」按钮（`aria-expanded` / `aria-controls`）+ 刷新按钮；概览（已装包数、
    当前生效包数、生效帧数、插件总占用与内置素材始终保留说明）；顶层校验问题列表（只读展示 `catalog.issues`）；
    空状态（引导去插件中心安装 + 「打开插件目录」，不提供任意路径输入框）；`managerDisabled` 横幅。
  - `StickerPackCard.tsx`：名称、`pluginId · v版本`、作者 / `license` / `source` / 适用角色、条目数与状态计数、
    校验徽标与红/黄 issue 明细、单包「参与轮播」开关（`packOverrides`）、插件级「停用/启用插件」「卸载/确认卸载」
    （两段点击确认，管理插件本体隐藏这两项以免自卸载）；预览默认折叠，展开后首屏最多 24 张（`loading="lazy"`），
    其余按 24 张一页「显示更多」，加载失败显示占位不破图。
  - `stickerPackSettings.ts`：`useStickerPackSettings`、`setStickerPackSetting`、`setStickerPackOverride`、
    `resetStickerPackSettings`、`normalizeStoredStickerPackSettings` 等；写入 `maltese-plugin-ui-settings-v1` 的
    `sticker-pack` 命名空间，同窗口广播 + 跨窗口 `storage` 同步。
  - `stickerPackPanelLogic.ts`：纯函数（状态汇总、条目状态反查、`packEffectiveStatus`、`withPackOverride`、
    `formatByteSize`、`estimateOverlayPercent` 等），Node 单测直接 import。
  - `stickerPackPluginActions.ts`：复用既有 `set_plugin_enabled` / `remove_plugin` 命令与插件中心同款本地镜像、
    迁移标记、卸载清理（Tab 显隐、插件命名空间、单包开关、停用标记），完成后广播 `maltese-plugins-changed` 并重扫目录。
- **设置意图**：面板使用 `usePluginSettingsRequest("sticker-pack")` + `consumePluginSettingsRequest`，收到请求后展开
  设置区、`scrollIntoView({ block: "nearest" })` 并聚焦首个 `role="switch"` 开关；设置区根节点带
  `data-plugin-settings="sticker-pack"`。统一设置窗口（`SettingsWindow.tsx`）与表情轮播设置页不新增任何插件开关。
- **设置项 UI**：`petRotation` 开关、`chatStickers` 开关（标注待聊天接入）、`maxPerState` 滑条（0–24，显示当前值、
  以常见 80 张内置帧估算的插件候选占比）与「恢复默认设置」按钮。
- **即时回退内置**：单包开关写入设置 store 后，主狗/陪伴狗/跟随狗订阅的 `usePetStickerPackOverlay` 立即重算并只使用内置帧；
  插件级停用先写前端 `disabledIds` 镜像（`withDisabledPlugins` 立即剔除该包），再调 Rust 同步并重扫；卸载成功后清理本地
  偏好并重扫目录。任何一步失败都会回滚/提示，覆盖层不会残留失效帧。
- **i18n**：面板文案位于 `Translations.stickerPack`（`src/i18n/types.ts`、`locales/zh-CN.ts`、`locales/en.ts`）。
- **滚动布局**：Tab 页由外层 `.plugin-tab-page__scroll` 滚动，根节点不套第二层滚动；独立插件窗口下
  `.plugin-window__body > .sticker-pack-page` 设 `overflow-y: auto`。

## 7. 版权与素材口径

- `license` 必填且非空：作者必须写明素材来源与授权（自有 / CC0 / CC-BY / 已获授权等），空值整包拒绝。
- 不得把官方微博表情包或任何未授权素材重新打包分发；内置 `assets/pets` 仅作为内置回退，插件包不得写回、覆盖或复制到该目录。
- 插件作者对包内素材版权负责；宿主只做本地只读加载与展示，不代为分发。

## 8. 代码位置与测试

| 层 | 文件 | 内容 |
| --- | --- | --- |
| Rust 校验/目录 | `src-tauri/src/pet_sticker_packs.rs` | 清单解析 V1–V9、`inspect_gif`、`scan_packs` / `scan_packs_in_roots`、`list_pet_sticker_packs`、词表常量 |
| Rust 单测 | `src-tauri/src/pet_sticker_packs_tests.rs` | 合法包/畸形清单/路径穿越/junction/词汇/GIF/配额/全局上限/词表同步/真实素材校验/登记完整性与官方示例 |
| Rust zip 预检 | `src-tauri/src/plugins.rs` | 来源前置守卫 + `zip_preflight` 接入 `preview_plugin_package` / `install_plugin` / `upgrade_plugin` + 冻结错误码/审计/单测 |
| 命令注册 | `src-tauri/src/lib.rs` | `mod pet_sticker_packs;` 与 `pet_sticker_packs::list_pet_sticker_packs` |
| TS 契约/覆盖层 | `src/petStickerPackTypes.ts`、`src/petStickerPackOverlay.ts`、`src/petStickerPacks.ts`、`src/petFrameFallback.ts` | 类型、设置归一化、纯函数解析、只读 store/hooks、回退助手 |
| 前端接线 | `src/petGifRotation.ts`、`src/App.tsx`、`src/CompanionPet.tsx`、`src/CursorPet.tsx` | 可选覆盖层参数、三处渲染入口、`onError` 回退内置 |
| 管理面板（S5） | `src/plugins/sticker-pack/StickerPackPlugin.tsx`、`StickerPackCard.tsx`、`StickerPackPlugin.css`、`stickerPackSettings.ts`、`stickerPackPanelLogic.ts`、`stickerPackPluginActions.ts`、`src/plugins/pluginHostRegistry.tsx`、`src/i18n/*` | 列表/概览/校验问题/预览/开关/设置区、设置意图、插件停用与卸载、`Translations.stickerPack` |
| 示例插件（S5） | `examples/plugins/sticker-pack/plugin.json`、`sticker-pack.json`、`demo/wave.gif` | `ui: "host"` 管理面板 + 自绘 CC0 示例包 |
| Node 单测 | `tests/pet-sticker-packs.test.mjs`、`tests/sticker-pack-plugin.test.mjs` | 覆盖层预算/合并/匹配/duo 情绪/回退/解析/词表同步；面板契约、设置纯函数、示例插件与红线 |

验证命令：

```bash
node --test tests/pet-sticker-packs.test.mjs tests/sticker-pack-plugin.test.mjs
node --test tests/plugin-hover-settings-contract.test.mjs tests/plugin-settings.test.mjs tests/release-plugin-scope.test.mjs
npx tsc --noEmit
cargo test --locked --offline --lib pet_sticker_packs
cargo test --locked --offline --lib zip_preflight
cargo check --locked --offline --lib   # CARGO_TARGET_DIR / TEMP 指向独立临时目录
```

## 9. 后续排期（不在本轮 S0+S1+S5 范围）

- **S6**：聊天贴纸链路接入 `packStickerCandidates`（默认 `chatStickers: false`，不改变现有 `<sticker:xxx>` 行为）。
- **S9**：演示包生成脚本（`scripts/gen-demo-sticker-pack.mjs` 与完整 CC0 演示 GIF）、QA 手测清单与发版文档收尾。
- 原生桌宠渲染（Phase 2）如接入 GIF 轮播，复用同一份目录 JSON 与 §3.3 判定语义。