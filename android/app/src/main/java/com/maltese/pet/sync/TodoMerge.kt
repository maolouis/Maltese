package com.maltese.pet.sync

import kotlinx.serialization.encodeToString

/** 纯 Kotlin 合并/校验/分包/游标逻辑（无 Android 依赖，可在 JVM 单元测试中直接验证）。 */
object TodoMerge {

    /** 标题校验：trim 后 1..500 字、不含换行/控制字符；返回 null 表示合法，否则返回原因。 */
    fun validateTitle(raw: String): String? {
        if (raw.isEmpty()) return "待办内容不能为空"
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return "待办内容不能只包含空白"
        if (trimmed.length > SyncLimits.MAX_TITLE_LENGTH) return "待办内容不能超过 ${SyncLimits.MAX_TITLE_LENGTH} 字"
        if (trimmed.any { it.isISOControl() }) return "待办内容不能包含换行或控制字符"
        return null
    }

    fun newLocal(rawTitle: String, nowMs: Long, id: String): TodoItem? {
        val clean = rawTitle.trim()
        if (validateTitle(clean) != null) return null
        if (id.isBlank() || id.length > SyncLimits.MAX_ID_LENGTH) return null
        return TodoItem(
            id = id,
            title = clean,
            completed = false,
            createdAt = nowMs,
            updatedAtMs = nowMs,
        )
    }

    fun toggleLocal(current: TodoItem, nowMs: Long): TodoItem = current.copy(
        completed = !current.completed,
        completedAt = if (!current.completed) nowMs else null,
        updatedAtMs = nowMs,
    )

    fun tombstoneLocal(current: TodoItem, nowMs: Long): TodoItem = current.copy(
        deleted = true,
        updatedAtMs = nowMs,
    )

    /** LWW 比较：远端是否应覆盖本地（updated_at_ms 大者胜；同毫秒 server_seq 大者胜；再按设备 ID 确定性裁决，完全相等不覆盖）。 */
    fun remoteWins(local: TodoItem?, remote: TodoItem): Boolean {
        if (local == null) return true
        if (remote.updatedAtMs != local.updatedAtMs) return remote.updatedAtMs > local.updatedAtMs
        if (remote.serverSeq != local.serverSeq) return remote.serverSeq > local.serverSeq
        return (remote.updatedByDeviceId ?: "") > (local.updatedByDeviceId ?: "")
    }

    /** 把远端条目并入本地（按 id upsert，墓碑按 LWW 传播，远端更旧不覆盖本地）。 */
    fun merge(all: Map<String, TodoItem>, remote: Iterable<TodoItem>): MutableMap<String, TodoItem> {
        val out = all.toMutableMap()
        for (item in remote) {
            if (remoteWins(out[item.id], item)) out[item.id] = item
        }
        return out
    }

    /**
     * 本地未确认 outbox 投影重放（RESEARCH 3.5.3）：按入队顺序逐条把 `op.item` 覆盖到 `base`。
     * 确保本地新增/勾选/删除在远端合并或全量重建后立即可见，且绝不会把非 outbox 旧数据灌回。
     */
    fun replayOutboxProjection(base: Map<String, TodoItem>, outbox: List<PushOp>): MutableMap<String, TodoItem> {
        val rebuilt = base.toMutableMap()
        for (op in outbox) {
            val cur = rebuilt[op.item.id]
            if (cur == null || op.item.updatedAtMs >= cur.updatedAtMs) rebuilt[op.item.id] = op.item
        }
        return rebuilt
    }

    /**
     * push 结果回写（协议 §6.3）：
     * - `stale` → 用服务端规范项覆盖本地（让客户端收敛到服务端最新状态）；
     * - `applied` → 保留本地字段，仅更新 `server_seq` / `updated_by_device_id`（若本地不存在则放入规范项）。
     */
    fun applyPushResults(
        all: Map<String, TodoItem>,
        results: List<PushResult>,
    ): MutableMap<String, TodoItem> {
        val out = all.toMutableMap()
        for (r in results) {
            val item = r.item ?: continue
            when (r.status) {
                PushResult.STATUS_STALE -> out[item.id] = item
                PushResult.STATUS_APPLIED -> {
                    val cur = out[item.id]
                    out[item.id] = if (cur != null) {
                        cur.copy(serverSeq = item.serverSeq, updatedByDeviceId = item.updatedByDeviceId)
                    } else {
                        item
                    }
                }
            }
        }
        return out
    }

    /** 超过保留期（90 天）且不在 outbox 中的墓碑本地清理。 */
    fun pruneTombstones(
        all: MutableMap<String, TodoItem>,
        outbox: List<PushOp>,
        nowMs: Long,
        retentionMs: Long = SyncLimits.TOMBSTONE_RETENTION_MS,
    ) {
        val pendingIds = outbox.mapTo(HashSet()) { it.item.id }
        val iterator = all.entries.iterator()
        while (iterator.hasNext()) {
            val entry = iterator.next()
            val item = entry.value
            if (item.deleted && entry.key !in pendingIds && nowMs - item.updatedAtMs > retentionMs) {
                iterator.remove()
            }
        }
    }

    /** 当前可见待办（过滤墓碑）：未完成在前按 updatedAtMs/createdAt 降序，已完成按完成/更新时间降序排后。 */
    fun visibleTodos(items: Collection<TodoItem>): List<TodoItem> =
        items.filter { !it.deleted }.sortedWith(
            compareBy<TodoItem> { it.completed }
                .thenByDescending { if (it.completed) (it.completedAt ?: it.updatedAtMs) else it.updatedAtMs }
                .thenByDescending { it.createdAt },
        )

    fun visibleTodosMap(all: Map<String, TodoItem>): List<TodoItem> = visibleTodos(all.values)
}

object SyncPlanner {

    fun newOpId(): String = java.util.UUID.randomUUID().toString()
    fun newLocalTodoId(): String = "android-" + java.util.UUID.randomUUID().toString()

    /**
     * 贪心装包（12KB UTF-8 字节预算 + 条数上限 ≤20）：
     * 累计 UTF-8 序列化字节数（含 `{"ops":[...]}` 包装与逗号）超过 `maxBatchBytes`（默认 12,000 字节）
     * 或条数超过 `maxBatch`（默认且最大 20）即另起一批；单条 op 超预算时独立成批交由 413 隔离处理。
     */
    fun batches(
        ops: List<PushOp>,
        maxBatch: Int = SyncLimits.MAX_PUSH_OPS,
        maxBatchBytes: Int = SyncLimits.MAX_PUSH_BATCH_BYTES,
    ): List<List<PushOp>> {
        if (ops.isEmpty()) return emptyList()
        val limitCount = maxBatch.coerceIn(1, SyncLimits.MAX_PUSH_OPS)
        val limitBytes = maxBatchBytes.coerceAtLeast(256)
        val result = ArrayList<List<PushOp>>()
        var current = ArrayList<PushOp>()
        var currentBytes = WRAPPER_BYTES // len(`{"ops":[]}`) = 11

        for (op in ops) {
            val opBytes = encodedBytes(op)
            val addBytes = opBytes + if (current.isEmpty()) 0 else 1
            if (current.isNotEmpty() && (current.size >= limitCount || currentBytes + addBytes > limitBytes)) {
                result.add(current)
                current = ArrayList()
                currentBytes = WRAPPER_BYTES
            }
            currentBytes += if (current.isEmpty()) opBytes else opBytes + 1
            current.add(op)
        }
        if (current.isNotEmpty()) result.add(current)
        return result
    }

    fun encodedBytes(op: PushOp): Int =
        SyncJson.encodeToString(PushOp.serializer(), op).toByteArray(Charsets.UTF_8).size

    fun encodedBatchBytes(ops: List<PushOp>): Int =
        SyncJson.encodeToString(PushRequest.serializer(), PushRequest(ops)).toByteArray(Charsets.UTF_8).size

    /** 本地 op 预检：ID 合法 + 标题合法（不合格 op 可由引擎直接隔离而不发给服务端）。 */
    fun isLocallyValidOp(op: PushOp): Boolean =
        op.opId.isNotBlank() && op.opId.length <= 128 &&
            op.item.id.isNotBlank() && op.item.id.length <= SyncLimits.MAX_ID_LENGTH &&
            (op.item.deleted || validateTitleValid(op.item.title))

    private fun validateTitleValid(title: String): Boolean = TodoMerge.validateTitle(title) == null

    /** outbox 按 item.id 合并（保留最后一次写入的 op 并更新顺序），控制暂存上限。 */
    fun coalesceOutbox(ops: List<PushOp>, maxItems: Int = SyncLimits.MAX_OUTBOX_ITEMS): MutableList<PushOp> {
        if (ops.isEmpty()) return mutableListOf()
        val byTodo = LinkedHashMap<String, PushOp>()
        for (op in ops) {
            byTodo.remove(op.item.id)
            byTodo[op.item.id] = op
        }
        val values = byTodo.values.toList()
        return (if (values.size > maxItems) values.takeLast(maxItems) else values).toMutableList()
    }

    fun shouldWarnClockSkew(serverTimeMs: Long, localNowMs: Long): Boolean =
        serverTimeMs > 0 && kotlin.math.abs(serverTimeMs - localNowMs) > SyncLimits.CLOCK_SKEW_WARN_MS

    fun nextCursor(currentCursor: Long, candidate: Long): Long = maxOf(currentCursor, candidate)

    /**
     * 计算 pull/snapshot 续拉游标（QA D1 冻结契约）：
     * - 唯一权威来源是 `next_seq`（服务端约定 = 本页最后一条 server_seq，0 行时回显请求游标）；
     * - 若旧服务端未返回 `next_seq`（null），回退用本页条目最大 `server_seq`（0 行时用请求游标）；
     * - **绝不使用 snapshot/push 的全局 `todo_seq`**。
     */
    fun pullCursorAfterPage(requestCursor: Long, nextSeq: Long?, items: List<TodoItem>): Long {
        nextSeq?.let { return it }
        val maxItemSeq = items.maxOfOrNull { it.serverSeq }
        return maxItemSeq ?: requestCursor
    }

    /** 快照分页续拉游标（仅用于 snapshot 后的 pull 起点，不回退当前游标）。 */
    fun snapshotNextCursor(requestCursor: Long, snapshot: SnapshotResponse): Long =
        pullCursorAfterPage(requestCursor, snapshot.nextSeq, snapshot.todos)

    private const val WRAPPER_BYTES = 11
}
