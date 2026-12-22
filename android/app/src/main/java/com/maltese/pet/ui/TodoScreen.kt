package com.maltese.pet.ui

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
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.maltese.pet.data.TodoUiState
import com.maltese.pet.sync.SyncLimits
import com.maltese.pet.sync.SyncStatus
import com.maltese.pet.sync.TodoItem

@Composable
fun TodoScreen(uiState: TodoUiState, onAdd: (String) -> Unit, onToggle: (String) -> Unit) {
    var draft by rememberSaveable { mutableStateOf("") }
    Column(modifier = Modifier.fillMaxSize().padding(16.dp)) {
        SyncStatusCard(uiState.syncStatus)
        Spacer(Modifier.height(12.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(
                value = draft,
                onValueChange = { draft = it },
                modifier = Modifier.weight(1f),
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
        Spacer(Modifier.height(8.dp))
        when {
            !uiState.loaded -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                CircularProgressIndicator()
            }
            uiState.todos.isEmpty() -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Text("还没有待办，先添加第一条吧", color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            else -> LazyColumn(
                modifier = Modifier.fillMaxSize(),
                verticalArrangement = Arrangement.spacedBy(8.dp),
                contentPadding = PaddingValues(bottom = 16.dp),
            ) {
                items(uiState.todos, key = { it.id }) { item ->
                    TodoRow(item = item, onToggle = { onToggle(item.id) })
                }
            }
        }
    }
}

@Composable
private fun SyncStatusCard(status: SyncStatus) {
    val offline = isOfflineStatus(status)
    val container = when (status) {
        is SyncStatus.Synced -> Color(0xFFDDF3E4)
        is SyncStatus.Syncing -> Color(0xFFE3EEF9)
        else -> Color(0xFFFFEBD6)
    }
    val badge = when {
        status is SyncStatus.Synced -> "✓"
        status is SyncStatus.Syncing -> "…"
        offline -> "!"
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
                        text = "当前无法连接同步服务：已显示本地缓存，恢复后会自动重试；新增与勾选仍会保存在本机。",
                        style = MaterialTheme.typography.bodySmall,
                        color = Color(0xFF7A4A12),
                    )
                }
            }
        }
    }
}

@Composable
private fun TodoRow(item: TodoItem, onToggle: () -> Unit) {
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = MaterialTheme.colorScheme.surfaceVariant,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Checkbox(checked = item.completed, onCheckedChange = { onToggle() })
            Text(
                text = item.title,
                modifier = Modifier.weight(1f).padding(end = 8.dp),
                style = MaterialTheme.typography.bodyLarge,
                textDecoration = if (item.completed) TextDecoration.LineThrough else null,
                color = if (item.completed) {
                    MaterialTheme.colorScheme.onSurfaceVariant
                } else {
                    MaterialTheme.colorScheme.onSurface
                },
            )
            if (item.completed) {
                Text(
                    text = "已完成",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.primary,
                    modifier = Modifier.padding(end = 8.dp),
                )
            }
        }
    }
}