package com.maltese.pet.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Paint
import android.os.Bundle
import android.view.View
import android.widget.RemoteViews
import java.util.concurrent.atomic.AtomicLong
import androidx.core.content.ContextCompat
import com.maltese.pet.MainActivity
import com.maltese.pet.R
import com.maltese.pet.sync.SyncJson
import com.maltese.pet.sync.TodoItem

/**
 * Maltese 待办桌面小组件：
 * - AndroidManifest `exported="true"` + 显式 `APPWIDGET_UPDATE` filter + `todo_widget_info.xml` meta-data；
 * - `onUpdate`/`onAppWidgetOptionsChanged` **只读本地 SharedPreferences 缓存渲染，绝不联网**；
 * - 小狗头部 + 计数胶囊 + 固定 5 行静态插槽 + 底部同步状态/「还有 N 条」 + 互斥空态（永不重叠）；
 * - 每个 PendingIntent 使用独立的 requestCode（`appWidgetId * 16 + purpose`）+ `FLAG_UPDATE_CURRENT | FLAG_IMMUTABLE`；
 * - 小组件缓存只存展示字段（JSON），绝不写 token / endpoint IP / 异常堆栈。
 */
class TodoWidgetProvider : AppWidgetProvider() {

    override fun onReceive(context: Context, intent: Intent) {
        // S7 安全收敛：只放行系统小组件生命周期广播与自身受控刷新广播，其它外部伪造 action 直接忽略；
        // 数据一律只读 SharedPreferences 缓存，不读取外部 intent 携带的内容 extras。
        when (intent.action) {
            AppWidgetManager.ACTION_APPWIDGET_UPDATE,
            AppWidgetManager.ACTION_APPWIDGET_ENABLED,
            AppWidgetManager.ACTION_APPWIDGET_DISABLED,
            AppWidgetManager.ACTION_APPWIDGET_DELETED,
            -> super.onReceive(context, intent)
            ACTION_WIDGET_REFRESH -> {
                val now = System.currentTimeMillis()
                val previous = lastRefreshAtMs.get()
                if (now - previous >= REFRESH_THROTTLE_MS && lastRefreshAtMs.compareAndSet(previous, now)) {
                    updateAll(context)
                }
            }
            else -> Unit
        }
    }

    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        updateWidgets(context, appWidgetManager, appWidgetIds)
    }

    override fun onAppWidgetOptionsChanged(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetId: Int,
        newOptions: Bundle,
    ) {
        super.onAppWidgetOptionsChanged(context, appWidgetManager, appWidgetId, newOptions)
        updateWidgets(context, appWidgetManager, intArrayOf(appWidgetId))
    }

    override fun onEnabled(context: Context) {
        super.onEnabled(context)
        updateAll(context)
    }

    companion object {
        const val PREFS_WIDGET = "maltese_widget_cache"
        const val ACTION_WIDGET_REFRESH = "com.maltese.pet.action.WIDGET_REFRESH"
        private const val REFRESH_THROTTLE_MS = 1_500L
        private val lastRefreshAtMs = AtomicLong(0L)
        private const val KEY_WIDGET_CACHE_JSON = "widget_cache_json"

        private val ROW_IDS = intArrayOf(
            R.id.widget_row_0,
            R.id.widget_row_1,
            R.id.widget_row_2,
            R.id.widget_row_3,
            R.id.widget_row_4,
        )
        private val CHECK_IDS = intArrayOf(
            R.id.widget_check_0,
            R.id.widget_check_1,
            R.id.widget_check_2,
            R.id.widget_check_3,
            R.id.widget_check_4,
        )
        private val ITEM_TEXT_IDS = intArrayOf(
            R.id.widget_item_0,
            R.id.widget_item_1,
            R.id.widget_item_2,
            R.id.widget_item_3,
            R.id.widget_item_4,
        )

        private fun prefs(context: Context) =
            context.applicationContext.getSharedPreferences(PREFS_WIDGET, Context.MODE_PRIVATE)

        /** 把当前未完成待办（聚焦待办展示）与同步状态写入小组件缓存并立即重绘所有已绑定实例。 */
        fun publish(
            context: Context,
            visibleTodos: List<TodoItem>,
            status: com.maltese.pet.sync.SyncStatus,
            lastSyncAtMs: Long? = null,
        ) {
            val activeTodos = visibleTodos.filter { !it.deleted && !it.completed }
            val activeCount = activeTodos.size
            val cache = WidgetCache(
                items = activeTodos.take(WidgetSlotModel.MAX_CACHED_ITEMS)
                    .map { WidgetItemSnapshot(it.id, it.title, it.completed) },
                activeCount = activeCount,
                statusText = WidgetSlotModel.statusText(status, lastSyncAtMs),
                lastSuccessAtMs = lastSyncAtMs,
            )
            writeCache(context, cache)
        }

        fun writeCache(context: Context, cache: WidgetCache) {
            val json = SyncJson.encodeToString(WidgetCache.serializer(), cache)
            prefs(context).edit().putString(KEY_WIDGET_CACHE_JSON, json).apply()
            updateAll(context)
        }

        private fun readCache(context: Context): WidgetCache {
            val raw = prefs(context).getString(KEY_WIDGET_CACHE_JSON, null) ?: return WidgetCache(statusText = "仅保存在本机")
            return runCatching { SyncJson.decodeFromString(WidgetCache.serializer(), raw) }
                .getOrDefault(WidgetCache(statusText = "仅保存在本机"))
        }

        /** 当前桌面已绑定的小组件实例数（UI 在 ON_RESUME 时查询显示）。 */
        fun boundInstanceCount(context: Context): Int {
            val appContext = context.applicationContext
            val manager = AppWidgetManager.getInstance(appContext) ?: return 0
            val component = ComponentName(appContext, TodoWidgetProvider::class.java)
            return runCatching { manager.getAppWidgetIds(component).size }.getOrDefault(0)
        }

        fun updateAll(context: Context) {
            val appContext = context.applicationContext
            val manager = AppWidgetManager.getInstance(appContext) ?: return
            val component = ComponentName(appContext, TodoWidgetProvider::class.java)
            val ids = runCatching { manager.getAppWidgetIds(component) }.getOrDefault(IntArray(0))
            if (ids.isNotEmpty()) updateWidgets(appContext, manager, ids)
        }

        private fun updateWidgets(context: Context, manager: AppWidgetManager, ids: IntArray) {
            val cache = readCache(context)
            for (id in ids) {
                val views = buildRemoteViews(context, id, cache, visibleRowCountFor(manager, id))
                manager.updateAppWidget(id, views)
            }
        }

        private fun visibleRowCountFor(manager: AppWidgetManager, appWidgetId: Int): Int = runCatching {
            val options = manager.getAppWidgetOptions(appWidgetId)
            val heightDp = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 0)
            WidgetSlotModel.visibleRowCountForHeightDp(heightDp)
        }.getOrDefault(WidgetSlotModel.MAX_SLOTS)

        internal fun buildRemoteViews(
            context: Context,
            appWidgetId: Int,
            cache: WidgetCache,
            visibleRowCount: Int,
        ): RemoteViews {
            val views = RemoteViews(context.packageName, R.layout.widget_todo)
            val plan = WidgetSlotModel.planFor(cache, visibleRowCount)

            // 头部：小狗图标（assets/pets/avatars/duo.png -> ic_widget_dog）+ 标题 + 计数胶囊
            views.setImageViewResource(R.id.widget_dog_icon, R.drawable.ic_widget_dog)
            views.setTextViewText(R.id.widget_title, context.getString(R.string.widget_title))
            val countText = if (plan.allDone) {
                context.getString(R.string.widget_all_done)
            } else {
                context.getString(R.string.widget_count_format, plan.countTextFormatArg)
            }
            views.setTextViewText(R.id.widget_count, countText)
            views.setTextViewText(R.id.widget_status, plan.statusText.ifBlank { context.getString(R.string.widget_status_local) })

            val normalColor = ContextCompat.getColor(context, R.color.maltese_text)
            val doneColor = ContextCompat.getColor(context, R.color.maltese_muted)

            for (i in 0 until WidgetSlotModel.MAX_SLOTS) {
                val slot = plan.rows[i]
                val visible = plan.rowVisible[i]
                views.setViewVisibility(ROW_IDS[i], if (visible) View.VISIBLE else View.GONE)
                views.setTextViewText(ITEM_TEXT_IDS[i], if (visible) slot.title else "")
                views.setImageViewResource(
                    CHECK_IDS[i],
                    if (slot.completed) R.drawable.ic_widget_check_on else R.drawable.ic_widget_check_off,
                )
                val flags = if (slot.completed) Paint.ANTI_ALIAS_FLAG or Paint.STRIKE_THRU_TEXT_FLAG else Paint.ANTI_ALIAS_FLAG
                views.setInt(ITEM_TEXT_IDS[i], "setPaintFlags", flags)
                views.setTextColor(ITEM_TEXT_IDS[i], if (slot.completed) doneColor else normalColor)

                if (visible) {
                    views.setOnClickPendingIntent(
                        ROW_IDS[i],
                        buildOpenAppPendingIntent(
                            context = context,
                            appWidgetId = appWidgetId,
                            requestCode = WidgetSlotModel.rowRequestCode(appWidgetId, i),
                            todoId = slot.itemId,
                            focusAdd = false,
                        ),
                    )
                }
            }

            // 空态与 5 行容器互斥显示，绝不同屏重叠
            views.setViewVisibility(R.id.widget_rows_container, if (plan.showEmpty) View.GONE else View.VISIBLE)
            views.setViewVisibility(R.id.widget_empty, if (plan.showEmpty) View.VISIBLE else View.GONE)

            if (plan.moreText != null) {
                views.setViewVisibility(R.id.widget_more, View.VISIBLE)
                views.setTextViewText(R.id.widget_more, plan.moreText)
                views.setOnClickPendingIntent(
                    R.id.widget_more,
                    buildOpenAppPendingIntent(
                        context,
                        appWidgetId,
                        WidgetSlotModel.requestCodeFor(appWidgetId, WidgetSlotModel.PURPOSE_MORE),
                        todoId = null,
                        focusAdd = false,
                    ),
                )
            } else {
                views.setViewVisibility(R.id.widget_more, View.GONE)
            }

            // 打开待办页的 PendingIntent（requestCode 基于 appWidgetId*16+0 独立生成）
            val openPi = buildOpenAppPendingIntent(
                context,
                appWidgetId,
                WidgetSlotModel.requestCodeFor(appWidgetId, WidgetSlotModel.PURPOSE_ROOT),
                todoId = null,
                focusAdd = false,
            )
            // 根布局与头部/状态各 View 都显式设置，兼容部分只响应精确 View click 的 Launcher
            views.setOnClickPendingIntent(R.id.widget_root, openPi)
            views.setOnClickPendingIntent(R.id.widget_dog_icon, openPi)
            views.setOnClickPendingIntent(R.id.widget_title, openPi)
            views.setOnClickPendingIntent(R.id.widget_count, openPi)
            views.setOnClickPendingIntent(R.id.widget_status, openPi)
            if (plan.showEmpty) views.setOnClickPendingIntent(R.id.widget_empty, openPi)

            // 「＋」固定聚焦新增输入框（独立 requestCode 不覆盖根 openPi 的 extras）
            views.setOnClickPendingIntent(
                R.id.widget_add,
                buildOpenAppPendingIntent(
                    context,
                    appWidgetId,
                    WidgetSlotModel.requestCodeFor(appWidgetId, WidgetSlotModel.PURPOSE_ADD),
                    todoId = null,
                    focusAdd = true,
                ),
            )
            views.setOnClickPendingIntent(R.id.widget_refresh, buildRefreshPendingIntent(context, appWidgetId))

            return views
        }

        private fun buildRefreshPendingIntent(context: Context, appWidgetId: Int): PendingIntent {
            val intent = Intent(context, TodoWidgetProvider::class.java).setAction(ACTION_WIDGET_REFRESH)
            return PendingIntent.getBroadcast(
                context,
                WidgetSlotModel.requestCodeFor(appWidgetId, WidgetSlotModel.PURPOSE_REFRESH),
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }

        private fun buildOpenAppPendingIntent(
            context: Context,
            appWidgetId: Int,
            requestCode: Int,
            todoId: String?,
            focusAdd: Boolean,
        ): PendingIntent {
            val intent = Intent(context, MainActivity::class.java).apply {
                putExtra(WidgetSlotModel.EXTRA_OPEN_TAB, WidgetSlotModel.TAB_TODO)
                putExtra(WidgetSlotModel.EXTRA_WIDGET_ID, appWidgetId)
                if (todoId != null) putExtra(WidgetSlotModel.EXTRA_TODO_ID, todoId)
                if (focusAdd) putExtra(WidgetSlotModel.EXTRA_FOCUS_ADD, true)
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            return PendingIntent.getActivity(
                context,
                requestCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }
    }
}
