package com.maltese.pet.data

import android.content.Context
import android.util.Log
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.core.stringSetPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import com.maltese.pet.BuildConfig
import com.maltese.pet.sync.EndpointCheck
import com.maltese.pet.sync.EndpointPolicy
import com.maltese.pet.sync.HttpSyncApi
import com.maltese.pet.sync.MobileManifest
import com.maltese.pet.sync.MobileManifestEntry
import com.maltese.pet.sync.PushOp
import com.maltese.pet.sync.PushRequest
import com.maltese.pet.sync.SyncApiException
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
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString

private val Context.todoDataStore: DataStore<Preferences> by preferencesDataStore(name = "maltese_todo_store")

/** 主界面订阅的不可变 UI 状态。 */
data class TodoUiState(
    val loaded: Boolean = false,
    /** 仅活跃项（已过滤墓碑）。 */
    val todos: List<TodoItem> = emptyList(),
    val syncEndpoint: String = "",
    val syncStatus: SyncStatus = SyncStatus.NotConfigured,
    val lastSyncAtMs: Long? = null,
    val manifestEntries: List<MobileManifestEntry> = emptyList(),
    val enabledPluginIds: Set<String> = emptySet(),
)

/**
 * 待办仓库：本机 DataStore 持久化 + outbox + LWW 合并 + 同步状态机。
 *
 * 所有可变状态都在单线程调度器上读写，避免跨线程竞争；UI 只通过 StateFlow 观察。
 * 离线优先：新增/勾选立即写入本地并更新 UI/小组件，同步失败时保留 outbox，恢复后自动重试。
 */
class TodoRepository private constructor(private val appContext: Context) {

    private val dataStore: DataStore<Preferences> = appContext.todoDataStore
    private val repoDispatcher = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "maltese-todo-repo")
    }.asCoroutineDispatcher()
    private val scope = CoroutineScope(SupervisorJob() + repoDispatcher)

    private val _state = MutableStateFlow(TodoUiState())
    val state: StateFlow<TodoUiState> = _state.asStateFlow()

    private val allTodos = LinkedHashMap<String, TodoItem>()
    private val outbox = mutableListOf<PushOp>()
    private var cursorTodoSeq: Long = 0L
    private var cursorManifestSeq: Long = 0L
    private var manifest: MobileManifest = MobileManifest()
    private var enabledPlugins: Set<String> = emptySet()
    private var endpoint: String = ""
    private var lastSyncAtMs: Long? = null
    private var syncing: Boolean = false

    init {
        scope.launch { loadFromDisk() }
    }

    fun isSyncConfigured(): Boolean = _state.value.syncEndpoint.isNotBlank()

    /** 前台恢复时调用：已配置同步则立即尝试一次拉取（失败不打断 UI）。 */
    fun onForeground() {
        scope.launch { maybeSync() }
    }

    fun addTodo(rawTitle: String) {
        if (TodoMerge.validateTitle(rawTitle) != null) return
        scope.launch {
            val item = TodoMerge.newLocal(rawTitle, System.currentTimeMillis(), "android-" + UUID.randomUUID())
                ?: return@launch
            applyLocalChange(item)
        }
    }

    fun toggleTodo(id: String) {
        scope.launch {
            val current = allTodos[id] ?: return@launch
            applyLocalChange(TodoMerge.toggleLocal(current, System.currentTimeMillis()))
        }
    }

    fun deleteTodo(id: String) {
        scope.launch {
            val current = allTodos[id] ?: return@launch
            applyLocalChange(TodoMerge.tombstoneLocal(current, System.currentTimeMillis()))
        }
    }

    /** 校验并保存同步服务地址；返回 null 表示成功，否则返回给用户看的错误原因。 */
    fun updateEndpoint(raw: String): String? {
        return when (val result = EndpointPolicy.normalizeBaseUrl(raw, BuildConfig.ALLOW_CLEARTEXT_LOOPBACK)) {
            is EndpointCheck.Invalid -> result.reason
            is EndpointCheck.Valid -> {
                scope.launch {
                    endpoint = result.baseUrl
                    val status = when {
                        lastSyncAtMs != null -> SyncStatus.Synced(lastSyncAtMs!!)
                        else -> SyncStatus.Idle
                    }
                    _state.update { it.copy(syncEndpoint = endpoint, syncStatus = status) }
                    persist()
                    SyncScheduler.ensureScheduled(appContext)
                    publishWidget()
                }
                null
            }
        }
    }

    fun clearEndpoint() {
        scope.launch {
            endpoint = ""
            cursorTodoSeq = 0L
            cursorManifestSeq = 0L
            manifest = MobileManifest()
            _state.update {
                it.copy(
                    syncEndpoint = "",
                    syncStatus = SyncStatus.NotConfigured,
                    manifestEntries = emptyList(),
                )
            }
            persist()
            SyncScheduler.cancel(appContext)
            publishWidget()
        }
    }

    fun setPluginEnabled(id: String, enabled: Boolean) {
        scope.launch {
            enabledPlugins = if (enabled) enabledPlugins + id else enabledPlugins - id
            _state.update { it.copy(enabledPluginIds = enabledPlugins) }
            persist()
        }
    }

    fun syncNow() {
        scope.launch { performSync() }
    }

    /** WorkManager 调用：返回 true 表示本轮无需重试。 */
    suspend fun syncNowAwait(): Boolean = withContext(repoDispatcher) { performSync() }

    // ------------------------------------------------------------------

    private suspend fun loadFromDisk() {
        val prefs = dataStore.data.first()
        allTodos.clear()
        prefs[KEY_TODOS]?.let { raw ->
            runCatching { SyncJson.decodeFromString(ListSerializer(TodoItem.serializer()), raw) }
                .getOrNull()
                ?.forEach { allTodos[it.id] = it }
        }
        outbox.clear()
        prefs[KEY_OUTBOX]?.let { raw ->
            runCatching { SyncJson.decodeFromString(ListSerializer(PushOp.serializer()), raw) }
                .getOrNull()
                ?.let { outbox.addAll(it) }
        }
        endpoint = prefs[KEY_ENDPOINT] ?: ""
        cursorTodoSeq = prefs[KEY_CURSOR_TODO] ?: 0L
        cursorManifestSeq = prefs[KEY_CURSOR_MANIFEST] ?: 0L
        manifest = prefs[KEY_MANIFEST]?.let { raw ->
            runCatching { SyncJson.decodeFromString(MobileManifest.serializer(), raw) }.getOrNull()
        } ?: MobileManifest()
        enabledPlugins = prefs[KEY_ENABLED_PLUGINS] ?: emptySet()
        lastSyncAtMs = prefs[KEY_LAST_SUCCESS]
        val status = when {
            endpoint.isBlank() -> SyncStatus.NotConfigured
            lastSyncAtMs != null -> SyncStatus.Synced(lastSyncAtMs!!)
            else -> SyncStatus.Idle
        }
        _state.value = TodoUiState(
            loaded = true,
            todos = TodoMerge.visibleTodos(allTodos.values),
            syncEndpoint = endpoint,
            syncStatus = status,
            lastSyncAtMs = lastSyncAtMs,
            manifestEntries = manifest.entries,
            enabledPluginIds = enabledPlugins,
        )
        publishWidget()
    }

    private suspend fun applyLocalChange(item: TodoItem) {
        allTodos[item.id] = item
        outbox.add(PushOp(opId = UUID.randomUUID().toString(), item = item))
        _state.update { it.copy(todos = TodoMerge.visibleTodos(allTodos.values)) }
        persist()
        publishWidget()
        maybeSync()
    }

    private suspend fun maybeSync() {
        if (endpoint.isBlank() || syncing) return
        performSync()
    }

    private suspend fun performSync(): Boolean {
        if (endpoint.isBlank()) {
            _state.update { it.copy(syncStatus = SyncStatus.NotConfigured) }
            return true
        }
        if (syncing) return true
        syncing = true
        _state.update { it.copy(syncStatus = SyncStatus.Syncing) }
        publishWidget()
        try {
            val token = currentDeviceToken()
            if (token.isNullOrBlank()) {
                _state.update {
                    it.copy(
                        syncStatus = SyncStatus.Error("尚未绑定设备令牌（登录与令牌存储待后续阶段接入），当前数据仅保存在本机"),
                    )
                }
                return true
            }
            val api = HttpSyncApi(baseUrl = endpoint, tokenProvider = { currentDeviceToken() })

            // 1) 推送 outbox（每批 ≤20 条，服务端按 op_id 幂等）
            var pushRounds = 0
            while (outbox.isNotEmpty() && pushRounds < SyncLimits.MAX_SYNC_PAGES) {
                pushRounds++
                val batch = SyncPlanner.batches(outbox.toList()).first()
                val response = api.push(batch)
                val handled = response.results.map { it.opId }.toSet()
                if (handled.isEmpty()) break
                outbox.removeAll { it.opId in handled }
                replaceAllTodos(TodoMerge.applyPushResults(allTodos, response.results))
                cursorTodoSeq = SyncPlanner.nextCursor(cursorTodoSeq, response.todoSeq)
            }

            // 2) 增量快照 + 分页补齐
            val snapshot = api.snapshot(cursorTodoSeq, cursorManifestSeq)
            val incoming = mutableListOf<TodoItem>()
            incoming.addAll(snapshot.todos)
            var cursor = SyncPlanner.nextCursor(cursorTodoSeq, snapshot.todoSeq)
            var hasMore = snapshot.todoHasMore
            var pages = 0
            while (hasMore && pages < SyncLimits.MAX_SYNC_PAGES) {
                pages++
                val page = api.pullTodos(cursor, SyncLimits.MAX_PULL_LIMIT)
                if (page.resetRequired) {
                    // 游标早于墓碑保留期：清空本地已同步数据后全量重拉
                    allTodos.clear()
                    cursor = 0L
                    incoming.clear()
                    incoming.addAll(snapshot.todos)
                }
                incoming.addAll(page.items)
                cursor = SyncPlanner.nextCursor(cursor, page.nextSeq)
                hasMore = page.hasMore
            }
            replaceAllTodos(TodoMerge.merge(allTodos, incoming))
            cursorTodoSeq = cursor
            if (snapshot.mobileManifest.seq >= cursorManifestSeq) {
                manifest = snapshot.mobileManifest
                cursorManifestSeq = snapshot.mobileManifest.seq
            }

            val now = System.currentTimeMillis()
            lastSyncAtMs = now
            val skew = SyncPlanner.shouldWarnClockSkew(snapshot.serverTimeMs, now)
            _state.update {
                it.copy(
                    todos = TodoMerge.visibleTodos(allTodos.values),
                    syncStatus = SyncStatus.Synced(now, clockSkewWarning = skew),
                    lastSyncAtMs = now,
                    manifestEntries = manifest.entries,
                )
            }
            persist()
            return true
        } catch (e: SyncApiException) {
            _state.update {
                it.copy(syncStatus = SyncStatus.Error(e.message ?: "同步失败", e.retryAfterSeconds))
            }
            return !e.retryable
        } catch (e: Exception) {
            Log.w(TAG, "sync failed: ${e.javaClass.simpleName}")
            _state.update { it.copy(syncStatus = SyncStatus.Error("同步失败：${e.message ?: "未知错误"}")) }
            return false
        } finally {
            syncing = false
            publishWidget()
        }
    }

    private fun replaceAllTodos(next: Map<String, TodoItem>) {
        allTodos.clear()
        allTodos.putAll(next)
    }

    /**
     * 设备令牌提供者：登录（POST /v2/auth/login）与 Android Keystore 加密存储属于后续阶段，
     * MVP 骨架恒为 null —— 未登录时不发任何网络请求，数据只留在本机。
     */
    private fun currentDeviceToken(): String? = null

    private suspend fun persist() {
        val todosJson = SyncJson.encodeToString(ListSerializer(TodoItem.serializer()), allTodos.values.toList())
        val outboxJson = SyncJson.encodeToString(ListSerializer(PushOp.serializer()), outbox.toList())
        val manifestJson = SyncJson.encodeToString(MobileManifest.serializer(), manifest)
        val endpointSnapshot = endpoint
        val todoCursor = cursorTodoSeq
        val manifestCursor = cursorManifestSeq
        val pluginsSnapshot = enabledPlugins
        val lastSuccess = lastSyncAtMs
        dataStore.edit { prefs ->
            prefs[KEY_TODOS] = todosJson
            prefs[KEY_OUTBOX] = outboxJson
            prefs[KEY_ENDPOINT] = endpointSnapshot
            prefs[KEY_CURSOR_TODO] = todoCursor
            prefs[KEY_CURSOR_MANIFEST] = manifestCursor
            prefs[KEY_MANIFEST] = manifestJson
            prefs[KEY_ENABLED_PLUGINS] = pluginsSnapshot
            if (lastSuccess != null) prefs[KEY_LAST_SUCCESS] = lastSuccess
        }
    }

    private fun publishWidget() {
        val activeCount = TodoMerge.visibleTodos(allTodos.values).count { !it.completed }
        val statusText = when (val status = _state.value.syncStatus) {
            SyncStatus.NotConfigured -> "离线 · 未配置同步"
            SyncStatus.Idle -> "已配置 · 尚未同步"
            SyncStatus.Syncing -> "同步中…"
            is SyncStatus.Synced -> if (status.clockSkewWarning) "已同步 · 请校准时间" else "已同步"
            is SyncStatus.Error -> "离线 · 同步失败"
        }
        TodoWidgetProvider.writeCache(appContext, activeCount, statusText)
    }

    companion object {
        private const val TAG = "TodoRepository"

        private val KEY_TODOS = stringPreferencesKey("todos_json")
        private val KEY_OUTBOX = stringPreferencesKey("outbox_json")
        private val KEY_ENDPOINT = stringPreferencesKey("sync_endpoint")
        private val KEY_CURSOR_TODO = longPreferencesKey("cursor_todo_seq")
        private val KEY_CURSOR_MANIFEST = longPreferencesKey("cursor_manifest_seq")
        private val KEY_MANIFEST = stringPreferencesKey("mobile_manifest_json")
        private val KEY_ENABLED_PLUGINS = stringSetPreferencesKey("enabled_plugin_ids")
        private val KEY_LAST_SUCCESS = longPreferencesKey("last_sync_success_ms")

        @Volatile
        private var instance: TodoRepository? = null

        fun getInstance(context: Context): TodoRepository {
            return instance ?: synchronized(this) {
                instance ?: TodoRepository(context.applicationContext).also { instance = it }
            }
        }
    }
}