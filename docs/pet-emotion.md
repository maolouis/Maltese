# 桌宠统一情绪内核（T-62 S1+S2）

本轮范围：**只做 S1（统一情绪词表 + 确定性匹配器 + 状态/表情兼容层）与 S2（聊天 / 待办 / 消息提醒 / 前台活动接入）**。
视频评论气泡（S3+）与原生浮层叠加（S8）不在本轮改动内；视频评论继续强制 `Strict`，没有放开任何工具权限。

## 1. 分层与文件

```text
内容信号（标题 / 标签 / 简介 / 类别 / 互动强度 / 场景）
  → PetMood（src/petEmotion.ts，8 个情绪 id）
  → PetState（pickStateForMood，复用既有 25 个标准 state，不新增状态名）
  → 角色帧池（既有 characterFramesForState / duo 情绪筛选 / 后续 T-67 Provider）
```

| 文件 | 变更 |
| --- | --- |
| `src/petTypes.ts` | 抽出运行时 `PET_STATES` 常量（24 个现有 state，类型 `PetState` 由它派生，值不变） |
| `src/petEmotion.ts` | 新增：`PetMood` 词表、双向情绪映射、`EMOTION_STATE_WEIGHTS`、`pickStateForMood`、`inferPetMood`、`resolveSceneMood`、`stickerIdToMood`、T-60 hint 构造器；纯函数，无 React / Tauri / 网络依赖。2.1.1 集成按 900 行模块预算拆为 `src/petEmotionCore.ts`（词表 / 映射 / 状态权重与 hint）与 `src/petEmotionInference.ts`（关键词匹配 / 活动与场景决策），本文件保留统一 re-export，导出与纯函数约束不变 |
| `src/petInteractions.ts` | `PetEmotion` 类型移到 `petEmotion.ts` 并原样 re-export；`inferPetEmotion` 改为 `resolveSceneMood({scene:"chat"})` 的薄封装；新增 `interactionForMood` |
| `src/App.tsx` | 聊天回复、待办开始/提醒/完成、QQ/微信/邮箱提醒、前台活动统一走 `resolveSceneMood` + `interactionForMood`；活动状态不再直接查 `ACTIVITY_MOODS` |
| `src/assistantSupport.ts` | 未改，`ACTIVITY_MOODS` 作为兼容兜底保留导出（App 不再用它决定状态） |
| `tests/pet-emotion.test.mjs` | 新增：15 组定向测试，59 条 fixture 准确率 100%，含 T-67/T-60 兼容与 Strict 静态红线 |
| Rust | **未改**（无需 `cargo check`；视频评论 `generate_video_comment` 仍传 `source="video-comment"` + `force_strict=true`） |

## 2. 统一词表：`PetMood`

```ts
PET_MOODS = ["happy", "playful", "calm", "comfort", "sad", "scared", "angry", "neutral"]
ANNOTATABLE_PET_MOODS = 前 7 个（不含 neutral）
```

- `happy / playful / calm / comfort / sad / scared` 与既有 `DuoEmotion` **同名同义**；`DUO_EMOTIONS` 全部落在 `PET_MOODS` 中。
- `angry` 是 `PetMood` 内建补充；`duo` 没有 angry 情绪帧，`moodToDuoEmotion("angry")` 返回 `null`，走单角色 `angry` 动作帧回退（绝不拿 `scared` 帧充数）。
- `neutral` 表示无有效信号 / 置信度不足 / 非法输入，**不参与帧标注**；选择器一律回落 `idle`。
- `PET_MOOD_LABELS` 提供中文展示名；`petMoodFromLabel / normalizePetMood` 支持英文 id（不区分大小写）与中文别名；未知/非法值一律归一 `neutral`。

### 旧 `PetEmotion` 映射（保持旧导出与旧互动动画兼容）

`PET_EMOTIONS` 仍为 8 个旧值：`happy / comfort / encourage / curious / surprised / sleepy / celebrate / listen`。

| `PetEmotion` | `PetMood` | 说明 |
| --- | --- | --- |
| `happy` / `celebrate` | `happy` | 聊天庆祝类互动 |
| `comfort` / `listen` / `encourage` | `comfort` | 陪伴 / 倾听 / 鼓励 |
| `curious` / `sleepy` | `calm` | 好奇、困倦统一归静 |
| `surprised` | `playful` | 惊喜归玩闹 |

反向 `moodToPetEmotion(mood, ctx)`：`happy→celebrate`、`playful/scared/angry→surprised`、`calm→sleepy`（专注类活动/会议/文档→`listen`）、`comfort/sad→comfort`、`neutral` 按旧 `kind` 兜底（`meeting/document→listen`、`game/chat→happy`、其余 `comfort`）。场景专属：`todo-start→encourage`、`todo-reminder→listen`、`todo-complete→celebrate`、`notification` 默认 `curious`（紧急摘要 `comfort`）。

## 3. `PetMood → PetState` 权重表

只使用既有标准 state；顺序即同分时的确定性优先序。

| mood | 候选 state（权重） |
| --- | --- |
| `happy` | `happy`(1.0), `celebrate`(0.5), `love`(0.3), `play`(0.25) |
| `playful` | `play`(1.0), `chase`(0.4), `spin`(0.25), `peek`(0.25), `happy`(0.2) |
| `calm` | `relax`(1.0), `idle`(0.6), `chin`(0.3), `peek`(0.2) |
| `comfort` | `pet`(0.7), `love`(0.5), `chin`(0.4), `relax`(0.3) |
| `sad` | `relax`(0.7), `cry`(0.35), `pet`(0.3), `chin`(0.2) |
| `scared` | `scared`(0.8), `hide`(0.35), `peek`(0.25) |
| `angry` | `angry`(0.6), `scared`(0.2) |
| `neutral` | 无（直接 `idle`） |

### `pickStateForMood(mood, ctx)` 选择与降级规则

确定性纯函数，零随机：

1. `mood` 归一；`neutral` / 非法 / 无候选 → `idle`（fallback）。
2. 用 `ctx.hasFrames(state)` 过滤当前角色没有帧的 state；全部无帧 → `idle`。
3. `ctx.recentStates` 里的最近状态优先让位（同族轮换：`happy↔celebrate↔love`、`play↔chase` 等）；若全部候选都在 recent 里则保留候选，避免无谓 fallback。
4. `ctx.preferredState` 仅当该 state 在本情绪的候选表且有帧时生效（例如通知偏好 `peek`）。
5. `moodWeight × min(2, vitalsWeight)` 取最大；`ctx.vitals` 会经 `weightsForVitals` 转成乘子，`ctx.vitalsWeights` 可直接传表。vitals 只是乘子，内容情绪始终决定候选族，且乘子上限 2 防止 vitals 反客为主。
6. 同分按权重表顺序（完全确定性）。

## 4. `inferPetMood(signal)` 确定性匹配器

```ts
type EmotionSignal = {
  source: "video" | "chat" | "todo" | "notification" | "activity" | "manual";
  text?: string; title?: string; description?: string;
  tags?: readonly string[]; category?: string;
  interests?: readonly string[]; engagement?: number; at?: number;
};
// 返回 { mood, confidence, reason, matched }
```

规则（无随机、无时间、无模型调用）：

1. **字段权重**：标题/主文本 `1.0`；首个标签 `0.8`；简介/补充文本 `0.5`；次要标签 `0.3`。
2. **词典强度**：强词 `1.0`、常用词 `0.8`（中英混合，见 `PET_MOOD_KEYWORDS`）；同字段内长词命中时不重复累计其子串。
3. **命中上限**：每个 mood 最多累计 2 个最强命中词，避免长标题堆词。
4. **否定保护**：中文否定前缀（`别 / 不要 / 不 / 没 / 勿 / 莫 / 非` + `太/很/非常…`）与英文否定前缀（`not / no / never / don't…`）后的关键词不计分；「别难过」「不要太难过」由 comfort 词典整句接住。
5. **类别先验**：`PET_CATEGORY_PRIORS` 只在已有至少一个关键词命中时叠加（游戏/体育 +playful、搞笑/美食 +happy、知识/科技/教程 +calm、萌宠 +happy/+comfort、音乐 +calm 等）；**无命中绝不凭空造情绪**。
6. **互动强度**：`engagement ≥ 0.6` 时对已命中 mood 乘 `1.0–1.25`；无命中仍 neutral。
7. **强负向口碑**：`interests` 含 `blocked / filtered / dislike / muted / 屏蔽 / 不感兴趣 / 拉黑` → 直接 `neutral`。
8. **阈值**：最高分 `≥ 0.6` 且领先第二名 `≥ 0.2` 才输出，否则 `neutral`（`reason` 区分 `low-confidence` / `low-margin`）。
9. **同分序**：`happy > playful > calm > comfort > scared > sad > angry`；`confidence = clamp(score / 1.5, 0, 1)`（保留 3 位小数）。

降级语义：空文本 / 乱码 / 中性日常 → `neutral / no-signal`；低分 → `low-confidence`；多情绪冲突或语气模糊 → `low-margin`；未知/非法 mood → `neutral`；选择器最终都回落 `idle` 轮播，不破图、不中断。

## 5. T-67 表情包映射兼容

- `STICKER_MOOD_MAP`（12 个内置聊天表情）：
  `happy / celebrate / love → happy`；`play → playful`；`sleeping / relax → calm`；`pet / chin → comfort`；`cry → sad`；`angry → angry`；`eating → happy`；`peek → calm`（`stickerIdToMood("peek", { peek: "playful" })` 可切 playful）。
- `stickerIdToMood(id, options?)`：不区分大小写；未知 id 返回 `neutral`，不抛错。
- T-67 插件 `emotionMap` 的 key 使用 `ANNOTATABLE_PET_MOODS`（7 个，不含 `neutral`）；插件新增 sticker id 通过 `options.overrides` 注入，无需改主程序映射表；`isPetMood / normalizePetMood` 可直接用于 manifest / 日志校验。

## 6. T-60 原生 state hints 兼容

`report_native_pet_state` 的 S8 叠加字段约定为 additive：`mood? / frameHints? / ttlMs?`，旧调用 `{state}` 不受影响。S1 先冻结类型与校验器，本轮不发 IPC：

```ts
buildNativePetStateHint({ state, mood?, frameHints?, ttlMs? })
  → { state, mood?, frameHints?, ttlMs? }
```

- `state` 必须是 25 个标准 state（24 个 `PetState` + 原生既有 `resting`）；未知一律回 `idle`。
- `mood` 归一 `PetMood`；非法字符串 → `neutral`；未传 / `null` 则省略字段。
- `frameHints` 只接受 `assets/pets/...`（允许前导 `/`，统一去前导斜杠）：拒绝 `..`、协议 `://`、`\\`、`:`、控制字符、`?#` 查询串；去重、最多 8 张（`NATIVE_FRAME_HINT_LIMIT`）；空则省略。
- `ttlMs` 只保留合法正值并上限 60s（`NATIVE_STATE_HINT_MAX_TTL_MS`）。

## 7. S2 场景接入

`resolveSceneMood(input)` 统一输出 `{ mood, confidence, reason, matched, scene, emotion, state, stateFallback }`；`interactionForMood(mood, opts)` 再转成 `startPetInteraction(kind, emotion)` 入参。

| 场景 | mood | emotion | 默认 state | 说明 |
| --- | --- | --- | --- | --- |
| 聊天回复（模型带 `[情绪:…]`） | 标签映射 | 保留模型标签 | 按 mood 选 | 标签优先于文本推断 |
| 聊天回复（无标签） | `inferPetMood(chat)` | `moodToPetEmotion` | 按 mood 选 | 「哈哈/完成」→happy/celebrate；「晚安/困」→calm/sleepy；「别难过」→comfort/comfort；无情绪词→neutral，不误判 sad/angry |
| 待办开始（首次提醒） | `comfort` | `encourage` | `pet→love→chin→relax` | `interactionForMood` 保留旧 `comfort` 动画 kind，绝不出现 angry |
| 待办定时提醒 | `calm` | `listen` | `relax` | 专注陪伴，不再复用鼓励文案情绪 |
| 待办完成 | `happy` | `celebrate` | `happy→celebrate…` | 新增完成时庆祝互动 |
| 通知（QQ/微信/邮箱） | 默认 `calm`；紧急词 `comfort` | `curious`；紧急 `comfort` | 默认偏好 `peek` | 不再写死随机；摘要含验证码/风险/失败/逾期/异常等只降为低强度安慰，不跳 scared |
| 前台活动 | 见下表 | 台词文本优先，否则 kind mood | 按 kind mood 选 | `showActivityMood(decision.state)` |

活动 kind → mood（`ACTIVITY_KIND_MOODS`）：`code/document/meeting/browser → calm`；`chat → happy`；`design/game → playful`；`video → neutral`（不再固定 `relax`，留给 S3 视频内容信号）；未知 kind → `neutral`（不覆盖当前状态，回落 idle）。`ACTIVITY_MOODS` 仍保留导出作为旧兼容兜底。

## 8. 安全红线

- 本轮**未改任何 Rust / 权限代码**；`src-tauri/src/doubao_chat.rs` 的 `generate_video_comment` 继续传 `source="video-comment"` + `force_strict=true`，P1-3 注释与 `chat_policy_snapshot(..., force_strict || source != Some("chat"))` 未动。
- `src/petEmotion.ts` 不 import React / `@tauri-apps`，不调用 `invoke / fetch / WebSocket / child_process / eval`；只做本地确定性映射。
- 后续把情绪带入视频评论气泡时，只允许在既有 `video-comment` Strict 会话内追加系统提示/输出解析，严禁改档位或让评论内容触发工具。

## 9. 验证与测试矩阵

环境：Node 26（原生 TS strip-types，用于 `node --test` 直接 import `.ts`）；`npx tsc --noEmit` 使用仓库既有 TypeScript。

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `npx tsc --noEmit` | 通过（exit 0） |
| 新增情绪内核单测 | `node --test tests/pet-emotion.test.mjs` | 15/15 通过；59 条 fixture 准确率 100%（门槛 ≥30 条 / ≥85%） |
| 互动旧回归 | `node --test tests/pet-interactions.test.mjs tests/pet-duo-emotion.test.mjs` | 通过 |
| 视频评论策略回归 | `node --test tests/video-comment-policy.test.mjs` | 通过（策略文件未改） |
| 权限 / 隐私 / 表情相关回归 | `node --test tests/pet-*.test.mjs tests/chat-sticker.test.mjs tests/agent-permission-contract.test.mjs tests/native-state-privacy.test.mjs tests/video-comment-policy.test.mjs` | 241/241 通过 |
| Rust | 未改 Rust | 无需 `cargo check`；未触碰 `Cargo` 临时目录 |

定向断言摘要（详见 `tests/pet-emotion.test.mjs`）：

- 词表：8 个 mood / 7 个可标注 mood / 中文别名 / DuoEmotion 对齐 / `angry→null`。
- 权重：7 张候选表与预研一致；`neutral` 空表；全部 state 属于 `PET_STATES`。
- 匹配器：59 条 8 类 fixture 全中；确定性重复 20 次一致；低分/低领先度/冲突/乱码/空 → neutral；类别先验不单独造情绪；标签/简介权重边界；engagement 乘子与 cap；负向口碑；否定词保护；最多 2 命中词。
- 状态选择：默认主状态；逐级无帧降级直至 idle；vitals 乘子与 `min(2)` 上限；`weightsForVitals` 低指标仍留同族；recent 同族轮换与全 recent 兜底；preferredState 生效条件。
- 兼容性：12 个内置 sticker 映射、peek 选项、插件 overrides；`buildNativePetStateHint` 的 state/mood/frameHints/ttl 过滤与上限。
- S2：`inferPetEmotion` 旧断言原样通过；`resolveSceneMood` 覆盖待办开始/提醒/完成、普通与紧急通知、聊天有/无标签、活动 game/code/video/未知；`interactionForMood` 保留 todo-start 旧动画。
- 静态红线：`petEmotion.ts` 无外部调用；`doubao_chat.rs` 仍强制 `video-comment` Strict；App 不再直接调 `inferPetEmotion` / 查 `ACTIVITY_MOODS`。

## 10. S3 视频内容情绪联动（T-62 S3）

S3 在 S1 内核之上新增 `src/videoCommentFlow.ts`（纯 TS，零 React/Tauri/网络依赖）作为视频情绪与评论确认的唯一决策层，并在 `src/useVideoCommentIntegration.ts`（独立 hook，控制 `App.tsx` 行数预算）接入 overlay：

- 输入事件：Rust 主循环看够 8s 后发 `video-content-mood-input`（`title / description / tags / url / itemKey / sessionId / at`，**不含评论文本**）；会话结束时发 `video-content-mood-clear`。
- `resolveVideoMoodOverlay(payload, options)`：显式 `mood` 可识别则采用（`neutral` 拒绝）；未知字符串 → `invalid-mood`；未给 mood 时只走 `inferPetMood({source:"video", title, description, tags, at})`，低置信/低领先度 → `neutral`；`pickStateForMood` 在当前角色帧池选 state，若落回 `idle`（`no-frames`）则拒绝覆盖并保留 `candidateMood`（默认待机降级）。
- overlay 展示时长 clamp 到 4–8s（默认 5s），`startedAt + durationMs` 到期自动清空；`petState` 优先级：`petAction > videoEmotionOverlay > activityMood > 音乐/attention/working/chatThinking > idle`。duo 角色通过 `moodToDuoEmotion` 广播；`angry → null` 时回落单角色帧池。
- 提案事件 `video-comment-proposal` 复用 `resolveVideoProposalMood`，只消费标题/描述/标签等原始信号，**绝不看 `text` 评论文本**。
- 证据：`localStorage["maltese-last-emotion-overlay"]` 记录 recent overlay（含 invalid-mood、neutral、no-frames、提案过期/决定清理）。

确认/取消不发状态机与门控细节见 [docs/video-comment-confirm.md](video-comment-confirm.md)。