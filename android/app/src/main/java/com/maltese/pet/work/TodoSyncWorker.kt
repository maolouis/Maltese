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
import java.util.concurrent.TimeUnit

/** WorkManager 周期同步（30 分钟，仅在有网络时运行）；不常驻前台服务、不保活 WebSocket。 */
class TodoSyncWorker(appContext: Context, params: WorkerParameters) : CoroutineWorker(appContext, params) {
    override suspend fun doWork(): Result {
        val ok = TodoRepository.getInstance(applicationContext).syncNowAwait()
        return if (ok) Result.success() else Result.retry()
    }
}

object SyncScheduler {
    const val UNIQUE_WORK_NAME = "maltese-todo-sync-periodic"
    const val INTERVAL_MINUTES = 30L

    /** 仅当同步服务地址已配置时登记周期任务；未配置时保持纯本地离线模式。 */
    fun ensureScheduled(context: Context) {
        if (!TodoRepository.getInstance(context).isSyncConfigured()) return
        val request = PeriodicWorkRequestBuilder<TodoSyncWorker>(INTERVAL_MINUTES, TimeUnit.MINUTES)
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            UNIQUE_WORK_NAME,
            ExistingPeriodicWorkPolicy.KEEP,
            request,
        )
    }

    fun cancel(context: Context) {
        WorkManager.getInstance(context).cancelUniqueWork(UNIQUE_WORK_NAME)
    }
}