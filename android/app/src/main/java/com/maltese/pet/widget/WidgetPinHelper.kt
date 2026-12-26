package com.maltese.pet.widget

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.os.Build

sealed interface PinWidgetResult {
    /** 系统已弹出「添加小组件到桌面」确认框，用户需在桌面确认。 */
    data object Requested : PinWidgetResult
    /** 启动器不支持 requestPinAppWidget（isRequestPinAppWidgetSupported=false 或 API < 26）。 */
    data object Unsupported : PinWidgetResult
    /** 调用抛异常或返回 false。 */
    data class Failed(val reason: String) : PinWidgetResult
}

object WidgetPinHelper {
    /**
     * 请求将小组件固定到桌面（API 26+，且 launcher isRequestPinAppWidgetSupported）。
     * 若 launcher 不支持或抛异常，返回 Unsupported/Failed，由 UI 弹出「长按桌面 → 小组件 → 找到 Maltese」手动引导。
     */
    fun requestPinToHome(context: Context): PinWidgetResult {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return PinWidgetResult.Unsupported
        val manager = context.getSystemService(AppWidgetManager::class.java) ?: return PinWidgetResult.Unsupported
        return try {
            if (!manager.isRequestPinAppWidgetSupported) return PinWidgetResult.Unsupported
            val provider = ComponentName(context, TodoWidgetProvider::class.java)
            val accepted = manager.requestPinAppWidget(provider, null, null)
            if (accepted) PinWidgetResult.Requested else PinWidgetResult.Failed("桌面启动器未接受添加请求")
        } catch (e: Exception) {
            PinWidgetResult.Failed(e.message ?: e.javaClass.simpleName)
        }
    }

    /** 纯函数：通过 Pin 前后实例 ID 差集判断新增实例数（单测可测）。 */
    fun addedInstanceIds(beforeIds: IntArray, afterIds: IntArray): List<Int> {
        val before = beforeIds.toSet()
        return afterIds.filter { it !in before }.distinct()
    }

    fun boundInstanceCount(context: Context): Int = TodoWidgetProvider.boundInstanceCount(context)

    const val MANUAL_GUIDE_SHORT = "手动添加：长按桌面空白处 → 小组件/小工具 → 找到「Maltese 待办」→ 拖到桌面"

    const val MANUAL_GUIDE_FULL =
        "当前桌面未直接完成一键添加（或启动器不支持一键固定小组件），请按以下步骤手动添加：\n\n" +
            "1. 回到手机桌面，长按空白处（部分手机双指捏合屏幕）进入桌面编辑模式；\n" +
            "2. 点击「小组件」（部分手机称为「小工具」或 Widgets）；\n" +
            "3. 在列表中找到「Maltese 待办」（带线条小狗预览图），长按小组件拖到桌面；\n" +
            "4. 松手后可拖动边角调整大小（推荐横向 4 格、高度 2 格，拉高可完整显示 5 行）。\n\n" +
            "提示：小组件展示本机缓存的未完成待办（最多显示 5 行）与待完成数量，点击可直接打开待办页。"
}
