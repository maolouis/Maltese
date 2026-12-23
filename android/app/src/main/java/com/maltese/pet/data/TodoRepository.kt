package com.maltese.pet.data

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import com.maltese.pet.BuildConfig
import com.maltese.pet.auth.StoredSession
import com.maltese.pet.auth.TokenVault
import com.maltese.pet.sync.AuthApi
import com.maltese.pet.sync.AuthValidator
import com.maltese.pet.sync.EndpointCheck
import com.maltese.pet.sync.EndpointPolicy
import com.maltese.pet.sync.HttpAuthApi
import com.maltese.pet.sync.HttpSyncApi
import com.maltese.pet.sync.MobileManifest
import com.maltese.pet.sync.MobileManifestEntry
import com.maltese.pet.sync.PushOp
import com.maltese.pet.sync.SyncApi
import com.maltese.pet.sync.SyncApiException
import com.maltese.pet.sync.SyncEngine
import com.maltese.pet.sync.SyncJson
import com.maltese.pet.sync.SyncLimits
import com.maltese.pet.sync.SyncPlanner
import com.maltese.pet.sync.SyncStatus
import com.maltese.pet.sync.TodoItem
import com.maltese.pet.sync.TodoMerge
import com.maltese.pet.widget.TodoWidgetProvider
import com.maltese.pet.work.SyncScheduler
import java.util.UUID
import java.util.concurrent.Executors
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString

private val Context.todoDataStore: DataStore<Preferences> by preferencesDataStore(name = "maltese_todo_store")

/** 主界面订阅的不可变 UI 状态（绝不包含密码、device_token 或 refresh_token）。 */
data class TodoUiState(
    val loaded: Boolean = false,
    /** 仅活跃项（已过滤墓碑，未完成在前）。 */
    val todos: List<TodoItem> = emptyList(),
    val syncEndpoint: String = BuildConfig.DEFAULT_SYNC_BASE_URL,
    val syncStatus: SyncStatus = SyncStatus.NotConfigured,
    val lastSyncAtMs: Long? = null,
    val manifestEntries: List<MobileManifestEntry> = emptyList(),
    val enabledPluginIds: Set<String> = emptySet(),
    // 账号与登录状态
    val isLoggedIn: Boolean = false,
    val accountId: String? = null,
    val deviceId: String? = null,
    val authBusy: Boolean = false,
    val needsLoginLocked: Boolean = false,
    val cooldownUntilMs: Long = 0L,
    // 异常/提示交互
    val cloudClearConfirmRequired: Boolean = false,
    val guestImportPromptCount: Int = 0,
    val quarantinedCount: Int = 0,
    val widgetGuideDismissed: Boolean = false,
)

@Serializable
private data class NamespaceFlags(
    val quarantined: List<PushOp> = emptyList(),
    val hasDoneInitialSnapshot: Boolean = false,
    val cloudClearConfirmRequired: Boolean = false,
    val cloudClearBaseline: Map<String, TodoItem> = emptyMap(),
    val cooldownUntilMs: Long = 0L,
    val needsLoginLocked: Boolean = false,
)

/**
 * 待办与账号仓库：
 * - **Keystore AES-GCM 令牌存储**（`TokenVault`）：明文 token 只存在内存且不落日志，SharedPreferences 仅保存密文；
 * - **未登录不联网**：无 `device_token` 或处于 `needsLoginLocked` 时绝不发同步网络请求；
 * - **账号隔离**：待办、outbox、游标、manifest、`lastSyncAtMs`、flags 全部按命名空间（`account_id` 或 `guest`）分键存储，
 *   切换/登出彻底隔离不串号；登出清除当前账号在本机的命名空间数据；
 * - **同步核心**：委托纯 Kotlin `SyncEngine`（pull 在前 push 在后、只用 `next_seq`、push 绝不改游标、reset 保留 outbox、
 *   cloud_cleared 暂停回填、12KB 分包 + 413/400 二分与单条隔离），每次提交一页/一批与游标同一次 DataStore 事务落盘；
 * - **并发与退避（NEW-2/3/4、QA D4）**：`awaitLoaded()` 防冷启动空内存覆盖；`Mutex` 串行化同步；1s 防抖 + 5s 最小间隔 +
 *   dirty 标记最多补跑 1 轮；429/503/5xx 按 Retry-After 或指数退避写 `cooldownUntilMs`；
 * - **401 单飞刷新**：全局 `Mutex` + 过期 token 比对（其它协程已刷新则直接复用不重复 refresh），先原子保存新 token 再放锁，
 *   原同步最多重试 1 次；refresh 返回 401 进入 `NeedsLogin` 锁定并停止后台自动同步直到用户手动重新登录。
 */
class TodoRepository private constructor(private val appContext: Context) {

    private val dataStore: DataStore<Preferences> = appContext.todoDataStore
    private val tokenVault: TokenVault = TokenVault(appContext)
    private val repoDispatcher = Executors.newSingleThreadExecutor { r ->
        Thread(r, "maltese-todo-repo").apply { isDaemon = true }
    }.asCoroutineDispatcher()
    private val scope = CoroutineScope(SupervisorJob() + repoDispatcher)

    private val _state = MutableStateFlow(TodoUiState(syncEndpoint = BuildConfig.DEFAULT_SYNC_BASE_URL))
    val state: StateFlow<TodoUiState> = _state.asStateFlow()

    /** 当前账号/命名空间对应的同步状态（单一数据源，仅在本仓库单线程调度器上修改）。 */
    private var syncState: SyncEngine.SyncState = SyncEngine.SyncState()
    private var activeNamespace: String = AccountScope.NAMESPACE_GUEST
    private var endpoint: String = BuildConfig.DEFAULT_SYNC_BASE_URL
    private var widgetGuideDismissed: Boolean = false
    private var guestImportPromptCount: Int = 0

    /** 单飞 token 刷新锁（与同步锁分离，避免锁嵌套死锁）。 */
    private val refreshMutex = Mutex()
    /** 同步执行串行锁。 */
    private val syncMutex = Mutex()

    private val loadedDeferred = CompletableDeferred<Unit>()
    private var pendingDebounceJob: Job? = null
    @Volatile private var dirtyDuringSync: Boolean = false
    @Volatile private var lastAutoSyncStartMs: Long = 0L
    @Volatile private var lastManualSyncStartMs: Long = 0L
    @Volatile private var retryBackoffMs: Long = 30_000L

    /** 供测试与外部判断加载是否完成（不阻塞）。 */
    fun isLoaded(): Boolean = loadedDeferred.isCompleted

    /** NEW-2：所有同步/本地变更/登录入口必须先 await 磁盘加载完成，绝不读空内存覆盖磁盘。 */
    suspend fun awaitLoaded() {
        loadedDeferred.await()
    }

    init {
        scope.launch { loadFromDisk() }
    }

    fun isSyncConfigured(): Boolean = _state.value.syncEndpoint.isNotBlank()

    /** QA D5：由 UI 在每次 ON_RESUME 生命周期时调用（不再只在首次 LaunchedEffect）。 */
    fun onForeground() {
        scope.launch {
            awaitLoaded()
            maybeSync(userInitiated = false)
        }
    }

    fun addTodo(rawTitle: String) {
        if (TodoMerge.validateTitle(rawTitle) != null) return
        scope.launch {
            awaitLoaded()
            val now = System.currentTimeMillis()
            val item = TodoMerge.newLocal(rawTitle, now, "android-" + UUID.randomUUID()) ?: return@launch
            applyLocalChangeLocked(item)
        }
    }

    fun toggleTodo(id: String) {
        scope.launch {
            awaitLoaded()
            val current = syncState.allTodos[id] ?: return@launch
            if (current.deleted) return@launch
            applyLocalChangeLocked(TodoMerge.toggleLocal(current, System.currentTimeMillis()))
        }
    }

    /** QA D7：墓碑删除入口（deleted=true、updatedAtMs=now 进 outbox 并触发防抖同步）。 */
    fun deleteTodo(id: String) {
        scope.launch {
            awaitLoaded()
            val current = syncState.allTodos[id] ?: return@launch
            applyLocalChangeLocked(TodoMerge.tombstoneLocal(current, System.currentTimeMillis()))
        }
    }

    /** QA D10：更换端点地址时重置游标、manifest、lastSyncAtMs（并 remove DataStore 旧成功时间键）。 */
    fun updateEndpoint(raw: String): String? {
        return when (val result = EndpointPolicy.normalizeBaseUrl(raw, BuildConfig.ALLOW_CLEARTEXT_LOOPBACK)) {
            is EndpointCheck.Invalid -> result.reason
            is EndpointCheck.Valid -> {
                scope.launch {
                    awaitLoaded()
                    val changed = result.baseUrl != endpoint
                    endpoint = result.baseUrl
                    if (changed) resetSyncCursorState(clearManifest = true)
                    val newStatus = when {
                        endpoint.isBlank() -> SyncStatus.NotConfigured
                        !isSessionPresent() -> SyncStatus.NeedsLogin
                        lastSuccess() != null -> SyncStatus.Synced(lastSuccess()!!)
                        else -> SyncStatus.Idle
                    }
                    syncState = syncState.copy(needsLoginLocked = false)
                    persist()
                    refreshUi(newStatus)
                    if (endpoint.isNotBlank()) SyncScheduler.ensureScheduled(appContext)
                    if (changed) maybeSync(userInitiated = false)
                }
                null
            }
        }
    }

    /** QA D10：清除端点同时清 lastSyncAtMs（UI state + DataStore remove KEY_LAST_SUCCESS）并取消后台任务。 */
    fun clearEndpoint() {
        scope.launch {
            awaitLoaded()
            endpoint = ""
            resetSyncCursorState(clearManifest = true)
            persist()
            refreshUi(SyncStatus.NotConfigured)
            SyncScheduler.cancel(appContext)
        }
    }

    /** 恢复默认内测端点 `http://119.91.31.134:8787`（腾讯云官方同步·内测）。 */
    fun useDefaultEndpoint(): String? = updateEndpoint(BuildConfig.DEFAULT_SYNC_BASE_URL)

    fun setWidgetGuideDismissed(dismissed: Boolean) {
        scope.launch {
            awaitLoaded()
            widgetGuideDismissed = dismissed
            persist()
            refreshUi(_state.value.syncStatus)
        }
    }

    // ------------------------------------------------------------------
    // 账号登录 / 登出 / 令牌刷新
    // ------------------------------------------------------------------

    /** 登录：调用 `/v2/auth/login`（严格 3 字段），成功后 Keystore 加密落盘、切到 account_id 隔离命名空间。 */
    suspend fun login(
        rawAccountId: String,
        password: String,
        deviceName: String,
        rawEndpoint: String? = null,
    ): String? = withContext(repoDispatcher) {
        awaitLoaded()
        if (_state.value.authBusy) return@withContext "正在登录，请稍候"
        val targetEndpointRaw = when {
            !rawEndpoint.isNullOrBlank() -> rawEndpoint
            endpoint.isNotBlank() -> endpoint
            else -> BuildConfig.DEFAULT_SYNC_BASE_URL
        }
        val baseUrl = when (val check = EndpointPolicy.normalizeBaseUrl(targetEndpointRaw, BuildConfig.ALLOW_CLEARTEXT_LOOPBACK)) {
            is EndpointCheck.Invalid -> return@withContext check.reason
            is EndpointCheck.Valid -> check.baseUrl
        }
        AuthValidator.validateAccountId(rawAccountId)?.let { return@withContext it }
        AuthValidator.validatePassword(password)?.let { return@withContext it }
        val cleanDeviceName = deviceName.trim().ifEmpty { AuthValidator.defaultDeviceName() }
        AuthValidator.validateDeviceName(cleanDeviceName)?.let { return@withContext it }

        _state.update { it.copy(authBusy = true) }
        val oldNamespace = activeNamespace
        try {
            val api: AuthApi = HttpAuthApi(baseUrl = baseUrl)
            val resp = api.login(rawAccountId, cleanDeviceName, password)
            val session = StoredSession(
                accountId = AuthValidator.normalizeAccountId(resp.accountId.ifBlank { rawAccountId }),
                deviceId = resp.deviceId,
                deviceToken = resp.deviceToken,
                refreshToken = resp.refreshToken,
                savedAtMs = System.currentTimeMillis(),
            )
            if (!tokenVault.saveSession(session)) {
                return@withContext "设备安全存储写入失败，请重试"
            }

            // 若端点变更同时重置游标（D10）
            if (baseUrl != endpoint) {
                endpoint = baseUrl
                resetSyncCursorState(clearManifest = true)
            }

            // 切到账号隔离命名空间（绝不继承旧账号或匿名空间的 outbox/游标）
            val targetNamespace = AccountScope.namespaceForAccount(session.accountId)
            val prefs = dataStore.data.first()
            val guestTodos = if (oldNamespace == AccountScope.NAMESPACE_GUEST) {
                loadNamespaceData(prefs, AccountScope.NAMESPACE_GUEST).allTodos.values.count { !it.deleted }
            } else {
                countGuestTodos(prefs)
            }
            applyLoadedData(targetNamespace, loadNamespaceData(prefs, targetNamespace))
            syncState = syncState.copy(needsLoginLocked = false, cooldownUntilMs = 0L)

            // 匿名空间有待办且目标账号命名空间原本为空时，交给用户显式确认是否合并（不静默跨空间搬数据）
            val targetVisibleCount = syncState.allTodos.values.count { !it.deleted }
            guestImportPromptCount = if (targetVisibleCount == 0 && guestTodos > 0 && targetNamespace != AccountScope.NAMESPACE_GUEST) {
                guestTodos
            } else {
                0
            }

            persist()
            val status = SyncStatus.Idle
            refreshUi(status)
            SyncScheduler.ensureScheduled(appContext)
            // 后台立即做一次同步（不阻塞 UI 关闭密码输入框）
            scope.launch { performSync(userInitiated = true) }
            null
        } catch (e: SyncApiException) {
            _state.update { it.copy(authBusy = false) }
            when {
                e.code == "accounts_disabled" -> "账号服务暂未开放"
                e.code == "sync_disabled" -> "云端同步暂为维护关闭"
                e.code == "rate_limited" || e.code == "ip_rate_limited" || e.code == "ip_auth_failed" ->
                    e.message ?: "请求过于频繁，请稍后再试"
                e.code == "network_error" -> "网络连接失败，请检查网络后重试"
                else -> e.message ?: "登录失败，请检查账号 ID 与密码"
            }
        } catch (e: Exception) {
            _state.update { it.copy(authBusy = false) }
            "登录失败（${e.javaClass.simpleName}），请稍后重试"
        } finally {
            _state.update { it.copy(authBusy = false) }
        }
    }

    /** 登出：服务端撤销设备（2xx 或 404 device_not_found 均视为成功），清 Keystore 与当前账号本地命名空间，绝不跨账号串数据。 */
    suspend fun logout(): Unit = withContext(repoDispatcher) {
        awaitLoaded()
        val session = tokenVault.readSession()
        if (session != null && endpoint.isNotBlank()) {
            val api = HttpAuthApi(baseUrl = endpoint)
            runCatching { api.revokeDevice(session.deviceId, session.deviceToken) }
        }
        tokenVault.clear()

        val oldNamespace = activeNamespace
        dataStore.edit { prefs ->
            if (oldNamespace != AccountScope.NAMESPACE_GUEST) {
                for (key in AccountScope.allKeysForNamespace(oldNamespace)) {
                    prefs.remove(stringPreferencesKey(key))
                }
            }
            prefs.remove(KEY_ACTIVE_ACCOUNT)
        }

        // 切回本地匿名空间（guest 本身不承载账号会话，若残留 guest outbox 也一并清空匿名空间避免误推）
        dataStore.edit { prefs ->
            for (key in AccountScope.allKeysForNamespace(AccountScope.NAMESPACE_GUEST)) {
                prefs.remove(stringPreferencesKey(key))
            }
        }
        activeNamespace = AccountScope.NAMESPACE_GUEST
        syncState = SyncEngine.SyncState()
        guestImportPromptCount = 0
        persist()
        refreshUi(if (endpoint.isBlank()) SyncStatus.NotConfigured else SyncStatus.Idle)
    }

    /**
     * 401 单飞刷新（供同步与聊天中继共用）：
     * - 进入锁后先看当前保存的 token 是否已被其它协程换过（`tokenVault.currentDeviceToken() != failedToken`），
     *   若已换过直接返回新 token，绝不重复调 `/v1/auth/refresh`（防双 token 互顶与 ip-gate 30 次/分封禁）；
     * - 新 token 先 `TokenVault` 原子落盘再释放 Mutex；
     * - refresh 401 → 清 token 进 `NeedsLogin` 锁定态并停止后台自动同步；
     * - refresh 429 / IP 限流 → 按 `Retry-After` 写冷却，绝不重试风暴。
     */
    suspend fun refreshTokenSingleFlight(failedToken: String): String? = refreshMutex.withLock {
        awaitLoaded()
        val currentToken = tokenVault.currentDeviceToken()
        if (!currentToken.isNullOrBlank() && currentToken != failedToken) {
            return@withLock currentToken
        }
        val session = tokenVault.readSession() ?: return@withLock null
        val base = endpoint.ifBlank { BuildConfig.DEFAULT_SYNC_BASE_URL }
        val api = HttpAuthApi(baseUrl = base)
        try {
            val fresh = api.refresh(session.refreshToken)
            val updated = session.copy(
                deviceToken = fresh.deviceToken,
                refreshToken = fresh.refreshToken ?: session.refreshToken,
                savedAtMs = System.currentTimeMillis(),
            )
            tokenVault.saveSession(updated)
            syncState = syncState.copy(needsLoginLocked = false, cooldownUntilMs = 0L)
            persist()
            refreshUi(SyncStatus.Idle)
            updated.deviceToken
        } catch (e: SyncApiException) {
            if (e.httpStatus == 401 || e.code == "unauthorized") {
                enterNeedsLoginLocked()
                null
            } else if (e.httpStatus == 429 || e.code == "rate_limited" || e.code == "ip_rate_limited" || e.code == "ip_auth_failed") {
                val secs = (e.retryAfterSeconds ?: 60).coerceAtLeast(1)
                syncState = syncState.copy(cooldownUntilMs = System.currentTimeMillis() + secs * 1000L)
                persist()
                refreshUi(SyncStatus.Error("请求过于频繁，请 $secs 秒后重试", secs, "rate_limited"))
                null
            } else {
                null
            }
        }
    }

    /** 供聊天中继获取当前可用的 Bearer token（不触发网络刷新）。 */
    fun currentDeviceTokenOrNull(): String? = tokenVault.currentDeviceToken()

    fun currentEndpointOrDefault(): String = endpoint.ifBlank { BuildConfig.DEFAULT_SYNC_BASE_URL }

    /** 供聊天中继轮询/发送遇到 401 时调用单飞刷新，返回新 token 或 null。 */
    suspend fun refreshTokenForChat(failedToken: String): String? = refreshTokenSingleFlight(failedToken)

    // ------------------------------------------------------------------
    // 云端清空 / 本地数据交互
    // ------------------------------------------------------------------

    /** QA D6 + RESEARCH 3.5.5：二次确认后调 `DELETE /v1/sync/data` 清除云端同步数据。 */
    suspend fun deleteCloudData(alsoClearLocal: Boolean = true): String? = withContext(repoDispatcher) {
        awaitLoaded()
        if (endpoint.isBlank()) return@withContext "请先配置同步服务地址"
        val token = tokenVault.currentDeviceToken()
        if (token.isNullOrBlank()) return@withContext "请先登录后再清除云端数据"

        val api = HttpSyncApi(baseUrl = endpoint, tokenProvider = { tokenVault.currentDeviceToken() })
        try {
            api.deleteAllData()
        } catch (e: SyncApiException) {
            if (e.httpStatus == 401 || e.code == "unauthorized") {
                val fresh = refreshTokenSingleFlight(token)
                if (fresh == null) return@withContext "登录已失效，请重新登录"
                try {
                    api.deleteAllData()
                } catch (e2: SyncApiException) {
                    return@withContext e2.message ?: "清除云端数据失败"
                }
            } else {
                return@withContext e.message ?: "清除云端数据失败"
            }
        }

        // 本机由用户主动确认清空：游标归零（下次拉空的新云端，避免旧游标触发 reset），并按选择清本地镜像。
        // 注意：选择「仅清云端（保留本机）」时必须为保留的本机非墓碑待办重建待上传 outbox（确认前由 cloudClearConfirmRequired 暂停推送），
        // 否则用户在待办页点「重新上传本机修改」时 outbox 为空会什么都传不上云端；cloudClearBaseline 置空使「保持云端为空」也能真正清空本地。
        val newAll = if (alsoClearLocal) emptyMap() else syncState.allTodos
        val nextOutbox: List<PushOp> = if (alsoClearLocal) {
            emptyList()
        } else {
            val keptOps = newAll.values.filter { !it.deleted }.map { PushOp(opId = UUID.randomUUID().toString(), item = it) }
            SyncPlanner.coalesceOutbox(keptOps).toList()
        }
        syncState = syncState.copy(
            allTodos = newAll,
            outbox = nextOutbox,
            quarantined = if (alsoClearLocal) emptyList() else syncState.quarantined,
            cursorTodoSeq = 0L,
            cursorManifestSeq = 0L,
            hasDoneInitialSnapshot = false,
            manifest = MobileManifest(),
            lastSyncAtMs = if (alsoClearLocal) null else syncState.lastSyncAtMs,
            // 若保留本机待办，进入 cloud_cleared 暂停自动 push 态，防立即回填刚清空的云端
            cloudClearConfirmRequired = !alsoClearLocal,
            cloudClearBaseline = if (alsoClearLocal) emptyMap() else emptyMap(),
        )
        persist()
        refreshUi(SyncStatus.Idle)
        null
    }

    /** `cloud_cleared` 横幅选择「保持云端为空」或「把本机修改重新上传到云端」。 */
    fun resolveCloudClearChoice(keepCloudEmpty: Boolean) {
        scope.launch {
            awaitLoaded()
            syncState = SyncEngine(HttpSyncApi(baseUrl = endpoint.ifBlank { BuildConfig.DEFAULT_SYNC_BASE_URL }, tokenProvider = { tokenVault.currentDeviceToken() }))
                .resolveCloudClear(syncState, keepCloudEmpty)
            persist()
            refreshUi(SyncStatus.Idle)
            if (!keepCloudEmpty) maybeSync(userInitiated = true)
        }
    }

    /** 用户确认把匿名空间（未登录前本地创建的）待办一次性合并到当前登录账号。 */
    fun confirmGuestImport(accept: Boolean) {
        scope.launch {
            awaitLoaded()
            val prefs = dataStore.data.first()
            guestImportPromptCount = 0
            if (accept && activeNamespace != AccountScope.NAMESPACE_GUEST) {
                val guestData = loadNamespaceData(prefs, AccountScope.NAMESPACE_GUEST)
                val now = System.currentTimeMillis()
                var nextTodos = syncState.allTodos
                var nextOutbox = syncState.outbox
                for ((id, item) in guestData.allTodos) {
                    if (item.deleted) continue
                    val mergedItem = item.copy(updatedAtMs = maxOf(item.updatedAtMs, now))
                    nextTodos = nextTodos + (id to mergedItem)
                    nextOutbox = nextOutbox + PushOp(opId = UUID.randomUUID().toString(), item = mergedItem)
                }
                syncState = syncState.copy(
                    allTodos = nextTodos,
                    outbox = SyncPlanner.coalesceOutbox(nextOutbox),
                )
            }
            persist()
            refreshUi(_state.value.syncStatus)
            if (accept) maybeSync(userInitiated = true)
        }
    }

    // ------------------------------------------------------------------
    // 手动/自动同步与 Worker 入口
    // ------------------------------------------------------------------

    fun syncNow() {
        scope.launch {
            awaitLoaded()
            val now = System.currentTimeMillis()
            if (now - lastManualSyncStartMs < MANUAL_MIN_INTERVAL_MS) return@launch
            lastManualSyncStartMs = now
            performSync(userInitiated = true)
        }
    }

    /** WorkManager 调用：先等 `loadFromDisk()` 完成（NEW-2），返回 true 表示无需 WorkManager 立即重试。 */
    suspend fun syncNowAwait(): Boolean = withContext(repoDispatcher) {
        awaitLoaded()
        performSync(userInitiated = false)
    }

    /** 「插件」页空态「立即刷新」按钮：拉取真实 `/v1/sync/mobile-manifest` 更新 `manifestEntries`（未登录时不联网）。 */
    fun refreshManifest(onDone: ((Boolean) -> Unit)? = null) {
        scope.launch {
            awaitLoaded()
            val token = tokenVault.currentDeviceToken()
            if (token.isNullOrBlank()) {
                onDone?.invoke(false)
                return@launch
            }
            if (endpoint.isBlank()) {
                onDone?.invoke(false)
                return@launch
            }
            try {
                val api: SyncApi = HttpSyncApi(baseUrl = endpoint, tokenProvider = { tokenVault.currentDeviceToken() })
                val m = try {
                    api.getManifest()
                } catch (e: SyncApiException) {
                    if ((e.httpStatus == 401 || e.code == "unauthorized")) {
                        val fresh = refreshTokenSingleFlight(token)
                        if (fresh != null) api.getManifest() else throw e
                    } else throw e
                }
                syncState = syncState.copy(manifest = m, cursorManifestSeq = maxOf(syncState.cursorManifestSeq, m.seq))
                persist()
                refreshUi(_state.value.syncStatus)
                onDone?.invoke(true)
            } catch (_: Exception) {
                onDone?.invoke(false)
            }
        }
    }

    // ------------------------------------------------------------------
    // 内部实现（均在 repoDispatcher 单线程上执行状态读写）
    // ------------------------------------------------------------------

    private suspend fun applyLocalChangeLocked(item: TodoItem) {
        val nextTodos = syncState.allTodos.toMutableMap()
        nextTodos[item.id] = item
        val nextOutbox = SyncPlanner.coalesceOutbox(
            syncState.outbox.filter { it.item.id != item.id } + PushOp(opId = UUID.randomUUID().toString(), item = item),
        )
        syncState = syncState.copy(allTodos = nextTodos, outbox = nextOutbox)
        persist()
        refreshUi(_state.value.syncStatus)
        maybeSync(userInitiated = false)
    }

    private fun scheduleAutoSyncDebounced() {
        pendingDebounceJob?.cancel()
        pendingDebounceJob = scope.launch {
            delay(AUTO_SYNC_DEBOUNCE_MS)
            performSync(userInitiated = false)
        }
    }

    private suspend fun maybeSync(userInitiated: Boolean) {
        if (endpoint.isBlank()) return
        if (!isSessionPresent() || syncState.needsLoginLocked) {
            refreshUi(if (!isSessionPresent()) SyncStatus.NeedsLogin else SyncStatus.NeedsLogin)
            return
        }
        if (!userInitiated) {
            val now = System.currentTimeMillis()
            if (now - lastAutoSyncStartMs < AUTO_SYNC_MIN_INTERVAL_MS) {
                scheduleAutoSyncDebounced()
                return
            }
        }
        performSync(userInitiated = userInitiated)
    }

    /** 必须在 syncMutex 内执行，串行化同步并支持 dirty 合并最多补跑 1 轮。 */
    private suspend fun performSync(userInitiated: Boolean): Boolean {
        return syncMutex.withLock {
            var pass = 0
            var okAll = true
            var needMore: Boolean
            do {
                pass++
                dirtyDuringSync = false
                if (!userInitiated) lastAutoSyncStartMs = System.currentTimeMillis()
                val ok = runOneSyncPass(userInitiated = userInitiated)
                okAll = okAll && ok
                needMore = dirtyDuringSync && pass < 2 && endpoint.isNotBlank() && isSessionPresent() && !syncState.needsLoginLocked
            } while (needMore)
            okAll
        }
    }

    private suspend fun runOneSyncPass(userInitiated: Boolean): Boolean {
        if (endpoint.isBlank()) {
            refreshUi(SyncStatus.NotConfigured)
            return true
        }
        if (syncState.needsLoginLocked) {
            refreshUi(SyncStatus.NeedsLogin)
            return true
        }
        val token = tokenVault.currentDeviceToken()
        if (token.isNullOrBlank()) {
            // 未登录安全底线：0 次网络请求，不发起 Worker 重试
            refreshUi(SyncStatus.NeedsLogin)
            return true
        }

        refreshUi(SyncStatus.Syncing)
        val engine = SyncEngine(HttpSyncApi(baseUrl = endpoint, tokenProvider = { tokenVault.currentDeviceToken() }))
        return try {
            val (next, summary) = engine.runSync(
                initial = syncState,
                userInitiated = userInitiated,
                nowMs = System.currentTimeMillis(),
                onCommitted = { committed ->
                    syncState = committed
                    persist()
                    refreshUi(_state.value.syncStatus, keepStatus = true)
                },
            )
            syncState = next
            retryBackoffMs = 30_000L
            val syncedStatus = SyncStatus.Synced(
                syncedAtMs = next.lastSyncAtMs ?: System.currentTimeMillis(),
                clockSkewWarning = summary.clockSkewWarning,
            )
            persist()
            refreshUi(syncedStatus)
            true
        } catch (e: SyncApiException) {
            if ((e.httpStatus == 401 || e.code == "unauthorized") && userInitiatedOrAutoAllowRefresh()) {
                val refreshed = refreshTokenSingleFlight(token)
                if (!refreshed.isNullOrBlank()) {
                    // 换新 token 后原同步最多重试 1 次（不再进入 refresh 分支，防任何循环）
                    return runOneSyncPassNoRefresh(userInitiated = userInitiated)
                }
                if (syncState.needsLoginLocked || tokenVault.currentDeviceToken().isNullOrBlank()) {
                    enterNeedsLoginLocked()
                    return true
                }
            }
            handleSyncFailure(e)
            // 429 / 非 retryable 错误返回 true 避免 WorkManager 立即重试轰炸；网络/5xx 返回 false 交给 WorkManager 10s 起指数退避
            !e.retryable
        } catch (e: Exception) {
            val msg = "同步异常：${e.javaClass.simpleName}"
            handleSyncFailure(SyncApiException("network_error", msg, kind = com.maltese.pet.sync.ErrorKind.NETWORK, retryableOverride = true))
            false
        }
    }

    private suspend fun runOneSyncPassNoRefresh(userInitiated: Boolean): Boolean {
        refreshUi(SyncStatus.Syncing)
        val engine = SyncEngine(HttpSyncApi(baseUrl = endpoint, tokenProvider = { tokenVault.currentDeviceToken() }))
        return try {
            val (next, summary) = engine.runSync(
                initial = syncState,
                userInitiated = true, // 重试时绕过冷却
                nowMs = System.currentTimeMillis(),
                onCommitted = { committed -> syncState = committed; persist() },
            )
            syncState = next
            retryBackoffMs = 30_000L
            persist()
            refreshUi(SyncStatus.Synced(next.lastSyncAtMs ?: System.currentTimeMillis(), summary.clockSkewWarning))
            true
        } catch (e: SyncApiException) {
            if (e.httpStatus == 401 || e.code == "unauthorized") {
                enterNeedsLoginLocked()
                return true
            }
            handleSyncFailure(e)
            !e.retryable
        }
    }

    private fun userInitiatedOrAutoAllowRefresh(): Boolean = !syncState.needsLoginLocked

    private suspend fun handleSyncFailure(e: SyncApiException) {
        val now = System.currentTimeMillis()
        val cooldownMs: Long = when {
            e.code in setOf("rate_limited", "ip_rate_limited", "ip_auth_failed") || e.httpStatus == 429 ->
                (e.retryAfterSeconds ?: 60).coerceAtLeast(1) * 1000L
            e.code == "sync_disabled" ->
                (e.retryAfterSeconds ?: 1800).coerceAtLeast(1) * 1000L
            e.code == "accounts_disabled" || e.code == "forbidden" || e.code == "not_found" ->
                10L * 60 * 1000L // 非配置/权限类错误不自动高频重试，冷却 10 分钟（手动同步仍可尝试）
            e.retryable -> {
                retryBackoffMs = (retryBackoffMs * 2).coerceAtMost(10L * 60 * 1000L).coerceAtLeast(30_000L)
                retryBackoffMs
            }
            else -> 60_000L
        }
        syncState = syncState.copy(cooldownUntilMs = now + cooldownMs)
        persist()
        refreshUi(SyncStatus.Error(e.message ?: "同步失败", e.retryAfterSeconds, e.code))
    }

    private suspend fun enterNeedsLoginLocked() {
        tokenVault.clear()
        syncState = syncState.copy(needsLoginLocked = true)
        persist()
        refreshUi(SyncStatus.NeedsLogin)
        // 停止后台周期任务，直到用户手动重新登录成功（防任何后台 401 重试风暴）
        SyncScheduler.cancel(appContext)
    }

    private fun isSessionPresent(): Boolean = !tokenVault.currentDeviceToken().isNullOrBlank()

    private suspend fun resetSyncCursorState(clearManifest: Boolean) {
        syncState = syncState.copy(
            cursorTodoSeq = 0L,
            cursorManifestSeq = 0L,
            hasDoneInitialSnapshot = false,
            manifest = if (clearManifest) MobileManifest() else syncState.manifest,
            lastSyncAtMs = null,
            cloudClearConfirmRequired = false,
            cloudClearBaseline = emptyMap(),
        )
        // 显式 remove lastSuccessKey（D10 核心：为 null 时必须 remove，不能只跳过写入）
        dataStore.edit { prefs ->
            prefs.remove(longPreferencesKey(AccountScope.lastSuccessKey(activeNamespace)))
            prefs.remove(longPreferencesKey("last_sync_success_ms"))
        }
    }

    private suspend fun loadFromDisk() {
        try {
            val prefs = dataStore.data.first()
            endpoint = prefs[KEY_ENDPOINT]?.takeIf { it.isNotBlank() } ?: BuildConfig.DEFAULT_SYNC_BASE_URL
            val ns = prefs[stringPreferencesKey(AccountScope.KEY_ACTIVE_NAMESPACE)]
                ?: prefs[stringPreferencesKey(AccountScope.KEY_ACTIVE_ACCOUNT_ID)]?.takeIf { it.isNotBlank() }
                ?: AccountScope.NAMESPACE_GUEST
            widgetGuideDismissed = prefs[KEY_WIDGET_GUIDE_DISMISSED] ?: false

            val session = tokenVault.readSession()
            // 若本地存有账号会话，确保 namespace 与 accountId 一致；不一致时以 session.accountId 为准
            val effectiveNs = if (session != null) {
                AccountScope.namespaceForAccount(session.accountId)
            } else {
                AccountScope.NAMESPACE_GUEST
            }
            applyLoadedData(effectiveNs, loadNamespaceData(prefs, effectiveNs))

            val initialStatus: SyncStatus = when {
                endpoint.isBlank() -> SyncStatus.NotConfigured
                syncState.needsLoginLocked || session == null -> SyncStatus.NeedsLogin
                syncState.lastSyncAtMs != null -> SyncStatus.Synced(syncState.lastSyncAtMs!!)
                else -> SyncStatus.Idle
            }
            refreshUi(initialStatus)
            persist() // 首次加载顺带清理遗留未隔离键，保证所有键按命名空间组织

            // NEW-2：读盘完成后若已配置同步且未锁定则补登记周期任务（绝不在空内存状态调用）
            if (endpoint.isNotBlank() && !syncState.needsLoginLocked && session != null) {
                SyncScheduler.ensureScheduled(appContext)
            }
        } catch (_: Exception) {
            refreshUi(SyncStatus.NotConfigured)
        } finally {
            loadedDeferred.complete(Unit)
        }
    }

    private class LoadedNamespace(
        val allTodos: Map<String, TodoItem>,
        val outbox: List<PushOp>,
        val quarantined: List<PushOp>,
        val cursorTodoSeq: Long,
        val cursorManifestSeq: Long,
        val hasDoneInitialSnapshot: Boolean,
        val manifest: MobileManifest,
        val lastSyncAtMs: Long?,
        val cloudClearConfirmRequired: Boolean,
        val cloudClearBaseline: Map<String, TodoItem>,
        val cooldownUntilMs: Long,
        val needsLoginLocked: Boolean,
    )

    private fun loadNamespaceData(prefs: Preferences, ns: String): LoadedNamespace {
        val todos = prefs[stringPreferencesKey(AccountScope.todoKey(ns))]
            ?.let { runCatching { SyncJson.decodeFromString(ListSerializer(TodoItem.serializer()), it) }.getOrNull() }
            .orEmpty()
        val outbox = prefs[stringPreferencesKey(AccountScope.outboxKey(ns))]
            ?.let { runCatching { SyncJson.decodeFromString(ListSerializer(PushOp.serializer()), it) }.getOrNull() }
            .orEmpty()
        val manifest = prefs[stringPreferencesKey(AccountScope.manifestKey(ns))]
            ?.let { runCatching { SyncJson.decodeFromString(MobileManifest.serializer(), it) }.getOrNull() }
            ?: MobileManifest()
        val flags = prefs[stringPreferencesKey(AccountScope.flagsKey(ns))]
            ?.let { runCatching { SyncJson.decodeFromString(NamespaceFlags.serializer(), it) }.getOrNull() }
            ?: NamespaceFlags()
        return LoadedNamespace(
            allTodos = todos.associateBy { it.id },
            outbox = outbox,
            quarantined = flags.quarantined,
            cursorTodoSeq = prefs[longPreferencesKey(AccountScope.cursorTodoKey(ns))] ?: 0L,
            cursorManifestSeq = prefs[longPreferencesKey(AccountScope.cursorManifestKey(ns))] ?: 0L,
            hasDoneInitialSnapshot = flags.hasDoneInitialSnapshot,
            manifest = manifest,
            lastSyncAtMs = prefs[longPreferencesKey(AccountScope.lastSuccessKey(ns))],
            cloudClearConfirmRequired = flags.cloudClearConfirmRequired,
            cloudClearBaseline = flags.cloudClearBaseline,
            cooldownUntilMs = flags.cooldownUntilMs,
            needsLoginLocked = flags.needsLoginLocked,
        )
    }

    private fun applyLoadedData(ns: String, d: LoadedNamespace) {
        activeNamespace = ns
        syncState = SyncEngine.SyncState(
            allTodos = d.allTodos,
            outbox = d.outbox,
            quarantined = d.quarantined,
            cursorTodoSeq = d.cursorTodoSeq,
            cursorManifestSeq = d.cursorManifestSeq,
            hasDoneInitialSnapshot = d.hasDoneInitialSnapshot,
            manifest = d.manifest,
            lastSyncAtMs = d.lastSyncAtMs,
            cloudClearConfirmRequired = d.cloudClearConfirmRequired,
            cloudClearBaseline = d.cloudClearBaseline,
            cooldownUntilMs = d.cooldownUntilMs,
            needsLoginLocked = d.needsLoginLocked,
        )
    }

    private fun countGuestTodos(prefs: Preferences): Int =
        loadNamespaceData(prefs, AccountScope.NAMESPACE_GUEST).allTodos.values.count { !it.deleted }

    private fun lastSuccess(): Long? = syncState.lastSyncAtMs

    private suspend fun persist() {
        val s = syncState
        val ns = activeNamespace
        val todosJson = SyncJson.encodeToString(ListSerializer(TodoItem.serializer()), s.allTodos.values.toList())
        val outboxJson = SyncJson.encodeToString(ListSerializer(PushOp.serializer()), s.outbox)
        val manifestJson = SyncJson.encodeToString(MobileManifest.serializer(), s.manifest)
        val flagsJson = SyncJson.encodeToString(
            NamespaceFlags.serializer(),
            NamespaceFlags(
                quarantined = s.quarantined,
                hasDoneInitialSnapshot = s.hasDoneInitialSnapshot,
                cloudClearConfirmRequired = s.cloudClearConfirmRequired,
                cloudClearBaseline = s.cloudClearBaseline,
                cooldownUntilMs = s.cooldownUntilMs,
                needsLoginLocked = s.needsLoginLocked,
            ),
        )
        val endpointSnapshot = endpoint
        val session = tokenVault.readSession()

        dataStore.edit { prefs ->
            prefs[stringPreferencesKey(AccountScope.todoKey(ns))] = todosJson
            prefs[stringPreferencesKey(AccountScope.outboxKey(ns))] = outboxJson
            prefs[stringPreferencesKey(AccountScope.manifestKey(ns))] = manifestJson
            prefs[longPreferencesKey(AccountScope.cursorTodoKey(ns))] = s.cursorTodoSeq
            prefs[longPreferencesKey(AccountScope.cursorManifestKey(ns))] = s.cursorManifestSeq
            if (s.lastSyncAtMs != null) {
                prefs[longPreferencesKey(AccountScope.lastSuccessKey(ns))] = s.lastSyncAtMs
            } else {
                // QA D10：null 时必须 remove，不能留旧值
                prefs.remove(longPreferencesKey(AccountScope.lastSuccessKey(ns)))
            }
            prefs[stringPreferencesKey(AccountScope.flagsKey(ns))] = flagsJson

            if (endpointSnapshot.isNotBlank()) {
                prefs[stringPreferencesKey(AccountScope.KEY_SYNC_ENDPOINT)] = endpointSnapshot
            } else {
                prefs.remove(stringPreferencesKey(AccountScope.KEY_SYNC_ENDPOINT))
            }
            prefs[stringPreferencesKey(AccountScope.KEY_ACTIVE_NAMESPACE)] = ns
            if (session != null) {
                prefs[stringPreferencesKey(AccountScope.KEY_ACTIVE_ACCOUNT_ID)] = session.accountId
            } else {
                prefs.remove(stringPreferencesKey(AccountScope.KEY_ACTIVE_ACCOUNT_ID))
            }
            prefs[KEY_WIDGET_GUIDE_DISMISSED] = widgetGuideDismissed

            // 清理旧 MVP 未按账号隔离的遗留键，杜绝历史残留串号
            prefs.remove(stringPreferencesKey("todos_json"))
            prefs.remove(stringPreferencesKey("outbox_json"))
            prefs.remove(longPreferencesKey("cursor_todo_seq"))
            prefs.remove(longPreferencesKey("cursor_manifest_seq"))
            prefs.remove(stringPreferencesKey("mobile_manifest_json"))
            prefs.remove(longPreferencesKey("last_sync_success_ms"))
            prefs.remove(stringPreferencesKey("enabled_plugin_ids"))
        }
    }

    private fun refreshUi(status: SyncStatus, keepStatus: Boolean = false) {
        val visible = TodoMerge.visibleTodos(syncState.allTodos.values)
        val session = tokenVault.readSession()
        _state.update { cur ->
            cur.copy(
                loaded = true,
                todos = visible,
                syncEndpoint = endpoint,
                syncStatus = if (keepStatus) cur.syncStatus else status,
                lastSyncAtMs = syncState.lastSyncAtMs,
                manifestEntries = syncState.manifest.entries,
                isLoggedIn = session != null,
                accountId = session?.accountId,
                deviceId = session?.deviceId,
                needsLoginLocked = syncState.needsLoginLocked,
                cooldownUntilMs = syncState.cooldownUntilMs,
                cloudClearConfirmRequired = syncState.cloudClearConfirmRequired,
                guestImportPromptCount = guestImportPromptCount,
                quarantinedCount = syncState.quarantined.size,
                widgetGuideDismissed = widgetGuideDismissed,
            )
        }
        publishWidget()
    }

    private fun publishWidget() {
        TodoWidgetProvider.publish(
            context = appContext,
            visibleTodos = TodoMerge.visibleTodos(syncState.allTodos.values),
            status = _state.value.syncStatus,
            lastSyncAtMs = syncState.lastSyncAtMs,
        )
    }

    companion object {
        private const val AUTO_SYNC_DEBOUNCE_MS = 1_000L
        private const val AUTO_SYNC_MIN_INTERVAL_MS = 5_000L
        private const val MANUAL_MIN_INTERVAL_MS = 3_000L

        private val KEY_ENDPOINT = stringPreferencesKey(AccountScope.KEY_SYNC_ENDPOINT)
        private val KEY_ACTIVE_ACCOUNT = stringPreferencesKey(AccountScope.KEY_ACTIVE_ACCOUNT_ID)
        private val KEY_WIDGET_GUIDE_DISMISSED = booleanPreferencesKey("widget_guide_dismissed")

        @Volatile
        private var instance: TodoRepository? = null

        fun getInstance(context: Context): TodoRepository {
            return instance ?: synchronized(this) {
                instance ?: TodoRepository(context.applicationContext).also { instance = it }
            }
        }
    }
}
