# T-31 M3：Reminders 配置同步 + 应用内提醒

分支 `maolouis/t31-m3-reminders`，基线 `7f31b20`（M1 HEAD）。服务端只存配置，不调度、不推送；执行端是桌面应用。

## 服务端（relation-worker）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/reminders` | Bearer；返回本人配置数组，无则 `[]` |
| PUT | `/v1/reminders` | Bearer；按 `reminder_id` upsert |
| DELETE | `/v1/reminders/:id` | Bearer；只删本人配置 |

`ReminderConfig` 字段：

- `reminder_id`：UUID
- `kind`：`water | off_work | stand_up`
- `local_time`：`"HH:MM"`（24 小时制）
- `repeat_rule`：`daily | weekdays`
- `enabled`：布尔
- `quiet_hours_start` / `quiet_hours_end`：可选，必须成对，支持跨天
- `timezone`：可选 IANA 时区名（≤64 字符）
- `snooze_minutes`：`5 | 10 | 15`，缺省 10
- `snooze_max`：`0–3`，缺省 3
- `updated_at`：服务端写入秒级时间戳，客户端值会被覆盖

`PUT` 严格白名单：出现 `cron`、`cron_expression`、`schedule`、`scheduled`、`queue`、`webhook`、`push`、`next_run_at` 等调度字段返回 `400 server_scheduling_field`；聊天正文、待办标题、路径、通知正文等敏感名返回 `400 sensitive_field`；其余未知字段 `400 unknown_field`。跨账号读写分别 `403 reminder_forbidden`，不存在删除 `404 reminder_not_found`。

健康检查 `stage` 升为 `M3`，`features.server_side_reminders` 仍为 `false`，`implemented` 增加三条提醒端点。无新增迁移，沿用 `0001_init.sql` 里的 `reminder_configs`。

## 客户端

- `src/plugins/relation/reminders.ts`：纯函数（时区本地钟面、DND 跨天、weekdays、去重 key、贪睡上限）。
- `src/plugins/relation/reminderRuntime.ts`：应用启动时由 `main.tsx` 拉起一份（只在主窗口），每 30 秒检查；启动先从 `/v1/reminders` 恢复并缓存到 `localStorage`，断网时用缓存继续调度。
- `src/plugins/relation/RemindersPanel.tsx`：关系面板里的提醒设置卡片；每条可设时间、每天/工作日、DND、时区、贪睡 5/10/15 与最多 0–3 次；正在响时显示 5/10/15 贪睡按钮。
- 到点复用 `invoke("show_pet_bubble")` 弹小狗气泡，不新增托盘菜单，也不改 `App.tsx`。
- 贪睡队列持久化；同一条每天同一分钟只响一次，最多按 `snooze_max` 贪睡。
- 登出清除提醒缓存并停止调度；解绑最后一条关系时暂停本账号调度，保存任意提醒即恢复。

## 验证

- `relation-worker`：`npm run typecheck` 0；`npm test` 128/128（原 107 + M3 21）。
- 前端：`tsc --noEmit` 0；`npm run build` 成功。
- Node 纯函数测试：`tests/reminders.test.mjs` 9/9。

## 截图

前 3 张是 Vite + mock API 的 UI 预览（仅用于展示组件和状态）；第 4 张是 release（external-web overlay）实机窗口截图，通过临时注入 `show_pet_bubble` 验证到点链路，注入脚本未入库。

- 设置页：`assets/t31-m3/settings.png`
- 正在提醒 + 5/10/15 贪睡：`assets/t31-m3/active.png`
- 免打扰状态：`assets/t31-m3/dnd.png`
- 实机应用内气泡：`assets/t31-m3/bubble.png`

![提醒设置](assets/t31-m3/settings.png)

![正在提醒](assets/t31-m3/active.png)

![免打扰](assets/t31-m3/dnd.png)

![实机气泡](assets/t31-m3/bubble.png)

## 与 M2 的预计冲突点

- `relation-worker/src/index.ts`：M2 会加 presence / RTC 路由与本文件的提醒 dispatch、路由修复相邻。
- `src/plugins/relation/RelationPlugin.tsx`：M2 改状态展示，本分支只加一行 `RemindersPanel` 与解绑/登出两处调度停止。
- `src/plugins/relation/api.ts`：M2 可能加 presence 方法，本分支在末尾加三条 reminders 方法。
- `src/main.tsx`：本分支只加 `startReminderRuntime()` 两行。

## 已知 P2

- 应用关闭时不会补发错过的提醒；重新打开后只从当前分钟继续。
- 未做 Windows `ScheduledToastNotification`/系统通知中心；到点提醒是应用内气泡，Maltese 未运行时不会响。
- 服务端支持同一 kind 多条配置，当前 UI 每种只展示一条。
- 时区只校验 IANA 名，不校验系统时区数据版本。
