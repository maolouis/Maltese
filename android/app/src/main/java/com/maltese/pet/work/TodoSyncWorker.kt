package com.maltese.pet.work

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.maltese.pet.data.TodoRepository
import com.maltese.pet.widget.TodoWidgetProvider
import java.util.concurrent.TimeUnit

/**
 * WorkManager 周期同步（30 分钟周期，仅在有网络时运行；不常驻前台服务、不保活 WebSocket）。
 * - `syncNowAwait` 内部先 `awaitLoaded()` 等 DataStore 磁盘读盘完成（NEW-2，杜绝空内存覆盖磁盘）；
 * - 无论本轮成功还是失败，`finally` 都把最新本地缓存状态推到桌面小组件（S7 实时刷新兜底）；
 * - 429/503 `sync_disabled`/401 等业务不可重试错误在仓库层返回 `success()` 并由 `cooldownUntilMs` 冷却；
 *   网络/可重试 5xx 返回 `retry()` 触发 WorkManager `EXPONENTIAL`（10s 起）退避（QA D4 文档与实现一致）。
 */
class TodoSyncWorker(appContext: Context, params: WorkerParameters) : CoroutineWorker(appContext, params) {
    override suspend fun doWork(): Result {
        val repo = TodoRepository.getInstance(applicationContext)
        return try {
            val ok = repo.syncNowAwait()
            if (ok) Result.success() else Result.retry()
        } catch (_: Exception) {
            Result.retry()
        } finally {
            runCatching {
                val st = repo.state.value
                TodoWidgetProvider.publish(
                    context = applicationContext,
                    visibleTodos = st.todos,
                    status = st.syncStatus,
                    lastSyncAtMs = st.lastSyncAtMs,
                )
            }
        }
    }
}

object SyncScheduler {
    const val UNIQUE_WORK_NAME = "maltese-todo-sync-periodic"
    const val INTERVAL_MINUTES = 30L

    /**
     * 仅当同步服务地址已配置时登记周期任务；未配置时保持纯本地离线模式。
     * 使用 `ExistingPeriodicWorkPolicy.UPDATE`（WorkManager 2.9.1 支持）确保网络约束与退避参数更新即时生效（NEW-2）。
     * 注意：必须在 `TodoRepository.loadFromDisk()` 完成后（或用户保存端点后）调用，避免冷启动读到未加载的空地址。
     */
    fun ensureScheduled(context: Context) {
        if (!TodoRepository.getInstance(context).isSyncConfigured()) return
        val request = PeriodicWorkRequestBuilder<TodoSyncWorker>(INTERVAL_MINUTES, TimeUnit.MINUTES)
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            UNIQUE_WORK_NAME,
            ExistingPeriodicWorkPolicy.UPDATE,
            request,
        )
    }

    fun cancel(context: Context) {
        WorkManager.getInstance(context).cancelUniqueWork(UNIQUE_WORK_NAME)
    }
}
