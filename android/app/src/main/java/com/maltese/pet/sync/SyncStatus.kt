package com.maltese.pet.sync

/** 同步连接状态（UI 状态条、断线提示与小组件状态文案的数据源）。 */
sealed interface SyncStatus {
    /** 未配置同步服务地址：纯本地离线模式（不视为「无法连接」，不显示断线条）。 */
    data object NotConfigured : SyncStatus

    /** 已配置地址，尚未同步。 */
    data object Idle : SyncStatus

    /** 已配置同步服务地址但尚未登录（或登录已失效需重新登录）：不发起带令牌请求、暂停后台同步。 */
    data object NeedsLogin : SyncStatus

    /** 正在同步。 */
    data object Syncing : SyncStatus

    /** 最近一次同步成功。 */
    data class Synced(val syncedAtMs: Long, val clockSkewWarning: Boolean = false) : SyncStatus

    /** 最近一次同步失败（code 保留原协议错误码，便于小组件/UI 区分 429、网络错误与服务端关闭）。 */
    data class Error(
        val message: String,
        val retryAfterSeconds: Int? = null,
        val code: String? = null,
    ) : SyncStatus
}
