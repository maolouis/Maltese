# T-60 / T-59 切片 A 契约（状态与几何底座）

本文冻结切片 A 给 **切片 B（原生渲染与输入）** 与 **切片 C（T-59 面板与生命周期）** 使用的
全部 Rust / IPC / TypeScript 契约。B、C 只允许消费这里的接口，不得自己另起一份狗槽真值、
另写一份状态文件，也不得在前端根据 DOM 反推狗位置。

- 代码：`src-tauri/src/state_store.rs`、`src-tauri/src/geometry_authority.rs`、
  `src-tauri/src/panel_placement.rs`、`src-tauri/src/lib.rs`（几何权威块）、
  `src/nativeState.ts`、`src/nativeGeometry.ts`。
- 切片 A 自身的边界：**不移动任何窗口**，不接管渲染，不接管面板生命周期。窗口落位仍由
  既有 legacy 路径执行；`report_panel_metrics` 只做纯计算。
- 单位：Rust 的 `Rect` / `DogSlot` / `Placement` 一律是**屏幕物理像素**（可为负）；
  `ActionBox`、面板内容尺寸与 inset 的**入参**是 DIP（CSS px）。

## 1. 唯一狗槽 `DogSlot`

```rust
pub struct DogSlot {
    pub visual_rect: Rect,       // 狗可见内容包围盒，物理像素
    pub monitor_key: String,     // 显示器指纹 name|WxH@x,y
    pub dpi: u32,                // 96 = 100%
    pub epoch: u64,              // 单调递增代次
    pub action_box_key: String,  // idle / idle:blink / shared:carry …
}
```

`DogSlot::validate`（任何写入口都会调用）拒绝：

| 条件 | 错误 |
|---|---|
| `dpi` 不在 `48..=768` | `InvalidDpi` |
| 宽或高 `< 8` 或 `> 16384`，或 `|x|`/`|y| > 1e7` | `InvalidRect` |
| `monitor_key` 去空白后为空 | `EmptyMonitorKey` |
| `monitor_key > 256` 或 `action_box_key > 128` | `KeyTooLong` |
| 动作键含 `a-z 0-9 _ - :` 以外字符、以 `:` 开头/结尾、含 `::`、为空 | `EmptyActionKey` |

不变量（B、C 都必须维持）：

1. `visual_rect` 是**可见内容**的包围盒，不是窗口矩形、不是透明画布。原生化后由切片 B 用
   动作级包围盒（第 4 节）算出，绝不用逐帧 alpha 抖动值直接写。
2. `monitor_key` 必须指向 `visual_rect` 的中心所在显示器；跨屏拖动 = 换 `monitor_key` +
   `dpi` + `visual_rect` 一次提交，不允许分两次。
3. `epoch` 只增不减。旧 epoch 的写入、旧 epoch 的测量、旧版本的落盘都不能覆盖它。

## 2. epoch 协议（唯一写入口）

`Authority` 用**一个 mutex** 同时保护「挂起 epoch」与「已提交狗槽」，因此判定与提交之间
不存在窗口期。

| 方法 | 语义 |
|---|---|
| `begin(intent) -> Result<u64>` | 分配新 epoch（`issued = max(issued, slot.epoch) + 1`），此前所有在飞测量立即作废。`Intent` = `drag` / `tuck` / `wander` / `monitorOrDpiChange` / `panelChange`。 |
| `commit(epoch, next) -> Result<DogSlot>` | 只有最近一次 `begin` 的 epoch 能提交；`epoch` 必须 `>` 已提交 epoch；`next.epoch` 只允许 `0` 或等于 `epoch`；随后 `validate`。成功即覆盖槽、置脏、`commits += 1`。 |
| `observe(reported: Option<u64>) -> Observe` | `Accepted{epoch}` / `Unstamped{current}` / `Stale{reported,current}`。只有 `Stale` 必须丢弃调用方手里的样本。 |
| `mirror(rect, monitor_key, dpi) -> bool` | legacy 兼容镜像：把「实际观察到的矩形」写进权威槽。矩形、显示器、DPI 全都没变则返回 `false` 且不推进 epoch；非法矩形只打 `GEOM_MIRROR_REJECT` 并返回 `false`。**不移动任何窗口。** |
| `snapshot()` / `stats()` / `is_dirty()` / `mark_clean()` | 只读 / 落盘协作。 |

写入口只有两个：`commit`（切片 B 的拖动、缩边、闲逛、换屏）与 `mirror`（legacy 窗口路径）。
任何其它代码都不允许直接构造并落盘 `DogSlot`。

**过期 epoch 一律拒绝**：慢测量、重放写入、旧窗口的迟到消息都过不了 `commit`/`observe`。
拒绝计数在 `AuthorityStats.rejected`，可通过 `get_geometry_status` 观察。

## 3. DIP ↔ 物理像素

全库唯一换算点：`geometry_authority::dip_to_px(value: f64, dpi: u32) -> Option<i32>`。

- 公式 `round(value * dpi / 96)`，半点远离零（负坐标同规则）；`dpi == 0`、非有限值、
  `|value| > 1e6` 返回 `None`（调用方必须当作非法输入，不得回退成 0）。
- 反向 `px_to_dip(i32, dpi) -> f64`，`dpi == 0` 时返回 `value` 本身。
- 禁止在 `lib.rs`、切片 B、切片 C 里再写一遍 `* scale` 换算；所有 `scale_factor` 都已由
  `lib.rs::dpi_from_scale` 收敛成 `u32` DPI（夹在 `48..=768`）。

## 4. 动作级稳定包围盒

```rust
pub struct ActionBox { pub left: f64, pub top: f64, pub width: f64, pub height: f64 } // DIP，可负
```

- 含义：某个动作相对**宠物画布锚点**的稳定包围盒。`ActionBox::to_rect(canvas_origin, dpi)`
  用 `dip_to_px` 换算成屏幕物理像素矩形；`canvas_origin` 是画布左上角（物理像素）。
- `ActionBoxTable::new(default)` + `insert(key, box)`；`resolve(key)` 的回退链固定为
  **精确键 → `:` 前的基础动作 → `idle` → default**，`ResolvedAction { key, action,
  fallback }` 里的 `key` 标明命中的是哪一级（`exact` / `base` / `idle` / `default`）。
- `visual_rect(canvas, dpi, key)` 是切片 B 计算 `DogSlot.visual_rect` 的唯一函数入口。
- 切片 B 责任：为每个动作提供审核过的 `ActionBox`，让一个动作在整段动画里**不因为透明边
  抖动而改锚点**；动作切换只改 `action_box_key`，锚点变化只由真实视觉边或用户意图驱动。

## 5. 面板四向紧贴（纯计算）

```rust
pub enum Side { Left, Right, Above, Below }          // 别名 top/bottom 可解析
pub struct GapPolicy { target_dip: 6.0, min_dip: 4.0, max_dip: 8.0 }
pub struct PanelMetrics { content_width, content_height, inset_left, inset_top, inset_right, inset_bottom } // 物理像素
pub struct MonitorArea { key: String, work: Rect, dpi: u32 }
```

`place(dog, monitor, metrics, preferred, policy) -> Option<PlacementPlan>`：

- `gap_px = GapPolicy::gap_px(dpi)` = `dip_to_px(6.0)` 再夹进
  `[dip_to_px(4.0), dip_to_px(8.0 - 0.001)]`；`gap_dip` 用 `px_to_dip` 回算，供日志核对。
- 主轴**绝不夹取**（这是「间距就是间距」的唯一保证）：

  | 方向 | 窗口原点 | 内容原点 |
  |---|---|---|
  | 右 | `x = dog.right + g - inset_left` | `content.x = dog.right + g` |
  | 左 | `x = dog.left - g - content.width - inset_left` | `content.x = dog.left - g - content.width` |
  | 下 | `y = dog.bottom + g - inset_top` | `content.y = dog.bottom + g` |
  | 上 | `y = dog.top - g - content.height - inset_top` | `content.y = dog.top - g - content.height` |

- 副轴先以狗中心对齐（`start + (length - panel)/2`），再夹进 `work`；面板比工作区还大时
  贴 `work` 起点（这样不会产生负向溢出）。
- 每个候选都算 `fits = work.contains(&rect)`、`overflow_px = rect.overflow_beyond(&work)`、
  `overlap_px = rect.intersection_area(&dog)`（正常路径恒为 0）、`main_clamped`（当前恒 false）。
- 排序键 `(!fits, overflow_px, overlap_px, side.rank(preferred))`，`rank` 以首选方向为 0，
  其次按 `Right → Left → Below → Above`。`chosen == candidates[0]`。
- 四向都不合适时 `degraded = true` 并打 `PANEL_PLACE_DEGRADED`，**仍然保持精确间距、
  不压狗**；由切片 C 决定滚动、缩小内容还是让用户换方向。
- 非法输入（DPI 0、工作区零尺寸、内容零尺寸）返回 `None`，调用方不得当成「放在 (0,0)」。

辅助：

- `max_content_size(dog, monitor, gap_px, side) -> (u32, u32)`：该方向能容纳的最大可见内容
  尺寸（物理像素），给切片 C 做滚动/缩小决策。贴边时为 0。
- `auto_side(dog, work) -> Side`：没有偏好时按空地最大者选方向，平手按
  `Right → Left → Below → Above`。

## 6. 几何持久化 `geometry.json`

路径：`<data_root>/state/geometry.json`（`lib.rs::geometry_store()`）。结构：

```json
{ "schemaVersion": 1, "slot": { "visualRect": {...}, "monitorKey": "...", "dpi": 144,
  "epoch": 42, "actionBoxKey": "idle" }, "savedAt": 1765900000000 }
```

- 落盘走 `state_store::write_atomic`（临时文件 + `create_new` + `fsync` + `rename`）。
- **epoch 只许前进**：`GeometryStore::save` 遇到比文件里更旧的 epoch 返回
  `stale geometry epoch X < Y`，不写盘。
- 读：JSON 损坏或缺 `schemaVersion` → 改名隔离成 `geometry.json.corrupt-<ts>`，打
  `GEOMETRY_CORRUPT`，按「没有几何状态」处理；`slot` 非法 → `geometry.json.invalid-<ts>`
  + `GEOMETRY_INVALID`；`schemaVersion` 比当前高 → `Err("unsupported geometry schema N")`，
  **失败关闭且不碰文件**。
- 节流：`lib.rs::persist_geometry_slot_if_due` 只写脏状态，最大 1 秒一次；退出时
  `flush_geometry_slot()` 强制落盘。

## 7. 版本化状态 `app-state.json` + journal

路径：`<data_root>/state/app-state.json`（可读镜像）与
`<data_root>/state/app-state.json.journal`（**高水位真值**）。

```rust
pub struct AppState {
    pub schema_version: u32,        // 1
    pub revision: u64,              // 单调递增写入序号
    pub native_pet_renderer: bool,  // 持久化开关，默认 false
    pub legacy_migrated: bool,
    pub legacy_rect: Option<Value>, // 旧 island-rect.json 快照原文
    pub legacy_rect_source: Option<String>,
    pub legacy_files: BTreeMap<String, String>,          // island-rect.json / island-size.json 原文
    pub legacy_local_storage: BTreeMap<String, String>,  // 首跑 localStorage 快照
    pub legacy_captured_at: u64,
    #[serde(flatten)] pub extra: BTreeMap<String, Value>, // 同 schema 未知字段，原样保留
}
```

写入顺序固定 **journal → primary**，因此「合法写入」恒有
`journal.revision >= primary.revision`；一旦发现 `primary.revision > journal.revision`，说明
有旧版本绕过 journal 直接写了 primary → 打 `STATE_ROLLBACK_BLOCKED` 并用 journal 回写 primary
（这就是防旧版回滚覆盖新 revision）。读取时的两种自愈：

| 现场 | 行为 | `StateSource` |
|---|---|---|
| journal 存在且不比 primary 旧 | 用 journal；primary 不一致则重写 | `Journal` |
| journal 缺失、primary 存在 | 用 primary，并补建 journal（`STATE_JOURNAL_BOOTSTRAP`） | `PrimaryBootstrapped` |
| 两个都缺失 | 返回 default，**只读不写**（首跑不得凭空造文件） | `Default` |
| 任意一个损坏 | 改名隔离 `<file>.corrupt-<ts>` + `STATE_CORRUPT`，按缺失继续 | 同上 |
| 任一 `schemaVersion` 高于 1 | `Err("unsupported state schema N")`，失败关闭 | — |

`StateStore::save(expected_revision, next)` 是唯一写入口：

- 乐观并发：`current.revision != expected_revision` → `stale revision X (current Y)`。
- `next.schema_version` 必须等于 `SCHEMA_VERSION`。
- **迁移快照只读**：`legacy_migrated` / `legacy_*` 一律以落盘值为准，客户端改不动也清不掉。
- 未知字段：`current.extra` 里客户端没带回来的键继续保留。
- 成功后 `revision += 1`，`revision` 溢出即报错。

`capture_legacy(LegacyCapture)` 幂等：`legacy_migrated == true` 之后再调，返回同一状态、
`migrated = false`、`revision` 不变。

## 8. 开关与回滚

| 项 | 规则 |
|---|---|
| `MALTESE_NATIVE_PET` | 只认 `"0"` / `"1"`（容忍首尾空白），其它值忽略。**优先级高于持久化**，进程启动时读取，改它要重启。 |
| `nativePetRenderer`（持久化） | 默认 **false**。切片 A 不改变现有旧渲染路径的行为。 |
| 生效值 | `env` 覆盖持久化；进程内缓存在首次读盘后固定（`current_native_renderer()`），`set_native_pet_renderer` 成功后刷新缓存。 |
| `MALTESE_GEOM_AUTHORITY=0` | 只关闭旧诊断日志（`GEOM_BEGIN`/`GEOM_WRITE`），**不是**新旧几何的回滚开关。 |
| 回滚 | 关掉 `MALTESE_NATIVE_PET`（或持久化开关）即回旧路径；旧、新共用同一份版本化数据，回滚不会丢迁移快照，也不会被旧版覆盖 revision。 |

`native_pet_renderer = true` 时的硬约束：`report_pet_slot_offset`（前端 DOM 框）完全不再
改写狗槽，只打一行 `GEOM_MEASURE_IGNORED reason=native-pet-renderer` 然后返回。这就是
「拆除前端 DOM 框反写覆写权威狗槽的竞态」。

## 9. IPC 清单

参数名按 Tauri 的 camelCase 约定；`Option` 字段前端传 `null`/`undefined` 均等价于「没带」。

### 9.1 状态

| 命令 | 入参 | 出参 | 备注 |
|---|---|---|---|
| `get_native_state` | — | `NativeStateStatus` | 只读；会顺手完成 journal/primary 自愈。 |
| `set_native_pet_renderer` | `expectedRevision: u64`, `enabled: bool` | `NativeStateStatus` | revision 不匹配即 `stale revision` 拒绝。 |
| `migrate_native_state` | `localStorage: Record<string,string> \| null` | `NativeStateStatus` | 幂等；第二次返回 `migrated=false`。 |

`NativeStateStatus`：

```ts
{
  state: AppStateSnapshot,          // camelCase；含 revision / nativePetRenderer / legacy*
  effectiveNativePetRenderer: boolean, // 已算上环境变量
  migrated: boolean,
  source: "journal" | "primaryBootstrapped" | "default",
  journalRevision: number,
}
```

### 9.2 几何

| 命令 | 入参 | 出参 | 备注 |
|---|---|---|---|
| `get_geometry_status` | — | `GeometryStatusView` | 读权威槽，并把主窗当前实际位置 `mirror` 进权威（不移动窗口），随后按 1 秒节流落盘。 |
| `report_panel_metrics` | `epoch: Option<u64>`, `contentWidth: f64`, `contentHeight: f64`, `insetLeft/Top/Right/Bottom: Option<f64>`, `preferred: Option<string>`, `dpi: Option<u32>` | `PanelPlanView` | **纯计算**，绝不移动窗口；`epoch` 过期返回 `stale: true` + `plan: null`。 |
| `report_pet_slot_offset` | 原 8 参数 + `epoch: Option<u64>` | `()` | legacy 专用。`native_pet_renderer=true` 或 `epoch` 过期时直接返回，不纠偏。 |

`GeometryStatusView`：

```ts
{ slot: DogSlot, epoch, issuedEpoch, commits, rejected, nativePetRenderer,
  authorityLogging: boolean, gapDip: number, monitor: GeometryMonitorView | null }
```

`PanelPlanView`：

```ts
{ stale: boolean, epoch: number, slot: DogSlot,
  monitor: GeometryMonitorView | null, plan: PanelPlan | null }
```

`PanelPlan` = `{ preferred, gapPx, gapDip, degraded, candidates: PanelPlacement[] (恒 4 个),
chosen }`；`PanelPlacement` = `{ side, rect, content, gapPx, fits, overflowPx, overlapPx,
mainClamped }`。`stale: true` 时 `plan` 必为 `null`、`epoch` 是**当前**权威代次，调用方应
拿新 epoch 重新上报。

## 10. TypeScript 契约

`src/nativeState.ts`：`NativeStateSource`、`AppStateSnapshot`、`NativeStateStatus`、
`migrateNativeState()`（首跑同步抓 localStorage 快照后异步提交，本地去重）、
`getNativeState()`、`setNativePetRenderer(expectedRevision, enabled)`。

`src/nativeGeometry.ts`：`PlacementSide`、`PhysicalRect`、`DogSlot`、`GeometryMonitorView`、
`GeometryStatus`、`PanelPlacement`、`PanelPlan`、`PanelPlanResponse`、`PanelMetricsRequest`、
`getGeometryStatus()`、`reportPanelMetrics(request)`。

两个模块在非 Tauri 环境都返回 `null`（调用方按「legacy 默认」处理），失败只 `console.error`，
不抛给渲染路径。

## 11. 前端职责边界

1. 前端**只**上报可见内容尺寸与 inset（DIP），永远不上报、也不写狗位置。
2. 上报顺序必须是「先 `getGeometryStatus()` 取 epoch → 再量 DOM → 带 epoch 上报」；
   窗口在这两步之间动过，Rust 就以过期 epoch 丢弃这次样本。
3. `nativePetRenderer === true` 时前端连 DOM 测量都不做（直接 return），狗槽只由 Rust 写。
4. `localStorage` 仍是旧路径的设置真源（`focusd-island-settings`、`focusd-island-todos` 等）；
   切片 A 只把它们**一次性快照**进 `app-state.json` 留档，不做双写，也不删除任何旧键。

## 12. 切片 B（原生渲染与输入）使用约束

- 测试阶段用 `Authority::new(slot)` 直接构造 fake authority，不需要 Tauri 运行时。
- 每一帧或每一动作：`ActionBoxTable::visual_rect(canvas, dpi, action_key)` 算
  `visual_rect` → `begin(Intent::Drag/Tuck/Wander)` → `commit(epoch, slot)`。
- 鼠标命中、拖动阈值、双击判定都在**同一代**的位图与 `visual_rect` 上做；提交时只提交一次
  最终位置。
- 跨屏 / DPI 变化用 `Intent::MonitorOrDpiChange`，一次提交里同时换 `monitor_key`、`dpi`、
  `visual_rect`。
- 不允许自己写 `geometry.json`，也不允许在 `native_pet_renderer=true` 时调用
  `report_pet_slot_offset`。

## 13. 切片 C（T-59 面板与生命周期）使用约束

- 打开面板：量可见内容尺寸与 inset（DIP）→ `reportPanelMetrics({ epoch, contentWidth,
  contentHeight, insets, preferred })` → 用返回的 `plan.chosen.rect`（物理像素）落位。
- `plan.degraded === true`：按 `max_content_size` 决策滚动/缩小，或提示用户换方向；
  **不允许**为了塞下面板去挪狗、也不允许压缩 gap。
- 面板每次开合、狗被拖动、显示器/DPI 变化后都要重新上报；旧 `plan` 见到 `stale` 立刻丢弃。
- 面板窗口自己不得反推狗槽；关掉面板不得移动主宠。
- 生命周期（`Closed → Creating → Visible → HiddenWarm → Destroying → Closed`）、TTL、
  草稿恢复属于切片 C，本切片不涉及。

## 14. 诊断日志（验收可 grep）

| 日志 | 含义 |
|---|---|
| `GEOM_INTENT_BEGIN` / `GEOM_SLOT_COMMIT` / `GEOM_INTENT_REJECTED` | 意图分配 / 提交成功 / 提交被拒 |
| `GEOM_MEASURE_STALE` / `GEOM_MEASURE_DROPPED` / `GEOM_MEASURE_UNSTAMPED` | 测量代次过期 / 被丢弃 / 没带 epoch |
| `GEOM_MEASURE_IGNORED reason=native-pet-renderer` | 原生模式下前端测量被忽略 |
| `GEOM_MIRROR` / `GEOM_MIRROR_REJECT` | legacy 窗口位置镜像推进 / 非法矩形被拒 |
| `GEOMETRY_BOOTSTRAP source=persisted\|legacy-snapshot\|default\|fallback` | 权威槽初始来源 |
| `GEOMETRY_CORRUPT` / `GEOMETRY_INVALID` / `GEOMETRY_SAVE failed` | 几何文件隔离 / 非法 / 落盘失败 |
| `GEOMETRY_AUTHORITY_READY` | 权威初始化完成（含 epoch / monitor / dpi / rect） |
| `PANEL_PLAN` / `PANEL_PLACE_DEGRADED` / `PANEL_METRICS_STALE` | 面板方案 / 降级 / 上报过期 |
| `NATIVE_PET_SWITCH effective=… source=env\|persisted` | 生效开关与来源 |
| `STATE_ROLLBACK_BLOCKED` / `STATE_JOURNAL_BOOTSTRAP` / `STATE_CORRUPT` | 回滚拦截 / journal 补建 / 状态隔离 |

## 15. 留给后续切片/老板的决策

1. `native_pet_renderer` 何时从默认 false 转默认 true（预研建议先灰度，达门禁再开）。
2. 4–8 的验收口径是 DIP 还是物理像素（当前实现按 DIP，6 DIP 在 150% 下是 9 物理像素）。
3. 面板四向都不行时的优先级：滚动 / 缩小 / 遮挡 / 拒绝展开。
4. 动作级包围盒的素材校准规则（哪些动作允许超过 2 物理像素的透明边）。
5. 多狗 / 陪伴狗 / 跟随宠是否纳入 Phase 2 的原生口径。
