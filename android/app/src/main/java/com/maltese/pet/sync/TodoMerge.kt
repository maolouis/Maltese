package com.maltese.pet.sync

/**
 * 待办同步的纯 Kotlin 合并逻辑（不依赖 Android，可直接 JVM 单测）。
 *
 * 冲突模型：逐条 LWW —— updated_at_ms 大者胜；时间戳相同时比较 server_seq（服务端单调序号）；
 * 删除使用墓碑（deleted=true），不物理删除，也不在 UI 展示。
 */
object TodoMerge {

    /** 远端条目是否应覆盖本地条目。 */
    fun remoteWins(local: TodoItem?, remote: TodoItem): Boolean {
        if (local == null) return true
        if (remote.updatedAtMs != local.updatedAtMs) return remote.updatedAtMs > local.updatedAtMs
        return remote.serverSeq > local.serverSeq
    }

    /** 合并本地缓存与远端拉取结果（按 id upsert；含墓碑）。 */
    fun merge(local: Map<String, TodoItem>, remote: List<TodoItem>): Map<String, TodoItem> {
        val out = LinkedHashMap(local)
        for (item in remote) {
            if (remoteWins(out[item.id], item)) out[item.id] = item
        }
        return out
    }

    /**
     * 应用 push 响应：
     * - stale：服务端已有更新版本，用服务端规范项覆盖本地（LWW 收敛）；
     * - applied：保留本地条目，仅同步服务端分配的 server_seq / updated_by_device_id。
     */
    fun applyPushResults(local: Map<String, TodoItem>, results: List<PushResult>): Map<String, TodoItem> {
        val out = LinkedHashMap(local)
        for (result in results) {
            val canonical = result.item ?: continue
            if (result.status == PushResult.STATUS_STALE) {
                out[canonical.id] = canonical
            } else {
                val current = out[canonical.id]
                out[canonical.id] = if (current == null) {
                    canonical
                } else {
                    current.copy(
                        serverSeq = canonical.serverSeq,
                        updatedByDeviceId = canonical.updatedByDeviceId ?: current.updatedByDeviceId,
                    )
                }
            }
        }
        return out
    }

    /** 展示用列表：过滤墓碑；未完成在前，同组按创建时间倒序。 */
    fun visibleTodos(all: Collection<TodoItem>): List<TodoItem> =
        all.filter { !it.deleted }
            .sortedWith(compareBy<TodoItem> { it.completed }.thenByDescending { it.createdAt })

    /** 标题校验：去首尾空白后 1..500 字符，不允许控制字符；返回 null 表示合法。 */
    fun validateTitle(rawTitle: String): String? {
        val title = rawTitle.trim()
        if (title.isEmpty()) return "待办标题不能为空"
        if (title.length > SyncLimits.MAX_TITLE_LENGTH) return "待办标题不能超过 ${SyncLimits.MAX_TITLE_LENGTH} 个字符"
        if (title.any { it.isISOControl() }) return "待办标题不能包含控制字符"
        return null
    }

    fun newLocal(rawTitle: String, nowMs: Long, id: String): TodoItem? {
        if (validateTitle(rawTitle) != null) return null
        return TodoItem(
            id = id,
            title = rawTitle.trim(),
            completed = false,
            createdAt = nowMs,
            updatedAtMs = nowMs,
        )
    }

    fun toggleLocal(item: TodoItem, nowMs: Long): TodoItem {
        val next = !item.completed
        return item.copy(
            completed = next,
            completedAt = if (next) nowMs else null,
            updatedAtMs = nowMs,
        )
    }

    fun tombstoneLocal(item: TodoItem, nowMs: Long): TodoItem =
        item.copy(deleted = true, updatedAtMs = nowMs)
}

/** 同步流程用的小工具（纯函数，便于单测）。 */
object SyncPlanner {

    /** 按协议每批 ≤20 条切分 outbox。 */
    fun batches(ops: List<PushOp>, maxBatch: Int = SyncLimits.MAX_PUSH_OPS): List<List<PushOp>> {
        require(maxBatch > 0) { "maxBatch must be positive" }
        return ops.chunked(maxBatch)
    }

    /** 服务端时间与本机时间偏差 >5 分钟时提示用户校准系统时间。 */
    fun shouldWarnClockSkew(serverTimeMs: Long, localTimeMs: Long): Boolean =
        kotlin.math.abs(serverTimeMs - localTimeMs) > SyncLimits.CLOCK_SKEW_WARN_MS

    fun nextCursor(current: Long, candidate: Long): Long = maxOf(current, candidate)
}