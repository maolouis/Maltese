package com.maltese.pet.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.widget.RemoteViews
import com.maltese.pet.MainActivity
import com.maltese.pet.R

/**
 * 桌面小组件占位实现：显示「待完成 N 条」与同步状态，点击打开主界面。
 * 后续迭代（S10）会在此加入 ViewFlipper 关键帧动画（待机/开心两态）与静态兜底；
 * 当前仅使用 RemoteViews 支持的 LinearLayout + TextView，不常驻任何后台服务。
 */
class TodoWidgetProvider : AppWidgetProvider() {

    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        for (appWidgetId in appWidgetIds) {
            updateWidget(context, appWidgetManager, appWidgetId)
        }
    }

    companion object {
        private const val PREFS_NAME = "maltese_widget_cache"
        private const val KEY_ACTIVE_COUNT = "active_count"
        private const val KEY_SYNC_STATUS = "sync_status"

        /** 由仓库在数据/同步状态变化后调用：写缓存并刷新所有已放置的小组件。 */
        fun writeCache(context: Context, activeCount: Int, syncStatusText: String) {
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putInt(KEY_ACTIVE_COUNT, activeCount)
                .putString(KEY_SYNC_STATUS, syncStatusText)
                .apply()
            val manager = AppWidgetManager.getInstance(context)
            val ids = manager.getAppWidgetIds(ComponentName(context, TodoWidgetProvider::class.java))
            for (id in ids) updateWidget(context, manager, id)
        }

        private fun updateWidget(context: Context, manager: AppWidgetManager, appWidgetId: Int) {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val activeCount = prefs.getInt(KEY_ACTIVE_COUNT, 0)
            val statusText = prefs.getString(KEY_SYNC_STATUS, null)
                ?: context.getString(R.string.widget_status_default)
            val views = RemoteViews(context.packageName, R.layout.widget_todo)
            views.setTextViewText(R.id.widget_count, context.getString(R.string.widget_count_format, activeCount))
            views.setTextViewText(R.id.widget_status, statusText)
            val intent = Intent(context, MainActivity::class.java)
            val pendingIntent = PendingIntent.getActivity(
                context,
                0,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            views.setOnClickPendingIntent(R.id.widget_root, pendingIntent)
            manager.updateAppWidget(appWidgetId, views)
        }
    }
}