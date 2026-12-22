package com.maltese.pet

import android.app.Application
import com.maltese.pet.data.TodoRepository
import com.maltese.pet.work.SyncScheduler

class MalteseApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        // 提前初始化仓库（加载本机 DataStore 缓存并刷新小组件）
        TodoRepository.getInstance(this)
        // 仅当已配置同步服务地址时才登记 WorkManager 周期同步
        SyncScheduler.ensureScheduled(this)
    }
}