package com.maltese.pet

import android.app.Application
import com.maltese.pet.chat.ChatSessionStore
import com.maltese.pet.data.TodoRepository
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob

class MalteseApplication : Application() {

    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    /**
     * 路线 A 聊天会话：纯内存单例（进程存活期共享，切 Tab 不丢；进程退出即全部消失，零落库）。
     * 令牌通过 `TodoRepository` 读取 Keystore 解密结果，401 时复用其单飞 refresh。
     */
    val chatSessionStore: ChatSessionStore by lazy {
        val repo = TodoRepository.getInstance(this)
        ChatSessionStore(
            scope = appScope,
            baseUrlProvider = { repo.currentEndpointOrDefault() },
            tokenProvider = { repo.currentDeviceTokenOrNull() },
            refreshTokenHandler = { failedToken -> repo.refreshTokenForChat(failedToken) },
        )
    }

    override fun onCreate() {
        super.onCreate()
        // NEW-2：只触发仓库异步加载；周期同步任务统一在 loadFromDisk 完成后再 ensureScheduled，
        // 绝不在 DataStore 尚未读出 syncEndpoint 时提前调用 ensureScheduled（否则读到空地址漏登记）。
        TodoRepository.getInstance(this)
    }
}
