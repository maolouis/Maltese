package com.maltese.pet.ui

import com.maltese.pet.sync.SyncStatus
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * QA D8：
 * - `isOfflineStatus` 只对 `SyncStatus.Error` 返回 true；未开启同步（`NotConfigured`）、待登录（`NeedsLogin`）
 *   绝不显示「当前无法连接同步服务…」断线条；
 * - `when` 覆盖全部 6 个分支（含 `NeedsLogin`），不可自动重试的错误（403/404/503 sync_disabled）不承诺「恢复后自动重试」。
 */
fun isOfflineStatus(status: SyncStatus): Boolean = status is SyncStatus.Error

fun syncStatusTitle(status: SyncStatus): String = when (status) {
    is SyncStatus.NotConfigured -> "仅保存在本机 · 未开启同步"
    is SyncStatus.NeedsLogin -> "待登录 · 数据保存在本机"
    is SyncStatus.Idle -> "已配置同步服务 · 待同步"
    is SyncStatus.Syncing -> "正在同步…"
    is SyncStatus.Synced -> "已连接 · 同步完成"
    is SyncStatus.Error -> when (status.code) {
        "rate_limited", "ip_rate_limited", "ip_auth_failed" -> "同步繁忙 · 限流冷却中"
        "sync_disabled", "accounts_disabled", "forbidden", "not_found" -> "同步服务暂不可用"
        "unauthorized" -> "登录已失效"
        else -> "同步暂未成功 · 使用本地缓存"
    }
}

fun syncStatusDetail(status: SyncStatus): String = when (status) {
    is SyncStatus.NotConfigured -> "数据仅保存在本机。可在「我的」登录账号并启用云端同步（默认腾讯云官方同步·内测）。"
    is SyncStatus.NeedsLogin -> "尚未登录或登录已失效，本地数据已安全保存在本机；请在「我的」登录后启用云端同步。"
    is SyncStatus.Idle -> "点击「立即同步」开始同步，本地新增、勾选与删除后也会自动同步。"
    is SyncStatus.Syncing -> "正在与同步服务交换待办数据…"
    is SyncStatus.Synced -> {
        val time = SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date(status.syncedAtMs))
        if (status.clockSkewWarning) "已同步 $time · 检测到本机时间偏差，请校准系统时间" else "已同步 $time"
    }
    is SyncStatus.Error -> when {
        status.code in setOf("sync_disabled", "accounts_disabled", "forbidden", "not_found") ->
            "${status.message}（非网络临时故障，不会盲目自动重试；请检查设置或稍后在「我的」手动重试）"
        status.retryAfterSeconds != null && status.retryAfterSeconds > 0 ->
            "${status.message} · 已显示本地缓存，冷却结束后可点「立即同步」"
        else ->
            "${status.message} · 已显示本地缓存，网络恢复后会自动重试；本地修改仍会保留。"
    }
}
