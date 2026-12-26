package com.maltese.pet.sync

/**
 * 可独立 JVM 单测的同步状态机核心（RESEARCH §3.5.3 + QA D1/D3 + NEW-1）：
 * - 调用方负责串行化（TodoRepository 用 Mutex 包裹每次调用）与持久化（每次应用完一页或推送一批后同步回调 onCommitted）。
 * - 拉取在前、推送在后；游标唯一依据 `next_seq`（`next_seq` 缺失才回退本页最大 server_seq），
 *   **绝不使用 snapshot 或 push 响应的全局 `todo_seq` 推进拉取游标**（NEW-1 / QA D1）。
 * - `reset_required`：
 *   - `retention_expired` / `cursor_ahead` / 其它：`rebuildFromServer` 从游标 0 分页全量重拉 + 按入队顺序重放 outbox 投影，
 *     完整保留未确认 outbox（QA D3），随后正常推送 outbox；
 *   - `cloud_cleared`：全量重拉服务端底表 + 保留本地 outbox 投影，但**暂停自动 push**，置 `cloudClearConfirmRequired=true`
 *     交由用户在 UI 选择「保持云端为空」或「把本机修改重新上传到云端」，彻底防静默回填（RESEARCH 3.5.4）。
 * - Push 分包：条数 ≤20 且 UTF-8 字节预算 ≤12KB（12,000 字节含 JSON 包装）；
 *   遇 HTTP 413 或 400（invalid_body/invalid_json/正文过大）二分拆半重试，单条仍失败则隔离进 `quarantined`，绝不阻塞后续队列。
 */
class SyncEngine(private val api: SyncApi) {

    data class SyncState(
        val allTodos: Map<String, TodoItem> = emptyMap(),
        val outbox: List<PushOp> = emptyList(),
        val quarantined: List<PushOp> = emptyList(),
        val cursorTodoSeq: Long = 0L,
        val cursorManifestSeq: Long = 0L,
        val hasDoneInitialSnapshot: Boolean = false,
        val manifest: MobileManifest = MobileManifest(),
        val lastSyncAtMs: Long? = null,
        val cloudClearConfirmRequired: Boolean = false,
        val cloudClearBaseline: Map<String, TodoItem> = emptyMap(),
        val cooldownUntilMs: Long = 0L,
        val needsLoginLocked: Boolean = false,
    )

    data class SyncRunSummary(
        val serverTimeMs: Long = 0L,
        val clockSkewWarning: Boolean = false,
        val pushedOps: Int = 0,
        val quarantinedOps: Int = 0,
        val rebuiltFromReset: Boolean = false,
        val pausedPushForCloudClear: Boolean = false,
    )

    private class MutableRunData(
        var state: SyncState,
    ) {
        var rebuildCount = 0
        var lastServerTimeMs = 0L
        var clockSkewWarning = false
        var pushedOps = 0
        var quarantinedOps = 0
        var rebuiltFromReset = false
        var pullStoppedByReset = false
    }

    suspend fun runSync(
        initial: SyncState,
        userInitiated: Boolean = false,
        nowMs: Long = System.currentTimeMillis(),
        onCommitted: suspend (SyncState) -> Unit = {},
    ): Pair<SyncState, SyncRunSummary> {
        val data = MutableRunData(initial)

        // 冷却期检查：手动「立即同步」允许单次尝试，自动/前台同步在冷却期内直接退避不轰炸服务端
        if (!userInitiated && initial.cooldownUntilMs > nowMs) {
            val secs = (((initial.cooldownUntilMs - nowMs) + 999L) / 1000L).coerceAtLeast(1L).coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
            throw SyncApiException(
                code = "rate_limited",
                message = "同步冷却中，请 $secs 秒后重试",
                retryAfterSeconds = secs,
                httpStatus = 429,
                kind = ErrorKind.RATE_LIMITED,
                retryableOverride = false,
            )
        }

        pullPhase(data, onCommitted)
        pushPhase(data, onCommitted)
        fetchManifestSafely(data, onCommitted)

        val done = data.state.copy(
            lastSyncAtMs = nowMs,
            cooldownUntilMs = 0L,
        )
        onCommitted(done)
        return done to SyncRunSummary(
            serverTimeMs = data.lastServerTimeMs,
            clockSkewWarning = data.clockSkewWarning || SyncPlanner.shouldWarnClockSkew(data.lastServerTimeMs, nowMs),
            pushedOps = data.pushedOps,
            quarantinedOps = data.quarantinedOps,
            rebuiltFromReset = data.rebuiltFromReset,
            pausedPushForCloudClear = done.cloudClearConfirmRequired,
        )
    }

    /** 用户在云端清空提示横幅做出选择（纯状态转移，可单测）。 */
    fun resolveCloudClear(current: SyncState, keepCloudEmpty: Boolean): SyncState {
        if (!current.cloudClearConfirmRequired) return current
        return if (keepCloudEmpty) {
            // 保持云端为空：丢弃本地未上传 outbox，以服务端空底表为准
            current.copy(
                allTodos = current.cloudClearBaseline.toMap(),
                outbox = emptyList(),
                cloudClearConfirmRequired = false,
                cloudClearBaseline = emptyMap(),
            )
        } else {
            // 重新上传本机修改：恢复自动 push，保留 outbox 由下一轮 sync 正常推送
            current.copy(
                cloudClearConfirmRequired = false,
                cloudClearBaseline = emptyMap(),
            )
        }
    }

    private suspend fun pullPhase(
        data: MutableRunData,
        onCommitted: suspend (SyncState) -> Unit,
    ) {
        data.pullStoppedByReset = false
        if (data.state.cursorTodoSeq == 0L && !data.state.hasDoneInitialSnapshot) {
            val snap = api.snapshot(todoSeq = 0L, manifestSeq = data.state.cursorManifestSeq)
            data.lastServerTimeMs = maxOf(data.lastServerTimeMs, snap.serverTimeMs)
            if (snap.serverTimeMs > 0) {
                // 时钟偏差仅记录诊断，不修改本地时钟（传入本地当前时间在 UI 判断，这里用服务器时间与本地时间差值在 summary 里统一算）
            }
            if (snap.resetRequired) {
                handleReset(data, snap.resetReason, onCommitted)
                return
            }
            val merged = TodoMerge.replayOutboxProjection(
                TodoMerge.merge(data.state.allTodos, snap.todos),
                data.state.outbox,
            )
            val nextCursor = SyncPlanner.snapshotNextCursor(data.state.cursorTodoSeq, snap)
            val manifest = snap.mobileManifest
            data.state = data.state.copy(
                allTodos = merged,
                cursorTodoSeq = nextCursor,
                cursorManifestSeq = maxOf(data.state.cursorManifestSeq, manifest.seq),
                manifest = manifest,
                hasDoneInitialSnapshot = true,
            )
            // 游标与已合并条目同一次持久化，防「游标前进了但条目没落盘」
            onCommitted(data.state)
            if (snap.todoHasMore) {
                pullRemainingPages(data, onCommitted)
            }
        } else {
            pullRemainingPages(data, onCommitted)
        }
    }

    private suspend fun pullRemainingPages(
        data: MutableRunData,
        onCommitted: suspend (SyncState) -> Unit,
    ) {
        var pages = 0
        while (pages < SyncLimits.MAX_SYNC_PAGES && !data.pullStoppedByReset) {
            pages++
            val requestCursor = data.state.cursorTodoSeq
            val page = api.pullTodos(sinceSeq = requestCursor, limit = SyncLimits.MAX_PULL_LIMIT)
            data.lastServerTimeMs = maxOf(data.lastServerTimeMs, page.serverTimeMs)
            if (page.resetRequired) {
                handleReset(data, page.resetReason, onCommitted)
                data.pullStoppedByReset = true
                return
            }
            val merged = TodoMerge.replayOutboxProjection(
                TodoMerge.merge(data.state.allTodos, page.items),
                data.state.outbox,
            )
            val newCursor = SyncPlanner.pullCursorAfterPage(requestCursor, page.nextSeq, page.items)

            // QA D1 防死循环：hasMore=true 但游标未严格前进 → 中止本轮并报可恢复错误，绝不带坏游标死循环或跳过数据
            if (page.hasMore && newCursor <= requestCursor) {
                data.state = data.state.copy(allTodos = merged, cursorTodoSeq = requestCursor, hasDoneInitialSnapshot = true)
                onCommitted(data.state)
                throw SyncApiException(
                    code = "cursor_stalled",
                    message = "同步分页游标未前进，已中止本轮稍候自动重试",
                    kind = ErrorKind.SERVER,
                    retryableOverride = true,
                )
            }

            data.state = data.state.copy(
                allTodos = merged,
                cursorTodoSeq = newCursor,
                hasDoneInitialSnapshot = true,
            )
            onCommitted(data.state)
            if (!page.hasMore) return
        }
        // 超过单轮页数上限正常结束本轮（游标已逐页落盘），下轮继续，不死循环
    }

    /** 从游标 0 分页全量重拉服务端底表（最多 50 页安全上限）。 */
    private suspend fun rebuildFromServer(): Pair<Map<String, TodoItem>, Long> {
        val serverMap = LinkedHashMap<String, TodoItem>()
        var nextCursor = 0L
        var pages = 0
        while (pages < SyncLimits.MAX_REBUILD_PAGES) {
            pages++
            val page = api.pullTodos(sinceSeq = nextCursor, limit = SyncLimits.MAX_PULL_LIMIT)
            if (page.items.isEmpty() && !page.hasMore) break
            for (item in page.items) serverMap[item.id] = item
            val newCursor = SyncPlanner.pullCursorAfterPage(nextCursor, page.nextSeq, page.items)
            if (page.hasMore && newCursor <= nextCursor) {
                throw SyncApiException("cursor_stalled", "全量重建分页游标未前进，已中止本轮", kind = ErrorKind.SERVER, retryableOverride = true)
            }
            nextCursor = maxOf(nextCursor, newCursor)
            if (!page.hasMore) break
        }
        return serverMap to nextCursor
    }

    private suspend fun handleReset(
        data: MutableRunData,
        reason: String?,
        onCommitted: suspend (SyncState) -> Unit,
    ) {
        data.rebuildCount++
        if (data.rebuildCount > SyncLimits.MAX_RESET_REBUILDS_PER_RUN) {
            throw SyncApiException("reset_loop", "服务端多次要求重置基线，已中止本轮避免死循环", kind = ErrorKind.RESET_REQUIRED, retryableOverride = false)
        }
        data.rebuiltFromReset = true
        val savedOutbox = data.state.outbox.toList()
        val (serverMap, endCursor) = rebuildFromServer()

        if (reason == SyncLimits.RESET_CLOUD_CLEARED) {
            // 云端被清空：清本地已同步镜像但保留未确认 outbox 投影展示，暂停自动 push 等待用户确认
            data.state = data.state.copy(
                allTodos = TodoMerge.replayOutboxProjection(serverMap, savedOutbox),
                outbox = savedOutbox,
                cursorTodoSeq = endCursor,
                hasDoneInitialSnapshot = true,
                cloudClearConfirmRequired = true,
                cloudClearBaseline = serverMap,
            )
        } else {
            // retention_expired / cursor_ahead：全量底表 + 重放本地未确认 outbox（不丢本地新增/勾选/删除）
            data.state = data.state.copy(
                allTodos = TodoMerge.replayOutboxProjection(serverMap, savedOutbox),
                outbox = savedOutbox,
                cursorTodoSeq = endCursor,
                hasDoneInitialSnapshot = true,
                cloudClearConfirmRequired = false,
                cloudClearBaseline = emptyMap(),
            )
        }
        onCommitted(data.state)
    }

    private suspend fun pushPhase(
        data: MutableRunData,
        onCommitted: suspend (SyncState) -> Unit,
    ) {
        // cloud_cleared 待确认期间或用户明确要求保持暂停时不自动 push（防静默回填）
        if (data.state.cloudClearConfirmRequired) return

        // 先做本地预检，不合法条目直接隔离，绝不发给服务端形成毒丸
        val invalidOps = data.state.outbox.filter { !SyncPlanner.isLocallyValidOp(it) }
        if (invalidOps.isNotEmpty()) {
            val invalidIds = invalidOps.mapTo(HashSet()) { it.opId }
            data.state = data.state.copy(
                outbox = data.state.outbox.filter { it.opId !in invalidIds },
                quarantined = data.state.quarantined + invalidOps,
            )
            data.quarantinedOps += invalidOps.size
            onCommitted(data.state)
        }

        var batchesSent = 0
        while (data.state.outbox.isNotEmpty() && batchesSent < SyncLimits.MAX_SYNC_PAGES) {
            // 每次从队首贪心取 ≤20 条且 ≤12,000 字节 UTF-8 预算的一批（保持顺序）
            val batch = SyncPlanner.batches(
                data.state.outbox,
                maxBatch = SyncLimits.MAX_PUSH_OPS,
                maxBatchBytes = SyncLimits.MAX_PUSH_BATCH_BYTES,
            ).first()
            batchesSent++
            pushBatchWithSplit(data, batch, onCommitted)
        }
    }

    private suspend fun pushBatchWithSplit(
        data: MutableRunData,
        batch: List<PushOp>,
        onCommitted: suspend (SyncState) -> Unit,
    ) {
        try {
            val resp = api.push(batch)
            data.lastServerTimeMs = maxOf(data.lastServerTimeMs, resp.serverTimeMs)
            val resultsByOp = resp.results.associateBy { it.opId }
            val confirmedOpIds = HashSet<String>()
            val updatedItems = TodoMerge.applyPushResults(data.state.allTodos, resp.results)

            for (op in batch) {
                val r = resultsByOp[op.opId]
                if (r != null && (r.status == PushResult.STATUS_APPLIED || r.status == PushResult.STATUS_STALE)) {
                    confirmedOpIds.add(op.opId)
                }
            }
            // 若服务端返回 results 缺少某 op（异常），保守不移除该 op，留待下轮重试（op_id 幂等保证不重复）
            val remainingOutbox = data.state.outbox.filter { it.opId !in confirmedOpIds }
            val projected = TodoMerge.replayOutboxProjection(updatedItems, remainingOutbox)

            data.state = data.state.copy(
                allTodos = projected,
                outbox = remainingOutbox,
                // 关键（NEW-1）：这里绝不修改 cursorTodoSeq，push 响应的 todo_seq 仅作服务端状态参考
            )
            data.pushedOps += confirmedOpIds.size
            onCommitted(data.state)
        } catch (e: SyncApiException) {
            val canHalve = e.httpStatus == 413 || e.httpStatus == 400 ||
                e.code == "payload_too_large" || e.code == "invalid_body" || e.code == "invalid_json"
            if (!canHalve) throw e

            if (batch.size > 1) {
                val mid = batch.size / 2
                pushBatchWithSplit(data, batch.subList(0, mid), onCommitted)
                pushBatchWithSplit(data, batch.subList(mid, batch.size), onCommitted)
            } else {
                // 单条仍 400/413：移入隔离队列（quarantine），跳过它继续处理后续，绝不形成永久毒丸
                val badOp = batch.first()
                data.state = data.state.copy(
                    outbox = data.state.outbox.filter { it.opId != badOp.opId },
                    quarantined = data.state.quarantined + badOp,
                )
                data.quarantinedOps++
                onCommitted(data.state)
            }
        }
    }

    private suspend fun fetchManifestSafely(
        data: MutableRunData,
        onCommitted: suspend (SyncState) -> Unit,
    ) {
        try {
            val manifest = api.getManifest()
            data.state = data.state.copy(
                manifest = manifest,
                cursorManifestSeq = maxOf(data.state.cursorManifestSeq, manifest.seq),
            )
            onCommitted(data.state)
        } catch (e: SyncApiException) {
            // 401 上抛给外层触发 refresh 单飞重试；404（旧服务端未开通清单）与网络/限流不否定已完成的待办同步
            if (e.code == "unauthorized" || e.httpStatus == 401) throw e
        }
    }
}
