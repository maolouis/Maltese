package com.maltese.pet.sync

import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * SyncEngine 驱动层 JVM 单测（覆盖 NEW-1、QA D1 分页游标、QA D3 reset 保留 outbox、
 * cloud_cleared 防回填、12KB UTF-8 分包与 400/413 二分 + 单条隔离）。
 */
class SyncEngineTest {

    private fun item(id: String, seq: Long, title: String = "t-$id", updated: Long = seq * 100): TodoItem =
        TodoItem(
            id = id,
            title = title,
            completed = false,
            createdAt = updated,
            updatedAtMs = updated,
            serverSeq = seq,
        )

    private fun op(opId: String, todoId: String, title: String, updated: Long = 5000L): PushOp =
        PushOp(opId = opId, item = item(todoId, seq = 0L, title = title, updated = updated))

    private open class FakeSyncApi : SyncApi {
        val pullCursors = mutableListOf<Long>()
        val pushedBatches = mutableListOf<List<PushOp>>()
        val manifestGets = mutableListOf<Unit>()

        var snapshotFn: (Long, Long) -> SnapshotResponse = { _, _ -> SnapshotResponse() }
        var pullFn: (Long) -> TodoPullResponse = { seq -> TodoPullResponse(nextSeq = seq, hasMore = false) }
        var pushFn: (List<PushOp>) -> PushResponse = { ops ->
            PushResponse(
                serverTimeMs = 1_700_000_000_000L,
                results = ops.map { PushResult(opId = it.opId, status = PushResult.STATUS_APPLIED, item = it.item) },
            )
        }

        override suspend fun push(ops: List<PushOp>): PushResponse {
            pushedBatches.add(ops.toList())
            return pushFn(ops)
        }

        override suspend fun snapshot(todoSeq: Long, manifestSeq: Long): SnapshotResponse =
            snapshotFn(todoSeq, manifestSeq)

        override suspend fun pullTodos(sinceSeq: Long, limit: Int): TodoPullResponse {
            pullCursors.add(sinceSeq)
            return pullFn(sinceSeq)
        }

        override suspend fun getManifest(): MobileManifest {
            manifestGets.add(Unit)
            return MobileManifest(seq = 1L, entries = listOf(MobileManifestEntry("todo", "待办", "builtin", "todo")))
        }

        override suspend fun deleteAllData(): OkResponse = OkResponse(ok = true)
    }

    @Test
    fun new1PushNeverAdvancesPullCursorSoUnseenServerSeqIsNotSkipped() = runTest {
        val localOp = op("op-local-1", "local-1", "手机新增待办")
        val seq10 = item("srv-10", seq = 10L, title = "服务端第10条", updated = 1000L)
        val seq11 = item("srv-11", seq = 11L, title = "另一设备并发第11条", updated = 2000L)

        var pushHappened = false
        val api = FakeSyncApi()
        api.pullFn = { sinceSeq ->
            // 第一次拉取时（push 前）只给到 seq=10；若游标被 push 错误推进到全局 todo_seq=11，seq=11 会被永久漏拉！
            if (!pushHappened) {
                val items = listOf(seq10).filter { it.serverSeq > sinceSeq }
                TodoPullResponse(serverTimeMs = 1_700_000_000_000L, items = items, nextSeq = 10L, hasMore = false)
            } else {
                val items = listOf(seq11).filter { it.serverSeq > sinceSeq }
                TodoPullResponse(serverTimeMs = 1_700_000_000_000L, items = items, nextSeq = 11L, hasMore = false)
            }
        }
        api.pushFn = { ops ->
            pushHappened = true
            PushResponse(
                serverTimeMs = 1_700_000_000_000L,
                // 关键陷阱：push 响应的 todo_seq 返回全局头部序号 11（比本地拉取游标 10 更大）
                todoSeq = 11L,
                results = ops.map { PushResult(it.opId, PushResult.STATUS_APPLIED, it.item.copy(serverSeq = 12L)) },
            )
        }

        val engine = SyncEngine(api)
        val initial = SyncEngine.SyncState(
            cursorTodoSeq = 9L,
            hasDoneInitialSnapshot = true,
            allTodos = mapOf(seq10.id to seq10),
            outbox = listOf(localOp),
        )
        val (afterFirst, summary1) = engine.runSync(initial, nowMs = 1_700_000_000_000L)
        assertEquals(1, summary1.pushedOps)
        assertTrue("cursor must not be advanced by push todo_seq=11", afterFirst.cursorTodoSeq == 10L)
        assertTrue(afterFirst.outbox.isEmpty())

        // 第二次同步：必须仍从 cursor=10 拉取，拿到服务端 seq=11 的条目
        api.pullCursors.clear()
        val (afterSecond, _) = engine.runSync(afterFirst, nowMs = 1_700_000_100_000L)
        assertEquals(listOf(10L), api.pullCursors)
        assertNotNull(afterSecond.allTodos["srv-11"])
        assertEquals("另一设备并发第11条", afterSecond.allTodos["srv-11"]!!.title)
        assertEquals(11L, afterSecond.cursorTodoSeq)
    }

    @Test
    fun qaD1SnapshotUsesNextSeqInsteadOfGlobalTodoSeqAndContinuesPull() = runTest {
        val pageItems = (1..200).map { item("todo-$it", seq = it.toLong(), title = "item $it") }
        val nextPageItems = (201..260).map { item("todo-$it", seq = it.toLong(), title = "item $it") }

        val api = FakeSyncApi()
        api.snapshotFn = { todoSeq, _ ->
            assertEquals(0L, todoSeq)
            SnapshotResponse(
                serverTimeMs = 1_700_000_000_000L,
                todoSeq = 500L, // 全局头部号远大于本页 200 —— 绝不能拿它做游标
                nextSeq = 200L,
                todoHasMore = true,
                todos = pageItems,
            )
        }
        api.pullFn = { sinceSeq ->
            when (sinceSeq) {
                200L -> TodoPullResponse(
                    serverTimeMs = 1_700_000_000_000L,
                    items = nextPageItems,
                    nextSeq = 260L,
                    hasMore = false,
                )
                else -> error("unexpected pull cursor $sinceSeq — should pull from next_seq=200!")
            }
        }

        val engine = SyncEngine(api)
        val (state, summary) = engine.runSync(SyncEngine.SyncState(), nowMs = 1_700_000_000_000L)
        assertEquals(listOf(200L), api.pullCursors)
        assertEquals(260L, state.cursorTodoSeq)
        assertTrue(state.hasDoneInitialSnapshot)
        for (seq in 1..260) {
            assertNotNull("missing seq $seq after snapshot+pull", state.allTodos["todo-$seq"])
        }
        assertFalse(summary.clockSkewWarning)
    }

    @Test
    fun qaD1StalledCursorAbortsWithRecoverableErrorWithoutInfiniteLoop() = runTest {
        val api = FakeSyncApi()
        api.pullFn = { _ ->
            // 恶意/异常服务端：hasMore=true 但 next_seq 不前进
            TodoPullResponse(
                serverTimeMs = 1_700_000_000_000L,
                items = listOf(item("x", seq = 5L)),
                nextSeq = 10L,
                hasMore = true,
            )
        }
        var committedCount = 0
        val engine = SyncEngine(api)
        val startCursor = 10L
        val initial = SyncEngine.SyncState(cursorTodoSeq = startCursor, hasDoneInitialSnapshot = true)
        try {
            engine.runSync(initial, nowMs = 1_700_000_000_000L, onCommitted = { committedCount++ })
            fail("expected cursor_stalled SyncApiException")
        } catch (e: SyncApiException) {
            assertEquals("cursor_stalled", e.code)
            assertTrue("cursor_stalled should be recoverable/retryable", e.retryable)
        }
        assertEquals("stalled hasMore page must pull at most once and abort immediately", 1, api.pullCursors.size)
        assertEquals(startCursor, api.pullCursors.first())
        assertTrue(committedCount >= 1)
    }

    @Test
    fun qaD3RetentionExpiredResetRebuildsFromZeroPreservesAndPushesOutbox() = runTest {
        // 场景 A：pull 中途遇到 reset_required(retention_expired)，本地 outbox 有 1 条未上传新增
        val pendingOp = op("op-pending-1", "local-pending", "本地未同步的新增", updated = 9_999_999L)
        val serverItem1 = item("srv-old-1", seq = 2L, title = "服务端旧待办1", updated = 1000L)
        val serverItem2 = item("srv-old-2", seq = 60L, title = "服务端旧待办2", updated = 2000L)

        val api = FakeSyncApi()
        api.pullFn = { sinceSeq ->
            when (sinceSeq) {
                300L -> TodoPullResponse(resetRequired = true, resetReason = "retention_expired", nextSeq = 300L)
                0L -> TodoPullResponse(serverTimeMs = 1_700_000_000_000L, items = listOf(serverItem1), nextSeq = 2L, hasMore = true)
                2L -> TodoPullResponse(serverTimeMs = 1_700_000_000_000L, items = listOf(serverItem2), nextSeq = 60L, hasMore = false)
                else -> error("unexpected pull since_seq=$sinceSeq")
            }
        }
        val engine = SyncEngine(api)
        val initial = SyncEngine.SyncState(
            allTodos = mapOf(pendingOp.item.id to pendingOp.item),
            outbox = listOf(pendingOp),
            cursorTodoSeq = 300L,
            hasDoneInitialSnapshot = true,
        )
        val committedSnapshots = mutableListOf<SyncEngine.SyncState>()
        val (state, summary) = engine.runSync(initial, nowMs = 1_700_000_000_000L, onCommitted = { committedSnapshots.add(it) })

        assertTrue(summary.rebuiltFromReset)
        assertEquals("rebuild must start pull from cursor 0 and paginate to completion", listOf(300L, 0L, 2L), api.pullCursors)
        // outbox 中的未确认修改在重建后保留投影，且已正常推送并被服务端确认移除出 outbox
        assertEquals(listOf("op-pending-1"), api.pushedBatches.flatten().map { it.opId })
        assertTrue("outbox should be cleared after server confirmed push", state.outbox.isEmpty())
        assertTrue("local pending item must not be lost", state.allTodos.containsKey("local-pending"))
        assertTrue("server item 1 must be rebuilt", state.allTodos.containsKey("srv-old-1"))
        assertTrue("server item 2 must be rebuilt", state.allTodos.containsKey("srv-old-2"))
        assertEquals(60L, state.cursorTodoSeq)
        assertFalse(state.cloudClearConfirmRequired)
        // 重建完成但推送尚未提交时，至少有一次 committed 快照保留了 outbox
        assertTrue(committedSnapshots.any { it.outbox.any { o -> o.opId == "op-pending-1" } && it.allTodos.containsKey("local-pending") })
    }

    @Test
    fun qaD3SnapshotResetCursorAheadAlsoPreservesOutboxProjection() = runTest {
        val pendingToggle = op("op-toggle", "shared-todo", "手机勾选的新标题", updated = 999_999L).let {
            it.copy(item = it.item.copy(completed = true))
        }
        val remoteSameId = item("shared-todo", seq = 20L, title = "服务端旧标题", updated = 5000L)
        val api = FakeSyncApi()
        api.snapshotFn = { _, _ ->
            SnapshotResponse(resetRequired = true, resetReason = "cursor_ahead", nextSeq = null, todos = emptyList())
        }
        api.pullFn = { sinceSeq ->
            // cursor_ahead 在增量 pull(since_seq=999) 时触发 reset_required；随后 rebuildFromServer 必须从 0 开始拉
            when (sinceSeq) {
                999L -> TodoPullResponse(resetRequired = true, resetReason = "cursor_ahead", nextSeq = 999L)
                0L -> TodoPullResponse(items = listOf(remoteSameId), nextSeq = 20L, hasMore = false)
                else -> error("unexpected pull since_seq=$sinceSeq")
            }
        }
        val engine = SyncEngine(api)
        val initial = SyncEngine.SyncState(
            outbox = listOf(pendingToggle),
            cursorTodoSeq = 999L,
            hasDoneInitialSnapshot = true,
        )
        val (state, summary) = engine.runSync(initial, userInitiated = true, nowMs = 1_700_000_000_000L)
        assertTrue(summary.rebuiltFromReset)
        assertTrue(state.allTodos["shared-todo"]!!.completed)
        assertEquals("手机勾选的新标题", state.allTodos["shared-todo"]!!.title)
        assertEquals(listOf("op-toggle"), api.pushedBatches.flatten().map { it.opId })
        assertTrue(state.outbox.isEmpty())
    }

    @Test
    fun cloudClearedPausesAutoPushAndRequiresExplicitUserChoice() = runTest {
        val localPending = op("op-local-keep", "local-keep", "本地离线修改", updated = 999_999L)
        var serverEmptied = true
        val api = FakeSyncApi()
        api.pullFn = { sinceSeq ->
            when {
                serverEmptied && sinceSeq == 50L -> TodoPullResponse(resetRequired = true, resetReason = "cloud_cleared", nextSeq = 50L)
                serverEmptied -> TodoPullResponse(items = emptyList(), nextSeq = sinceSeq, hasMore = false) // 服务端已被清空
                else -> TodoPullResponse(items = emptyList(), nextSeq = 60L, hasMore = false)
            }
        }
        val engine = SyncEngine(api)
        val initial = SyncEngine.SyncState(
            allTodos = mapOf("local-keep" to localPending.item),
            outbox = listOf(localPending),
            cursorTodoSeq = 50L,
            hasDoneInitialSnapshot = true,
        )
        val (afterReset, summary) = engine.runSync(initial, nowMs = 1_700_000_000_000L)

        assertTrue(summary.rebuiltFromReset)
        assertTrue(afterReset.cloudClearConfirmRequired)
        assertTrue("cloud_cleared must pause automatic push (0 push calls)", api.pushedBatches.isEmpty())
        assertTrue("local outbox projection must still be visible locally", afterReset.allTodos.containsKey("local-keep"))
        assertEquals(1, afterReset.outbox.size)

        // 分支 1：用户选择「保持云端为空」→ outbox 清空、回到云端底表、恢复后续正常同步但不回填被丢弃项
        val keepEmpty = engine.resolveCloudClear(afterReset, keepCloudEmpty = true)
        assertFalse(keepEmpty.cloudClearConfirmRequired)
        assertTrue(keepEmpty.outbox.isEmpty())
        assertFalse(keepEmpty.allTodos.containsKey("local-keep"))

        // 分支 2：换一套初始状态，用户选择「把本机修改重新上传到云端」→ 下一轮 sync 正常推送 outbox
        val (afterReset2, _) = engine.runSync(initial, nowMs = 1_700_000_100_000L)
        assertTrue(afterReset2.cloudClearConfirmRequired)
        assertTrue(api.pushedBatches.isEmpty())
        val reuploadChoice = engine.resolveCloudClear(afterReset2, keepCloudEmpty = false)
        assertFalse(reuploadChoice.cloudClearConfirmRequired)
        assertEquals(1, reuploadChoice.outbox.size)
        serverEmptied = false
        val (afterReupload, summaryReupload) = engine.runSync(reuploadChoice, nowMs = 1_700_000_200_000L)
        assertEquals(1, summaryReupload.pushedOps)
        assertEquals(1, api.pushedBatches.flatten().count { it.opId == "op-local-keep" })
        assertTrue(afterReupload.outbox.isEmpty())
        assertTrue(afterReupload.allTodos.containsKey("local-keep"))
    }

    @Test
    fun utf8ByteBudgetBatchesNeverExceed12KBOr20OpsEvenWithLargeChineseTitles() {
        // 生成 40 条中文多字节待办（部分标题长度接近 500 字，UTF-8 约 1500 字节/条）
        val ops = (1..40).map { i ->
            val title = ("第${i}条" + "中文多字节标题🐶".repeat(60)).take(480)
            op("op-chinese-$i", "todo-cn-$i", title, updated = 1000L + i)
        }
        val batches = SyncPlanner.batches(ops)
        assertTrue("must produce multiple batches for large payload", batches.size > 1)
        val flatIds = batches.flatten().map { it.item.id }
        assertEquals(ops.map { it.item.id }, flatIds) // 顺序与完整性 100% 保持
        for (batch in batches) {
            assertTrue("batch size must be <= 20, got ${batch.size}", batch.isNotEmpty() && batch.size <= SyncLimits.MAX_PUSH_OPS)
            val bytes = SyncPlanner.encodedBatchBytes(batch)
            assertTrue("batch UTF-8 bytes ($bytes) must be <= ${SyncLimits.MAX_PUSH_BATCH_BYTES}", bytes <= SyncLimits.MAX_PUSH_BATCH_BYTES)
        }

        // 恰好小于/超过字节阈值的边界验证
        val shortOps = (1..25).map { op("op-short-$it", "short-$it", "短待办$it") }
        val shortBatches = SyncPlanner.batches(shortOps)
        assertEquals(2, shortBatches.size) // 20 + 5
        assertEquals(20, shortBatches[0].size)
        assertEquals(5, shortBatches[1].size)
    }

    @Test
    fun push413And400BisectsAndQuarantinesSinglePoisonWithoutBlockingOthers() = runTest {
        // 8 条 outbox：服务端限制单批 <= 2 条（超过返回 413 payload_too_large），且 op-poison 单条也返回 400 invalid_body
        val ops = (1..8).map { i ->
            val id = if (i == 5) "op-poison" else "op-good-$i"
            op(id, "todo-$i", "normal title $i", updated = 1000L + i)
        }
        // 再加 1 条本地预检就不合格的超长标题（600 字 > 500 上限）→ 不发网络直接隔离
        val localInvalid = op("op-local-bad-title", "todo-bad", "超".repeat(600), updated = 2000L)

        val api = FakeSyncApi()
        val acceptedOpIds = mutableSetOf<String>()
        api.pushFn = { batch ->
            if (batch.size > 2) {
                throw SyncApiException("payload_too_large", "too large", httpStatus = 413, kind = ErrorKind.PAYLOAD_TOO_LARGE, retryableOverride = false)
            }
            val poison = batch.firstOrNull { it.opId == "op-poison" }
            if (poison != null) {
                throw SyncApiException("invalid_body", "bad field", httpStatus = 400, kind = ErrorKind.INVALID_ARGUMENT, retryableOverride = false)
            }
            acceptedOpIds.addAll(batch.map { it.opId })
            PushResponse(
                serverTimeMs = 1_700_000_000_000L,
                todoSeq = 999L,
                results = batch.map { PushResult(it.opId, PushResult.STATUS_APPLIED, it.item) },
            )
        }

        val engine = SyncEngine(api)
        val initial = SyncEngine.SyncState(
            cursorTodoSeq = 77L,
            hasDoneInitialSnapshot = true,
            outbox = ops + localInvalid,
        )
        val (state, summary) = engine.runSync(initial, nowMs = 1_700_000_000_000L)

        val pushedOpIds = acceptedOpIds.toSet()
        // 7 条正常 op 全部被推送成功；2 条毒丸（1 条本地超长标题、1 条服务端 400）从未成功推送
        for (i in listOf(1, 2, 3, 4, 6, 7, 8)) {
            assertTrue("good op $i must be pushed", "op-good-$i" in pushedOpIds)
        }
        assertFalse("poison op must never be accepted", "op-poison" in pushedOpIds)
        // 本地超长标题从未发给服务端 push
        assertTrue(api.pushedBatches.flatten().none { it.opId == "op-local-bad-title" })

        assertEquals(2, state.quarantined.size)
        assertEquals(setOf("op-poison", "op-local-bad-title"), state.quarantined.map { it.opId }.toSet())
        assertTrue("quarantined ops must be removed from outbox so future runs are not stuck", state.outbox.isEmpty())
        assertEquals(2, summary.quarantinedOps)
        assertEquals(7, summary.pushedOps)
        // NEW-1：即使 push 响应 todoSeq=999，拉取游标仍是初始 77（pull 0 items 后保持）
        assertEquals(77L, state.cursorTodoSeq)

        // 再来一轮同步：隔离项已在 quarantined 不在 outbox，不会再次触发失败，剩余 push 为 0 次
        api.pushedBatches.clear()
        val (state2, _) = engine.runSync(state, nowMs = 1_700_000_100_000L)
        assertTrue(api.pushedBatches.isEmpty())
        assertEquals(2, state2.quarantined.size)
    }

    @Test
    fun explicitClearKeepLocalReuploadAndKeepEmptyBranchesWork() = runTest {
        val i1 = item("android-a", seq = 0L, title = "保留1", updated = 1_700_000_000_000L)
        val i2 = item("android-b", seq = 0L, title = "保留2", updated = 1_700_000_000_000L)
        val keptOps = listOf(
            PushOp("op-keep-1", i1),
            PushOp("op-keep-2", i2),
        )
        val pausedState = SyncEngine.SyncState(
            allTodos = mapOf(i1.id to i1, i2.id to i2),
            outbox = keptOps,
            cursorTodoSeq = 0L,
            hasDoneInitialSnapshot = false,
            cloudClearConfirmRequired = true,
            cloudClearBaseline = emptyMap(),
        )

        // 1) 用户改主意点「保持云端为空」：清空本地镜像与 outbox，不向空云端推任何数据
        val api1 = FakeSyncApi()
        val engine1 = SyncEngine(api1)
        val keepEmptyResolved = engine1.resolveCloudClear(pausedState, keepCloudEmpty = true)
        assertTrue(keepEmptyResolved.allTodos.isEmpty())
        assertTrue(keepEmptyResolved.outbox.isEmpty())
        assertFalse(keepEmptyResolved.cloudClearConfirmRequired)
        engine1.runSync(keepEmptyResolved, userInitiated = false)
        assertEquals(0, api1.pushedBatches.flatten().size)

        // 2) 用户点「重新上传本机修改」：保留的 outbox 非空且真实被推送到云端
        val api2 = FakeSyncApi()
        val engine2 = SyncEngine(api2)
        val reuploadResolved = engine2.resolveCloudClear(pausedState, keepCloudEmpty = false)
        assertEquals(2, reuploadResolved.allTodos.size)
        assertEquals(2, reuploadResolved.outbox.size)
        assertFalse(reuploadResolved.cloudClearConfirmRequired)
        engine2.runSync(reuploadResolved, userInitiated = true)
        val uploadedIds = api2.pushedBatches.flatten().map { it.item.id }.toSet()
        assertEquals(setOf("android-a", "android-b"), uploadedIds)
    }
}