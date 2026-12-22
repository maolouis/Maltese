package com.maltese.pet.ui

import com.maltese.pet.sync.SyncStatus
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

fun isOfflineStatus(status: SyncStatus): Boolean =
    status is SyncStatus.NotConfigured || status is SyncStatus.Error

fun syncStatusTitle(status: SyncStatus): String = when (status) {
    SyncStatus.NotConfigured -> "离线模式 · 未配置同步服务"
    SyncStatus.Idle -> "已配置同步服务 · 尚未同步"
    SyncStatus.Syncing -> "正在同步…"
    is SyncStatus.Synced -> "已连接 · 同步完成"
    is SyncStatus.Error -> "离线 · 同步失败"
}

fun syncStatusDetail(status: SyncStatus): String = when (status) {
    SyncStatus.NotConfigured -> "数据仅保存在本机。可在「我的」中配置 https:// 同步地址后启用同步。"
    SyncStatus.Idle -> "点击「我的 → 立即同步」，或等待每 30 分钟一次的后台同步。"
    SyncStatus.Syncing -> "正在与同步服务交换待办数据…"
    is SyncStatus.Synced -> {
        val time = SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date(status.syncedAtMs))
        if (status.clockSkewWarning) "已同步 $time · 检测到本机时间偏差，请校准系统时间" else "已同步 $time"
    }
    is SyncStatus.Error -> {
        val retry = status.retryAfterSeconds?.let { "（约 $it 秒后重试）" } ?: ""
        "${status.message}$retry · 已显示本地缓存，恢复后自动重试"
    }
}