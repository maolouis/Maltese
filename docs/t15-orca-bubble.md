# T-15 Orca 消息气泡提醒

桌宠气泡只负责「提醒」，不替代 Orca 自己的审批/会话界面。数据全部来自本机 `orca` CLI 的只读 JSON，按 T-34 的串行气泡队列展示。

## 触发什么

| 来源 | 条件 | 气泡类型 | 优先级 |
| --- | --- | --- | --- |
| `bot item list --status needs_you` | 条目带 `question` | 待回复提问 | normal |
| 同上 | 没有 `question`（含 `wait` 审批） | 待审批 | high |
| `agent list --json` | `state` 为 `done` | 任务完成 | normal |
| 同上 | `state` 为 `error` / `failed` | 任务失败 | normal |

普通心跳、`working` 等中间态、CLI 状态刷新、聊天流式增量都不弹。

## 稳定 id 与去重

不按文本 hash，全部来自 Orca 的稳定标识：

- 提问：`item:<uid>:q:<question.eventId>`；同一事项换了新问题事件才会再提醒。
- 审批（无 question）：`item:<uid>`。
- 任务：`agent:<orcaSessionId>:<state>`；同一 session 的 done/error 只提醒一次。

去重状态存在 `localStorage` 的 `maltese-orca-bubble-state-v1`：

- 第一次成功拿到完整 `agent list` 时，把历史 done/error 记为基线，避免启动补播旧任务。
- 待审批/待回复不设基线：它们本来就是当前需要主人处理的事项。
- 通知在入队时就写 `seen`；重连/刷新/重启不会重复。点气泡后写已读，效果相同。
- 只有主窗口（`getCurrentWindow().label === "main"`）轮询并写去重；设置窗、插件中心等子窗口也加载同一份 App，若一起轮询会先写共享 `localStorage` 的 `seen`，把本该由桌宠展示的消息吞掉。
- 最多保留 500 条 id，超出淘汰最旧记录；这是防止 localStorage 无界增长，不依赖文本内容。

## 串行与优先级

复用 `petBubbleQueue`：

- 连续多条严格排队，一条关闭后播下一条；单测覆盖连续 5 条。
- 审批用 `priority: "high"` 插到待播队头，但不设置 `interrupt`，所以不会吞掉正在展示或已排队的普通气泡。
- `bubbleOn=false` 仍由用户设置优先，普通提醒不强制弹；审批也不使用 `force`。

## 点击行为

气泡携带：

```
action.kind = "orca"
action.payload = { id, kind, chatId, botName, orcaSessionId }
```

点击后：

1. 气泡窗口直接执行打开动作：有 `chatId` + `botName` 时调用 `orca_open_chat`（`orca bot chats open <chat> --bot <bot> --focus --json`）；没有会话（任务完成/失败）或打开失败时调用 `orca_open` 唤起 Orca。
2. 同时发 `maltese-orca-bubble-click` 给主窗口，把该 id 记已读；主窗口不再重复执行打开，只在没有会话信息时兜底回监控页。
3. 气泡窗口自身 `focusable: false`，点击只发事件并隐藏气泡，不阻塞小狗拖动/点击。

## 降级

- `status` 不是 `ok`（Orca 未运行、runtime 不可达、CLI 缺失）：返回空通知，不弹错误。
- `bot list` / `agent list` 失败：该路通知为空；`agentLoaded=false` 时前端不会下任务基线，避免把缺数据误当历史为空。
- fetch 抛异常：watcher 静默跳过；30 秒轮询且同一时刻只有一个 fetch 在飞，不刷屏。
- `orca_open_chat` 失败：只回退到监控页，不弹错误对话框。

## 已知边界

- 只读 `needs_you` 条目与 agent 终态，不读聊天正文；没有落成 item 的普通聊天不会触发气泡。
- `question` 条目视为待回复提问；没有 `question` 的 needs_you 条目（包括 `wait`）按待审批处理。
- `agent list` 的终态目前观察到 `done`/`working`；失败态按 `error`/`failed` 处理。
- 点击已读是本地提醒去重，不会替主人在 Orca 里把 item 标 done；item 仍需在 Orca 中处理。

## 验证

- Node：`node --experimental-strip-types --test tests/orca-bubble-notifications.test.mjs tests/pet-bubble-queue.test.mjs`
- Rust：`cargo check --tests`；纯解析函数单测在 `src-tauri/src/orca_cli/tests.rs`。
- 真实客户端：本机 Orca 有 3 条 `needs_you` 提问（Maltese 研发总经理 / 研发总经理（Codex）/研发副总监），已在真实客户端按串行队列连续展示 3 条（每条 9 秒，`mode=collapsed`），并截取截图；重连去重由单测与二次启动验证覆盖。可点击气泡在真实客户端 UIA 中暴露为 `打开 Orca 消息` 按钮；实际点击跳转需 QA 用真实鼠标复验（自动化鼠标注入在该环境不可靠）。
