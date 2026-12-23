package com.maltese.pet.data

/**
 * account_id 隔离策略（纯 Kotlin，可 JVM 单测）：
 * 本地同步元数据（待办缓存、outbox、游标、manifest、lastSyncAtMs、active_account_id）按账号命名空间隔离；
 * 切换账号或登出时清理旧账号的命名空间键与旧 MVP 未命名空间遗留键，确保账号 A 的缓存/outbox/游标绝不串入账号 B。
 * 全局设置（enabled_plugins、sync_endpoint）不按账号隔离，但更换/清除端点会重置同步元数据（D10）。
 */
object AccountScope {
    const val NAMESPACE_GUEST = "guest"

    const val BASE_TODOS = "todos_json"
    const val BASE_OUTBOX = "outbox_json"
    const val BASE_CURSOR_TODO = "cursor_todo_seq"
    const val BASE_CURSOR_MANIFEST = "cursor_manifest_seq"
    const val BASE_MANIFEST = "mobile_manifest_json"
    const val BASE_LAST_SUCCESS = "last_sync_success_ms"

    const val KEY_ACTIVE_ACCOUNT_ID = "active_account_id"
    const val KEY_ACTIVE_NAMESPACE = "active_sync_namespace"
    const val KEY_SYNC_ENDPOINT = "sync_endpoint"

    val LEGACY_UNSCOPED_BASE_KEYS: List<String> = listOf(
        BASE_TODOS,
        BASE_OUTBOX,
        BASE_CURSOR_TODO,
        BASE_CURSOR_MANIFEST,
        BASE_MANIFEST,
        BASE_LAST_SUCCESS,
    )

    private val BASE_KEYS: List<String> = listOf(
        BASE_TODOS,
        BASE_OUTBOX,
        BASE_CURSOR_TODO,
        BASE_CURSOR_MANIFEST,
        BASE_MANIFEST,
        BASE_LAST_SUCCESS,
    )

    /** 登录账号 accountId 时的隔离命名空间（guest 仅用于未登录本地模式，不承载账号会话）。 */
    fun namespaceForAccount(accountId: String): String {
        val clean = accountId.trim().lowercase()
        require(clean.isNotEmpty()) { "accountId must not be blank" }
        return clean
    }

    /** 给定命名空间对应的 6 个持久化键名（包含命名空间后缀，与 guest/其它账号完全不同）。 */
    fun keysForNamespace(namespace: String): List<String> {
        val ns = namespace.trim()
        require(ns.isNotEmpty()) { "namespace must not be blank" }
        return BASE_KEYS.map { "$it@$ns" }
    }

    fun todoKey(ns: String) = "$BASE_TODOS@$ns"
    fun outboxKey(ns: String) = "$BASE_OUTBOX@$ns"
    fun cursorTodoKey(ns: String) = "$BASE_CURSOR_TODO@$ns"
    fun cursorManifestKey(ns: String) = "$BASE_CURSOR_MANIFEST@$ns"
    fun manifestKey(ns: String) = "$BASE_MANIFEST@$ns"
    fun lastSuccessKey(ns: String) = "$BASE_LAST_SUCCESS@$ns"
    fun flagsKey(ns: String) = "sync_flags@$ns"

    /** 登出/清理某个账号命名空间时要删除的全部键（含 sync_flags 扩展元数据）。 */
    fun allKeysForNamespace(namespace: String): List<String> =
        keysForNamespace(namespace) + flagsKey(namespace)

    /**
     * 切换或登出时应当从 DataStore 删除的键集合：
     * 总是包含旧未隔离遗留键、active_account_id/active_sync_namespace，并在存在旧账号命名空间时清除其全部 7 个键（6 个基础键 + `sync_flags@<ns>`）。
     */
    fun keysToClearOnTransition(previousNamespace: String?): List<String> {
        val result = LinkedHashSet<String>()
        result.addAll(LEGACY_UNSCOPED_BASE_KEYS)
        result.add(KEY_ACTIVE_ACCOUNT_ID)
        result.add(KEY_ACTIVE_NAMESPACE)
        if (!previousNamespace.isNullOrBlank()) {
            result.addAll(allKeysForNamespace(previousNamespace))
        }
        return result.toList()
    }
}
