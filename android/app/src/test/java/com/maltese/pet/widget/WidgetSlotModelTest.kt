package com.maltese.pet.widget

import com.maltese.pet.sync.SyncStatus
import com.maltese.pet.ui.MainTab
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WidgetSlotModelTest {

    private fun snap(id: String, title: String = "title-$id", done: Boolean = false) =
        WidgetItemSnapshot(id = id, title = title, completed = done)

    @Test
    fun fiveSlotPlanShowsActiveRowsAndEmptyStateCorrectly() {
        // 场景 1：activeCount = 0（全部完成 / 无待办）→ 空态显示，5 行插槽全部隐藏，计数胶囊传 0，不显示「还有 N 条」
        val emptyPlan = WidgetSlotModel.planFor(
            WidgetCache(items = emptyList(), activeCount = 0, statusText = "全部完成"),
            visibleRowCount = 5,
        )
        assertTrue(emptyPlan.showEmpty)
        assertTrue(emptyPlan.allDone)
        assertEquals(0, emptyPlan.countTextFormatArg)
        assertEquals(listOf(false, false, false, false, false), emptyPlan.rowVisible)
        assertNull(emptyPlan.moreText)

        // 即使缓存 items 里还残留已完成快照，activeCount=0 时也必须统一走空态，不能混显
        val doneCachePlan = WidgetSlotModel.planFor(
            WidgetCache(items = listOf(snap("d1", done = true)), activeCount = 0),
        )
        assertTrue(doneCachePlan.showEmpty)
        assertTrue(doneCachePlan.rowVisible.none { it })

        // 场景 2：activeCount = 10，缓存 10 条，可视行高为满 5 行 → 显示前 5 行 + 「还有 5 条」
        val items10 = (1..10).map { snap("t$it", title = "待办$it") }
        val plan5 = WidgetSlotModel.planFor(
            WidgetCache(items = items10, activeCount = 10, statusText = "已同步 14:30"),
            visibleRowCount = 5,
        )
        assertFalse(plan5.showEmpty)
        assertFalse(plan5.allDone)
        assertEquals(10, plan5.countTextFormatArg)
        assertEquals(5, plan5.rowVisible.count { it })
        assertEquals("t1", plan5.rows[0].itemId)
        assertEquals("t5", plan5.rows[4].itemId)
        assertEquals("还有 5 条", plan5.moreText)
        assertEquals("已同步 14:30", plan5.statusText)

        // 场景 3：activeCount = 10 但小组件高度较小只够显示 3 行（4×2 默认高度常见情况）
        val plan3 = WidgetSlotModel.planFor(
            WidgetCache(items = items10, activeCount = 10),
            visibleRowCount = 3,
        )
        assertEquals(3, plan3.rowVisible.count { it })
        assertEquals("还有 7 条", plan3.moreText)

        // 场景 4：activeCount 少于 5 → 剩余插槽全部 isEmpty，不显示「还有」
        val plan2 = WidgetSlotModel.planFor(
            WidgetCache(items = listOf(snap("a"), snap("b")), activeCount = 2),
            visibleRowCount = 5,
        )
        assertEquals(2, plan2.rowVisible.count { it })
        assertTrue(plan2.rows[2].isEmpty)
        assertNull(plan2.moreText)

        // 动态可视行数计算范围：最低 >=1，最高 <=5
        assertEquals(1, WidgetSlotModel.visibleRowCountForHeightDp(40))
        assertTrue(WidgetSlotModel.visibleRowCountForHeightDp(500) <= 5)
    }

    @Test
    fun requestCodesAreUniqueAcrossWidgetIdsAndPurposes() {
        val seen = HashSet<Int>()
        for (widgetId in 1..100) {
            val codes = mutableListOf(
                WidgetSlotModel.requestCodeFor(widgetId, WidgetSlotModel.PURPOSE_ROOT),
                WidgetSlotModel.requestCodeFor(widgetId, WidgetSlotModel.PURPOSE_ADD),
                WidgetSlotModel.requestCodeFor(widgetId, WidgetSlotModel.PURPOSE_MORE),
            )
            for (slot in 0 until WidgetSlotModel.MAX_SLOTS) {
                codes.add(WidgetSlotModel.rowRequestCode(widgetId, slot))
            }
            // 单个小组件内根/添加/更多/5 行 共 8 个 PendingIntent requestCode 两两不同
            assertEquals("requestCodes must be distinct within widget $widgetId", 8, codes.toSet().size)
            for (c in codes) {
                assertTrue("requestCode collision at $c for widget $widgetId", seen.add(c))
            }
        }
    }

    @Test
    fun pinEvaluationNeverClaimsSuccessWithoutActualNewInstance() {
        // 用户取消弹窗：requestPinAppWidget 返回 false → requestAccepted=false → RequestNotAccepted（绝不 Added）
        assertEquals(
            PinEvaluation.RequestNotAccepted,
            WidgetSlotModel.evaluatePinOutcome(beforeIds = listOf(1), afterIds = listOf(1), requestAccepted = false),
        )
        // 返回 true 但 3 秒时用户还没确认（0 新增）：PendingUserConfirmation
        assertEquals(
            PinEvaluation.PendingUserConfirmation,
            WidgetSlotModel.evaluatePinOutcome(listOf(1), listOf(1), requestAccepted = true, finalCheck = false),
        )
        // 返回 true 但 10 秒复检仍 0 新增（用户取消了系统弹窗）：NotAddedAfterCheck，绝不报「已添加」
        assertEquals(
            PinEvaluation.NotAddedAfterCheck,
            WidgetSlotModel.evaluatePinOutcome(listOf(1, 2), listOf(1, 2), requestAccepted = true, finalCheck = true),
        )
        // 确实新增了实例 3：Added(listOf(3))，即使 requestAccepted 字段未及时回传也如实报告差集
        assertEquals(
            PinEvaluation.Added(listOf(3)),
            WidgetSlotModel.evaluatePinOutcome(listOf(1, 2), listOf(1, 2, 3), requestAccepted = null, finalCheck = false),
        )

        // WidgetPinHelper 纯函数差集计算
        assertEquals(listOf(9, 10), WidgetPinHelper.addedInstanceIds(intArrayOf(1, 2), intArrayOf(1, 9, 2, 10)))
        assertTrue(WidgetPinHelper.addedInstanceIds(intArrayOf(1), intArrayOf(1)).isEmpty())
    }

    @Test
    fun deepLinkTabMappingAndActiveCountAreConsistent() {
        assertEquals(MainTab.Todo, MainTab.fromWidgetTab("todo"))
        assertEquals(MainTab.Chat, MainTab.fromWidgetTab("chat"))
        assertEquals(MainTab.Plugins, MainTab.fromWidgetTab("plugins"))
        assertEquals(MainTab.Me, MainTab.fromWidgetTab("settings"))
        assertNull(MainTab.fromWidgetTab("unknown"))
        assertNull(MainTab.fromWidgetTab(null))

        val todos = listOf(
            com.maltese.pet.sync.TodoItem(id = "1", title = "a", completed = false, deleted = false),
            com.maltese.pet.sync.TodoItem(id = "2", title = "b", completed = true, deleted = false),
            com.maltese.pet.sync.TodoItem(id = "3", title = "c", completed = false, deleted = true),
        )
        assertEquals(1, WidgetSlotModel.activeCountOf(todos))

        val st = WidgetSlotModel.statusText(SyncStatus.NeedsLogin, null, nowMs = 1000L)
        assertTrue(st.isNotBlank())
    }
}
