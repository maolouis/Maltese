package com.maltese.pet.widget

import com.maltese.pet.sync.SyncStatus
import com.maltese.pet.sync.TodoItem
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlinx.serialization.Serializable

/** 小组件展示缓存（只存展示字段：绝不写 token、endpoint IP、堆栈信息）。 */
@Serializable
data class WidgetItemSnapshot(
    val id: String,
    val title: String,
    val completed: Boolean,
)

@Serializable
data class WidgetCache(
    val items: List<WidgetItemSnapshot> = emptyList(),
    val activeCount: Int = 0,
    val statusText: String = "",
    val lastSuccessAtMs: Long? = null,
    val needsLogin: Boolean = false,
)

/** 5 个静态插槽的渲染计划（纯 Kotlin 计算，与 RemoteViews 渲染分离，便于 JVM 单测）。 */
data class WidgetRenderPlan(
    val countTextFormatArg: Int,
    val allDone: Boolean,
    val showEmpty: Boolean,
    val rowVisible: List<Boolean>,
    val rows: List<WidgetSlot>,
    val moreText: String?,
    val statusText: String,
)

data class WidgetSlot(
    val itemId: String?,
    val title: String,
    val completed: Boolean,
    val isEmpty: Boolean,
)

/**
 * 纯 Kotlin 小组件槽位/计数胶囊/空态/更多文案映射与 PendingIntent requestCode 规则。
 * 无 Android 框架依赖，可直接 JVM 单测。
 */
object WidgetSlotModel {
    const val MAX_SLOTS = 5
    /** 缓存中最多保存的未完成待办条数（超出的通过「还有 N 条」计数展示）。 */
    const val MAX_CACHED_ITEMS = 20

    const val EXTRA_OPEN_TAB = "com.maltese.pet.extra.OPEN_TAB"
    const val EXTRA_TODO_ID = "com.maltese.pet.extra.TODO_ID"
    const val EXTRA_FOCUS_ADD = "com.maltese.pet.extra.FOCUS_ADD"
    const val EXTRA_WIDGET_ID = "com.maltese.pet.extra.WIDGET_ID"

    const val TAB_TODO = "todo"
    const val TAB_CHAT = "chat"
    const val TAB_PLUGINS = "plugins"
    const val TAB_SETTINGS = "settings"

    const val PURPOSE_ROOT = 0
    const val PURPOSE_ADD = 1
    const val PURPOSE_MORE = 7
    const val PURPOSE_REFRESH = 8
    const val PURPOSE_ROW_BASE = 2

    /**
     * 多实例 × 多按钮/行绝对不冲突的 requestCode：
     * `appWidgetId * 16 + purpose`（purpose: 0=根/头部, 1=＋新增, 2..6=第0..4行, 7=更多）。
     * FLAG_UPDATE_CURRENT 下也不会把第 i 行的 todoId extra 覆盖到其它行或另一个小组件实例。
     */
    fun requestCodeFor(appWidgetId: Int, purpose: Int): Int = appWidgetId * 16 + purpose

    fun rowRequestCode(appWidgetId: Int, slotIndex: Int): Int {
        require(slotIndex in 0 until MAX_SLOTS) { "invalid slot index: $slotIndex" }
        return requestCodeFor(appWidgetId, PURPOSE_ROW_BASE + slotIndex)
    }

    /** 固定 5 个插槽槽位：不足用 isEmpty=true 补齐（保证尺寸不塌缩），超出截断。 */
    fun buildSlots(items: List<WidgetItemSnapshot>, maxSlots: Int = MAX_SLOTS): List<WidgetSlot> {
        require(maxSlots > 0) { "maxSlots must be positive" }
        val capped = items.take(maxSlots)
        val filled = capped.map { WidgetSlot(it.id, it.title, it.completed, isEmpty = false) }
        if (filled.size >= maxSlots) return filled
        return filled + (filled.size until maxSlots).map { WidgetSlot(null, "", false, true) }
    }

    /** 兼容旧调用：从 TodoItem 列表构造槽位。 */
    fun buildSlotsFromTodos(visibleTodos: List<TodoItem>, maxSlots: Int = MAX_SLOTS): List<WidgetSlot> =
        buildSlots(
            visibleTodos.filter { !it.deleted && !it.completed }.take(maxSlots)
                .map { WidgetItemSnapshot(it.id, it.title, it.completed) },
            maxSlots,
        )

    /** 根据小组件当前高度（dp）计算可安全展示的插槽行数（1..5），固定最小高度下也能完整放下。 */
    fun visibleRowCountForHeightDp(heightDp: Int): Int {
        if (heightDp <= 0) return MAX_SLOTS
        return ((heightDp - 64) / 24).coerceIn(1, MAX_SLOTS)
    }

    /**
     * 计算完整渲染计划：
     * - activeCount == 0：显示空态 `widget_empty`、5 行全 GONE、count 文案为「全部完成」、无「还有 N 条」；
     * - activeCount > 0：隐藏空态，前 `min(visibleRowCount, cache.items.size)` 行 VISIBLE、其余 GONE，
     *   `moreText = "还有 ${activeCount - shown} 条"`（仅在 activeCount > shown 时非空）。
     * 所有 5 行每轮显式给可见性与文本，杜绝缓存复用串数据或重叠。
     */
    fun planFor(cache: WidgetCache, visibleRowCount: Int = MAX_SLOTS): WidgetRenderPlan {
        val rowsToShowCap = visibleRowCount.coerceIn(1, MAX_SLOTS)
        val allDone = cache.activeCount <= 0
        val showEmpty = allDone
        val sourceRows = buildSlots(cache.items, MAX_SLOTS)
        val rowsShown = if (allDone) 0 else minOf(rowsToShowCap, cache.items.size)
        val rowVisible = (0 until MAX_SLOTS).map { !allDone && it < rowsShown }
        val moreCount = if (allDone) 0 else (cache.activeCount - rowsShown).coerceAtLeast(0)
        return WidgetRenderPlan(
            countTextFormatArg = cache.activeCount.coerceAtLeast(0),
            allDone = allDone,
            showEmpty = showEmpty,
            rowVisible = rowVisible,
            rows = sourceRows.mapIndexed { i, slot ->
                if (rowVisible[i]) slot else WidgetSlot(null, "", false, true)
            },
            moreText = if (moreCount > 0) "还有 $moreCount 条" else null,
            statusText = cache.statusText,
        )
    }

    fun statusText(status: SyncStatus, lastSyncAtMs: Long?, nowMs: Long = System.currentTimeMillis()): String = when (status) {
        is SyncStatus.NotConfigured -> "仅保存在本机"
        is SyncStatus.NeedsLogin -> "请登录后同步 · 点我打开"
        is SyncStatus.Idle -> if (lastSyncAtMs != null) formatSynced(lastSyncAtMs) else "待首次同步"
        is SyncStatus.Syncing -> "同步中…"
        is SyncStatus.Synced -> formatSynced(status.syncedAtMs)
        is SyncStatus.Error -> when {
            status.retryAfterSeconds != null || status.code in setOf("rate_limited", "ip_rate_limited", "ip_auth_failed") -> {
                val secs = status.retryAfterSeconds
                if (secs != null && secs > 0) "同步繁忙 · ${maxOf(1, (secs + 59) / 60)} 分钟后重试" else "同步繁忙 · 稍后重试"
            }
            status.code == "sync_disabled" || status.code == "accounts_disabled" || status.httpLikeForbidden() ->
                "同步服务未开放 · 仅本机"
            else -> "离线缓存 · 恢复后自动同步"
        }
    }

    private fun SyncStatus.Error.httpLikeForbidden(): Boolean =
        code == "forbidden" || code == "not_found"

    private fun formatSynced(atMs: Long): String =
        "已同步 " + SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date(atMs))

    fun activeCountOf(visibleTodos: List<TodoItem>): Int = visibleTodos.count { !it.deleted && !it.completed }

    /**
     * PinRequestStore 前后差集纯函数判定（S8）：
     * 只有 after 中出现 before 之外的新实例 ID 才算 Added（绝不谎报成功）；
     * 用户确认前 requestPinAppWidget 返回 true 但 after == before 返回 PendingUserConfirmation；
     * 复检窗口结束后仍无新增返回 NotAdded（诚实提示手动添加）。
     */
    fun evaluatePinOutcome(
        beforeIds: Collection<Int>,
        afterIds: Collection<Int>,
        requestAccepted: Boolean?,
        finalCheck: Boolean = false,
    ): PinEvaluation {
        val before = beforeIds.toSet()
        val added = afterIds.filter { it !in before }.distinct()
        return when {
            added.isNotEmpty() -> PinEvaluation.Added(added)
            requestAccepted != true -> PinEvaluation.RequestNotAccepted
            finalCheck -> PinEvaluation.NotAddedAfterCheck
            else -> PinEvaluation.PendingUserConfirmation
        }
    }
}

sealed interface PinEvaluation {
    data class Added(val newIds: List<Int>) : PinEvaluation
    data object RequestNotAccepted : PinEvaluation
    data object PendingUserConfirmation : PinEvaluation
    data object NotAddedAfterCheck : PinEvaluation
}
