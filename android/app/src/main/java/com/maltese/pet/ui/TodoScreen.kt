package com.maltese.pet.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.maltese.pet.data.TodoUiState
import com.maltese.pet.sync.SyncLimits
import com.maltese.pet.sync.SyncStatus
import com.maltese.pet.sync.TodoItem

@Composable
fun TodoScreen(
    uiState: TodoUiState,
    onAdd: (String) -> Unit,
    onToggle: (String) -> Unit,
    onDelete: (String) -> Unit,
    focusAddSignal: Int = 0,
    highlightTodoId: String? = null,
    onNavigateSettings: () -> Unit = {},
    onDismissWidgetPromo: () -> Unit = {},
    onKeepCloudEmpty: () -> Unit = {},
    onReuploadLocalChanges: () -> Unit = {},
    onConfirmGuestImport: (Boolean) -> Unit = { _ -> },
) {
    var draft by rememberSaveable { mutableStateOf("") }
    val focusRequester = remember { FocusRequester() }
    val keyboard = LocalSoftwareKeyboardController.current
    val listState: LazyListState = rememberLazyListState()

    LaunchedEffect(focusAddSignal) {
        if (focusAddSignal > 0) {
            focusRequester.requestFocus()
            keyboard?.show()
        }
    }

    LaunchedEffect(highlightTodoId, uiState.todos) {
        val targetId = highlightTodoId ?: return@LaunchedEffect
        val index = uiState.todos.indexOfFirst { it.id == targetId }
        if (index >= 0) {
            runCatching { listState.animateScrollToItem(index) }
        }
    }

    Column(modifier = Modifier.fillMaxSize().padding(horizontal = 16.dp)) {
        Spacer(Modifier.height(12.dp))
        SyncStatusCard(status = uiState.syncStatus, onOpenSettings = onNavigateSettings)

        // RESEARCH 3.5.4：cloud_cleared 非模态横幅，用户主动选择前不自动回填云端
        if (uiState.cloudClearConfirmRequired) {
            Spacer(Modifier.height(8.dp))
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = Color(0xFFFFEBD6),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.padding(10.dp)) {
                    Text(
                        text = "云端数据已被清空。已保留本机未同步的修改并暂停自动上传，请选择处理方式：",
                        style = MaterialTheme.typography.bodySmall,
                        fontWeight = FontWeight.Medium,
                        color = Color(0xFF6B3A08),
                    )
                    Spacer(Modifier.height(6.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(onClick = onKeepCloudEmpty) {
                            Text("保持云端为空")
                        }
                        Button(onClick = onReuploadLocalChanges) {
                            Text("重新上传本机修改")
                        }
                    }
                }
            }
        }

        // 匿名空间（未登录本机数据）合并到账号的显式确认（不静默跨空间搬移）
        if (uiState.guestImportPromptCount > 0) {
            Spacer(Modifier.height(8.dp))
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = MaterialTheme.colorScheme.surfaceVariant,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.padding(10.dp)) {
                    Text(
                        text = "本机未登录时有 ${uiState.guestImportPromptCount} 条匿名待办，是否合并并上传到当前账号？",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    Spacer(Modifier.height(6.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(onClick = { onConfirmGuestImport(true) }) { Text("合并上传") }
                        TextButton(onClick = { onConfirmGuestImport(false) }) { Text("不合并") }
                    }
                }
            }
        }

        // 小组件醒目引导卡：SyncStatusCard 下、输入框上方（RESEARCH §1.5.1）
        if (!uiState.widgetGuideDismissed) {
            Spacer(Modifier.height(10.dp))
            WidgetPromoCard(onDismiss = onDismissWidgetPromo)
        }

        Spacer(Modifier.height(10.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(
                value = draft,
                onValueChange = { draft = it },
                modifier = Modifier.weight(1f).focusRequester(focusRequester),
                placeholder = { Text("添加一条待办…") },
                singleLine = true,
            )
            Spacer(Modifier.width(8.dp))
            Button(
                onClick = {
                    val title = draft.trim()
                    if (title.isNotEmpty()) {
                        onAdd(title)
                        draft = ""
                    }
                },
                enabled = draft.isNotBlank() && draft.trim().length <= SyncLimits.MAX_TITLE_LENGTH,
            ) {
                Text("添加")
            }
        }
        Spacer(Modifier.height(8.dp))
        val activeCount = uiState.todos.count { !it.completed }
        Text(
            text = "共 ${uiState.todos.size} 条 · 待完成 $activeCount 条",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        if (uiState.quarantinedCount > 0) {
            Text(
                text = "有 ${uiState.quarantinedCount} 条同步项因过大或格式异常已隔离，不影响其它待办正常同步",
                style = MaterialTheme.typography.bodySmall,
                color = Color(0xFF9A4B12),
            )
        }
        Spacer(Modifier.height(8.dp))
        when {
            !uiState.loaded -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                CircularProgressIndicator()
            }
            uiState.todos.isEmpty() -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Text("还没有待办，先添加第一条吧", color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            else -> LazyColumn(
                state = listState,
                modifier = Modifier.fillMaxSize(),
                verticalArrangement = Arrangement.spacedBy(8.dp),
                contentPadding = PaddingValues(bottom = 16.dp),
            ) {
                itemsIndexed(uiState.todos, key = { _, it -> it.id }) { _, item ->
                    TodoRow(
                        item = item,
                        highlighted = item.id == highlightTodoId,
                        onToggle = { onToggle(item.id) },
                        onDelete = { onDelete(item.id) },
                    )
                }
            }
        }
    }
}

@Composable
private fun SyncStatusCard(status: SyncStatus, onOpenSettings: () -> Unit) {
    // QA D8：isOfflineStatus 只对 SyncStatus.Error 为 true，未配置同步（NotConfigured）不显示断线条
    val offline = isOfflineStatus(status)
    val container = when (status) {
        is SyncStatus.Synced -> Color(0xFFDDF3E4)
        is SyncStatus.Syncing -> Color(0xFFE3EEF9)
        is SyncStatus.NotConfigured -> Color(0xFFE8F1EA)
        is SyncStatus.NeedsLogin -> Color(0xFFF3F0E6)
        is SyncStatus.Error -> Color(0xFFFFEBD6)
        is SyncStatus.Idle -> Color(0xFFF3F6F2)
    }
    val badge = when (status) {
        is SyncStatus.Synced -> "✓"
        is SyncStatus.Syncing -> "…"
        is SyncStatus.Error -> "!"
        else -> "•"
    }
    Surface(shape = RoundedCornerShape(14.dp), color = container, modifier = Modifier.fillMaxWidth()) {
        Row(modifier = Modifier.padding(12.dp), verticalAlignment = Alignment.Top) {
            Text(
                text = badge,
                fontWeight = FontWeight.Bold,
                fontSize = 18.sp,
                modifier = Modifier.padding(end = 10.dp),
            )
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = syncStatusTitle(status),
                    fontWeight = FontWeight.SemiBold,
                    style = MaterialTheme.typography.bodyMedium,
                )
                Text(
                    text = syncStatusDetail(status),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                if (offline) {
                    Spacer(Modifier.height(4.dp))
                    Text(
                        text = "当前无法连接同步服务：已显示本地缓存，新增、勾选与删除仍会保存在本机。",
                        style = MaterialTheme.typography.bodySmall,
                        color = Color(0xFF7A4A12),
                    )
                }
                if (status is SyncStatus.NotConfigured || status is SyncStatus.NeedsLogin) {
                    TextButton(onClick = onOpenSettings) {
                        Text("去「我的」登录并开启云端同步")
                    }
                }
            }
        }
    }
}

@Composable
private fun TodoRow(
    item: TodoItem,
    highlighted: Boolean,
    onToggle: () -> Unit,
    onDelete: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = MaterialTheme.colorScheme.surfaceVariant,
        border = if (highlighted) BorderStroke(2.dp, MaterialTheme.colorScheme.primary) else null,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Checkbox(checked = item.completed, onCheckedChange = { onToggle() })
            Text(
                text = item.title,
                modifier = Modifier.weight(1f).padding(end = 4.dp),
                style = MaterialTheme.typography.bodyLarge,
                textDecoration = if (item.completed) TextDecoration.LineThrough else null,
                color = if (item.completed) {
                    MaterialTheme.colorScheme.onSurfaceVariant
                } else {
                    MaterialTheme.colorScheme.onSurface
                },
            )
            // QA D7：所有行（含已完成行）均有删除入口 → 生成墓碑 tombstone 进 outbox
            IconButton(onClick = onDelete) {
                Icon(
                    imageVector = Icons.Default.Delete,
                    contentDescription = "删除待办",
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}
