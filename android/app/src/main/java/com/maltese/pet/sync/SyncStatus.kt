package com.maltese.pet.sync

/** 同步连接状态（UI 状态条、断线提示与小组件状态文案的数据源）。 */
sealed interface SyncStatus {
    /** 未配置同步服务地址：纯本地离线模式。 */
    data object NotConfigured : SyncStatus

    /** 已配置地址，尚未同步。 */
    data object Idle : SyncStatus

    /** 正在同步。 */
    data object Syncing : SyncStatus

    /** 最近一次同步成功。 */
    data class Synced(val syncedAtMs: Long, val clockSkewWarning: Boolean = false) : SyncStatus

    /** 最近一次同步失败（含网络不可用、401、429 等）。 */
    data class Error(val message: String, val retryAfterSeconds: Int? = null) : SyncStatus
}