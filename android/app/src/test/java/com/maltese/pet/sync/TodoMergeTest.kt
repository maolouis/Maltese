package com.maltese.pet.sync

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TodoMergeTest {

    private fun item(
        id: String,
        updatedAt: Long,
        completed: Boolean = false,
        deleted: Boolean = false,
        seq: Long = 0L,
        title: String = "t-$id",
    ) = TodoItem(
        id = id,
        title = title,
        completed = completed,
        createdAt = 100L,
        updatedAtMs = updatedAt,
        deleted = deleted,
        serverSeq = seq,
    )

    @Test
    fun remoteWins_newerTimestampWins_olderLoses_equalUsesServerSeq() {
        assertTrue(TodoMerge.remoteWins(null, item("a", 10)))
        assertTrue(TodoMerge.remoteWins(item("a", 10), item("a", 11)))
        assertFalse(TodoMerge.remoteWins(item("a", 10), item("a", 9)))
        assertTrue(TodoMerge.remoteWins(item("a", 10, seq = 5), item("a", 10, seq = 6)))
        assertFalse(TodoMerge.remoteWins(item("a", 10, seq = 6), item("a", 10, seq = 6)))
        assertFalse(TodoMerge.remoteWins(item("a", 10, seq = 7), item("a", 10, seq = 6)))
    }

    @Test
    fun merge_upsertsAndKeepsLocalNewerChange() {
        val local = mapOf("a" to item("a", 20, title = "本地更新"), "b" to item("b", 5))
        val remote = listOf(item("a", 10, title = "远端旧"), item("b", 10, title = "远端新"), item("c", 10))
        val merged = TodoMerge.merge(local, remote)
        assertEquals("本地更新", merged["a"]!!.title) // 本地更新胜出
        assertEquals("远端新", merged["b"]!!.title) // 远端较新覆盖
        assertEquals(10L, merged["c"]!!.updatedAtMs) // 新增
        assertEquals(3, merged.size)
    }

    @Test
    fun tombstone_hidesFromVisibleList_andOlderRemoteDoesNotReviveIt() {
        val alive = item("a", 10)
        val tomb = TodoMerge.tombstoneLocal(alive, 20)
        assertTrue(tomb.deleted)
        assertEquals(20L, tomb.updatedAtMs)
        assertTrue(TodoMerge.visibleTodos(listOf(tomb)).isEmpty())
        assertEquals(listOf("a"), TodoMerge.visibleTodos(listOf(alive, tomb)).map { it.id })

        // 远端较旧的非删除版本不能复活墓碑
        val merged = TodoMerge.merge(mapOf("a" to tomb), listOf(alive))
        assertTrue(merged["a"]!!.deleted)

        // 远端更新的同 id 非删除版本以 LWW 为准（例如另一端重建）
        val revived = TodoMerge.merge(mapOf("a" to tomb), listOf(item("a", 30, title = "远端更新")))
        assertFalse(revived["a"]!!.deleted)
    }

    @Test
    fun applyPushResults_staleReplacesLocal_appliedOnlyUpdatesServerMeta() {
        val local = mapOf(
            "a" to item("a", 100, title = "本地最新"),
            "b" to item("b", 100, title = "本地b"),
        )
        val results = listOf(
            PushResult("op-1", PushResult.STATUS_STALE, item("a", 200, title = "服务端最新", seq = 9)),
            PushResult(
                "op-2",
                PushResult.STATUS_APPLIED,
                item("b", 100, title = "本地b", seq = 10).copy(updatedByDeviceId = "dev-x"),
            ),
        )
        val out = TodoMerge.applyPushResults(local, results)
        assertEquals("服务端最新", out["a"]!!.title)
        assertEquals(200L, out["a"]!!.updatedAtMs)
        assertEquals("本地b", out["b"]!!.title)
        assertEquals(10L, out["b"]!!.serverSeq)
        assertEquals("dev-x", out["b"]!!.updatedByDeviceId)
    }

    @Test
    fun visibleTodos_filtersTombstones_andSortsIncompleteFirstThenNewest() {
        val list = listOf(
            item("done-old", 10, completed = true).copy(createdAt = 1),
            item("open-old", 10).copy(createdAt = 2),
            item("open-new", 10).copy(createdAt = 3),
            item("gone", 10, deleted = true).copy(createdAt = 4),
        )
        val visible = TodoMerge.visibleTodos(list)
        assertEquals(listOf("open-new", "open-old", "done-old"), visible.map { it.id })
    }

    @Test
    fun localMutations_validateTitle_createToggleTombstone() {
        assertNotNull(TodoMerge.validateTitle("   "))
        assertNotNull(TodoMerge.validateTitle("x".repeat(501)))
        assertNotNull(TodoMerge.validateTitle("a\u0000b"))
        assertNull(TodoMerge.validateTitle("  ok  "))

        val created = TodoMerge.newLocal("  买牛奶  ", 1000L, "android-1")!!
        assertEquals("买牛奶", created.title)
        assertFalse(created.completed)
        assertEquals(1000L, created.createdAt)
        assertEquals(1000L, created.updatedAtMs)
        assertNull(TodoMerge.newLocal("   ", 1000L, "x"))

        val done = TodoMerge.toggleLocal(created, 2000L)
        assertTrue(done.completed)
        assertEquals(2000L, done.completedAt)
        assertEquals(2000L, done.updatedAtMs)

        val undone = TodoMerge.toggleLocal(done, 3000L)
        assertFalse(undone.completed)
        assertNull(undone.completedAt)

        val removed = TodoMerge.tombstoneLocal(created, 4000L)
        assertTrue(removed.deleted)
        assertEquals(4000L, removed.updatedAtMs)
    }

    @Test
    fun syncPlanner_batchesClockSkewAndCursor() {
        val ops = (1..45).map { PushOp("op-$it", item("t$it", 1)) }
        val batches = SyncPlanner.batches(ops)
        assertEquals(listOf(20, 20, 5), batches.map { it.size })
        assertEquals("op-1", batches[0][0].opId)
        assertEquals("op-45", batches[2][4].opId)

        assertFalse(SyncPlanner.shouldWarnClockSkew(1_000_000L, 1_000_000L + 4 * 60 * 1000L))
        assertTrue(SyncPlanner.shouldWarnClockSkew(1_000_000L, 1_000_000L + 6 * 60 * 1000L))
        assertTrue(SyncPlanner.shouldWarnClockSkew(1_000_000L + 6 * 60 * 1000L, 1_000_000L))
        assertEquals(12L, SyncPlanner.nextCursor(12L, 5L))
        assertEquals(20L, SyncPlanner.nextCursor(12L, 20L))
    }
}