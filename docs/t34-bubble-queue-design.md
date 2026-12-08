# T-34 聊天气泡偶发不弹：根因与串行队列设计

> 版本基线：`origin/release` `e8d3eac`（2.0.8）
> 状态：2.0.9 必修（D4）
> 代码：`src/petBubbleQueue.ts`（新增）、`src/App.tsx`（接入）、`tests/pet-bubble-queue.test.mjs`
> 诊断日志前缀：`[cloud-bubble]`，最后一条同时写入 `localStorage["maltese-cloud-bubble-debug"]`

## 1. 结论先行

「聊天气泡偶发不弹」不是单一 bug，而是**旧实现把门控、覆盖、TTL、流式更新混在同一条直连路径上**：

1. 面板展开 / 手动缩边 / `bubbleOn=false` 时 `showCloudBubble` 直接 `return`，没有队列也没有补播；
2. 后到的气泡直接覆盖正在显示的气泡，前一条连同它的计时器一起被清掉；
3. 流式 delta 绕过门控直接 `applyPetOverlay`，既不刷新 App 侧 TTL，也会覆盖别的通知气泡；
4. App 的 `overlayHideTimerRef` 与 `PetBubble` 内部 TTL 是两套计时器，原生窗口先收起时主窗口没有队列可推进；
5. 悬停面板的 420ms 收起计时可能在云朵气泡弹出后把它误收掉。

T-34 的修复方式是把云朵气泡收口到**单一串行队列**：先入队、再按门控展示、每条播满 TTL、流式只更新同一条、任何情况下都不覆盖不丢弃（除用户明确关闭气泡）。

## 2. 已复现的触发条件

以下条件均按 `e8d3eac` 的代码路径确认；括号内为本次改动前的落点。

| 触发条件 | 旧路径的停点 | 用户看到的现象 |
| --- | --- | --- |
| 聊天流式（主动聊天首个 ≥6 字触发，后续 delta 更新） | 首条走 `showCloudBubble`；delta 和最终文本直接 `applyPetOverlay({mode:"cloud"})`（App.tsx 5857–5885、5999–6011） | 流式期间被通知/悬停覆盖；delta 不刷新 TTL，超过 6s 后气泡先消失再被下一个 delta 拉回（闪烁）；展开面板时最终文本写进不可见浮层 |
| 面板打开（`mode !== "collapsed"`） | `showCloudBubble` 第一道门控直接 return（App.tsx 5646）；`clearPetOverlayForPage` 只清浮层（5534） | 聊天回复、更新提示、待办提醒全部静默丢失，收起面板后也不会补 |
| 手动缩边（点「让小狗睡觉」，`tuckReasonsRef.manual`） | `isTucked && manual && !force` 直接 return（5651）；普通气泡丢失，force 气泡才显示 | 睡觉期间的所有 chat/通知气泡都不弹；醒来也不补 |
| 连续通知（QQ / 微信 / 剪贴板 / 更新 / 待办） | 每次 `showCloudBubble` 都覆盖 `applyPetOverlay` 并清掉上一条的 `overlayHideTimerRef`（5658–5664） | 连来 3 条只看到最后 1 条，前两条无记录 |
| TTL 内二次触发 | 同上：第二条替换第一条，第一条 TTL 被 `clearTimeout` 清掉 | 第一条没播完就消失，像「偶发不弹」 |
| 原生气泡先收起 | `PetBubble.tsx` 自带 TTL 调 `hide_pet_bubble`（PetBubble.tsx 103–108），Rust 广播 `maltese-bubble-closed`；App 只清 ref（App.tsx 8063） | 主窗口不知道气泡已关，下一条仍要等旧 TTL；原生 TTL 与 App TTL 竞争时可能空窗 |
| 悬停后立刻来消息 | 悬停 mouseleave 排 420ms `overlayHideTimerRef`（5583–5598）；旧 `showCloudBubble` 会清，迁移时若漏清则云朵被误收 | 鼠标扫过小狗后，聊天气泡闪一下就没 |

## 3. 状态机与硬约束

```
enqueue ──► pending（按优先级排序）
              │ gate 允许
              ▼
           current（唯一展示） ── TTL 到期/显式关闭 ──► hide ── gap 60ms ──► 下一条
              ▲
              └── 面板打开/缩边：suspend（<60% TTL 回队，≥60% 消费）
```

硬约束：

- **严格串行**：`current` 最多 1 条；`pending` 里的气泡在 current 结束前绝不展示。
- **不覆盖、不丢弃**：所有普通气泡先入队；后到触发只能排队。唯一主动丢弃是 `bubbleOn=false` 的普通气泡（用户明确关闭，避免重开时积压倾泻）。
- **流式同一条**：`streamId` 相同的 delta 只更新对应气泡正文并重置 TTL；不存在「每个 delta 一条」。
- **高优不吞低优**：`high` 只改变排队位置；即使 `interrupt` 打断普通气泡，也会把普通气泡按剩余 TTL 放回队列。
- **原生握手不变**：队列展示仍走 `applyPetOverlay → show_pet_bubble`，T-25 的「先 emit 量高、120ms 内 `pet_bubble_ready`、只落位一次再 show」完全保留；原生 TTL 继续作为兜底，队列把 `maltese-bubble-closed` 当作「当前条已消费」并推进。

## 4. 门控与策略（排队延后 vs 强制出队）

| 场景 | 策略 | 判定与结果 |
| --- | --- | --- |
| 面板打开（`mode="expanded"`） | **排队延后** | 待播队列保留；正在展示的若已看满 60% TTL 视为消费，否则按剩余 TTL 回队（最少 400ms，最多回队 1 次），收起后继续。保证聊天回复不静默丢失 |
| 手动缩边（sleep） | **排队延后** | 普通气泡留在队列，等用户唤醒；`force` 提示（评论结果等）立即展示并先悄悄露出小狗 |
| 自动缩边（全屏 / 自动睡眠） | **强制出队 + 先 reveal** | 先 `revealIsland()` 再展示，展示完由队列 TTL 收起 |
| `bubbleOn=false` | **普通丢弃、force 展示** | 用户明确关闭气泡，普通气泡记 `dropped: bubble-on-off` 且不积压；`force` 提示不受限 |
| TTL 内二次触发 | **排队** | 当前条不受影响，新条等 TTL + 60ms 过渡后完整展示 |
| 连续 5 条 | **排队** | 按入队顺序逐条播满各自 TTL，一条不少 |
| 聊天流式 delta | **原地更新** | 同一 `streamId` 更新正文并重置 TTL；流结束 `streamEnd` 把最终文本落回同一条，再按完整 TTL 播完 |
| 高优先级（审批/系统） | **插到待播队头** | 同级 high 保持 FIFO；默认不打断当前条。需要立刻让位时传 `interrupt: true`，普通气泡按剩余 TTL 回队重播 |
| 悬停面板 | **让位** | 云朵气泡展示中不打开悬停面板；悬停的 420ms 收起计时在云朵展示前被清除 |
| 原生窗口自行关闭 | **消费当前并推进** | `notifyClosed("native-close")` → 清 TTL → 60ms gap → 下一条 |

## 5. 模块接口（`src/petBubbleQueue.ts`）

```ts
createPetBubbleQueue({
  show, hide, reveal?, wake?, log?,
  now?, setTimer?, clearTimer?,
  defaultTtlMs, gapMs?, minVisibleRatio?, maxRequeuePerItem?, renderIntervalMs?,
});

queue.setContext({ mode, tucked, manualTucked, bubbleOn, tauri });
queue.enqueue({ title, body, image?, bubbleKind?, priority?, source, trigger, ttlMs?, streamId?, force?, interrupt?, action? });
queue.streamDelta(streamId, body, { trigger, source });
queue.streamEnd(streamId, finalBody, { trigger, source });
queue.notifyClosed(trigger?);
queue.dismiss(trigger?);
queue.suspend(trigger?);
queue.dispose();
queue.snapshot(); // 诊断/单测
```

- 队列不依赖 React / Tauri；App 只注入 `show/hide/reveal/wake` 四个副作用。
- `dismiss` 是外部主动收起（最小化、点小狗）：先调用 `hide` 收起原生窗口，再把当前条视为已消费并推进；`notifyClosed` 只处理原生窗口已经自行关闭（`maltese-bubble-closed`），不会重复收起。
- `source` 是业务来源（`proactive-chat` / `qq-mail` / `clipboard` / `video-comment` / `pet-link` …），`trigger` 是触发点（`showCloudBubble` / `chat-stream-first` / `chat-stream-delta` / `chat-stream-final` / `ttl-expire` / `native-close` …）。
- 流式渲染默认 80ms 节流（`renderIntervalMs`），避免每个 token 都重新 `show_pet_bubble`；`streamEnd` 强制 flush，保证最终文本立刻落回。

## 6. 诊断日志字段

每条 `[cloud-bubble]` 日志固定包含：

| 字段 | 含义 |
| --- | --- |
| `trigger` | 触发点：enqueue、chat-stream-*、ttl-expire、native-close、page-open、high-interrupt… |
| `source` | 业务来源：proactive-chat、qq-mail、qq-notification、wechat-reminder、clipboard、video-comment、pet-link、update、cloud |
| `mode` | 当时的岛状态：collapsed / expanded |
| `tucked` | 是否缩边 |
| `bubbleOn` | 用户气泡开关 |

附加字段：`event`（enqueue / show / hide / dropped / deferred / suspend / preempt / stream-delta / stream-end / context）、`id`、`priority`、`streamId`、`queueLength`、`detail`、`at`。事件路径覆盖触发、拦截、入队、出队、隐藏、原生关闭。控制台用 `console.debug` 输出，最后一条落到 `localStorage["maltese-cloud-bubble-debug"]`，便于用户现场取证。

## 7. 与 T-15 / T-25 的兼容

- **T-15（Orca 审批气泡）**：队列项预留 `action?: { kind, payload?, onClick? }`，`show` 回调拿到完整 item，后续气泡窗口加按钮时直接读取；审批建议用 `priority:"high"` + `force:true`（面板打开/睡觉也要弹），并可选用 `interrupt:true` 立即让位。无需改队列协议。
- **T-25（原生气泡两段式落位）**：未改 `show_pet_bubble` 参数与 `pet_bubble_ready` 握手；队列只决定「何时展示哪条」，原生仍负责测量、落位、避让任务栏。原生 TTL 与队列 TTL 同时存在时，以先到者触发 `maltese-bubble-closed`，队列消费当前条并推进，不会出现「下一条卡住」。

## 8. 测试与验收

`tests/pet-bubble-queue.test.mjs`（12 条，全部通过）：

1. 连续 5 条严格串行、按序完整展示，不覆盖不丢失；
2. 聊天流式多次 delta 原地更新同一条，最终文本落回同一条并刷新 TTL；
3. 高优先级插队不吞普通气泡；`interrupt` 打断后普通气泡回队重播；
4. 面板打开延后与未看完回队、手动缩边延后、`bubbleOn=false` 丢弃普通但保留 force、TTL 内二次触发只排队；
5. 诊断日志每条都带 `trigger/source/mode/tucked/bubbleOn`；
6. 原生窗口自行关闭后队列推进到下一条；
7. 外部 `dismiss` 先收起原生窗口，再消费当前并推进下一条；
8. `bubbleOn` 在展示中途关闭时，当前普通气泡立即丢弃，重开也不补播。

实测命令（Node 26、`E:\node.js\node.exe`，缓存 `F:\temp\maltese-t34-cache`）：

```
E:\node.js\node.exe --test tests\pet-bubble-queue.test.mjs
E:\node.js\node.exe --test tests
npx tsc --noEmit
npm run build
```

## 9. 明确不做

- 不改版本号、不 push、不打 tag；不合并到 `release`/`main`。
- 不把队列做成全局单例跨窗口共享：气泡窗口属于主窗口，聊天固定窗口/设置窗口各自不弹云朵气泡。
- 不在本轮实现 T-15 的审批点击回调与 Orca 接口；本轮只保证 `action` 元数据能一路透传到气泡窗口。
