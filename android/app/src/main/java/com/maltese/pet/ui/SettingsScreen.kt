package com.maltese.pet.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.maltese.pet.BuildConfig
import com.maltese.pet.data.TodoRepository
import com.maltese.pet.data.TodoUiState
import com.maltese.pet.sync.SyncStatus

@Composable
fun SettingsScreen(uiState: TodoUiState, repository: TodoRepository) {
    var endpointDraft by remember(uiState.syncEndpoint) { mutableStateOf(uiState.syncEndpoint) }
    var endpointError by remember { mutableStateOf<String?>(null) }
    val scrollState = rememberScrollState()

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(scrollState)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        SectionCard(title = "同步服务") {
            OutlinedTextField(
                value = endpointDraft,
                onValueChange = {
                    endpointDraft = it
                    endpointError = null
                },
                modifier = Modifier.fillMaxWidth(),
                label = { Text("同步服务地址（https://）") },
                placeholder = { Text("https://sync.example.com") },
                singleLine = true,
                isError = endpointError != null,
                supportingText = {
                    val error = endpointError
                    Text(
                        text = error ?: if (BuildConfig.ALLOW_CLEARTEXT_LOOPBACK) {
                            "调试构建：仅回环地址（127.0.0.1 / localhost / 10.0.2.2）允许 http:// 联调"
                        } else {
                            "仅允许 https://"
                        },
                    )
                },
            )
            Spacer(Modifier.height(8.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Button(onClick = { endpointError = repository.updateEndpoint(endpointDraft) }) {
                    Text("保存并校验")
                }
                if (uiState.syncEndpoint.isNotBlank()) {
                    OutlinedButton(onClick = {
                        repository.clearEndpoint()
                        endpointDraft = ""
                        endpointError = null
                    }) {
                        Text("清除")
                    }
                }
            }
            Spacer(Modifier.height(8.dp))
            Text(
                text = "当前状态：${syncStatusTitle(uiState.syncStatus)}",
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.SemiBold,
            )
            Text(
                text = syncStatusDetail(uiState.syncStatus),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Spacer(Modifier.height(8.dp))
            Button(
                onClick = { repository.syncNow() },
                enabled = uiState.syncEndpoint.isNotBlank() && uiState.syncStatus !is SyncStatus.Syncing,
            ) {
                Text("立即同步")
            }
            Spacer(Modifier.height(8.dp))
            Text(
                text = "安全基线：正式构建仅允许 https://；仅调试构建允许回环/模拟器宿主地址的 http:// 联调；" +
                    "应用禁用明文流量（debug 仅回环例外），不开放任何本机端口，也不内置私有端点或密钥。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        SectionCard(title = "账号与登录（后续阶段）") {
            Text(
                text = "当前版本尚未接入登录页与设备令牌存储。协议已定义：POST /v2/auth/login" +
                    "（account_id / device_name / password）获取 device_token / refresh_token；" +
                    "令牌将用 Android Keystore 加密保存，不写入日志与备份。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        SectionCard(title = "隐私与数据") {
            Text(
                text = "待办默认仅保存在本机。开启同步后仅上传待办字段（标题、完成状态、时间字段）与移动端插件清单；" +
                    "聊天正文（2.1.2+）、剪贴板、通知、文件路径与任何账号令牌都不会上传。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        SectionCard(title = "关于") {
            Text(
                text = "Maltese 待办 ${BuildConfig.VERSION_NAME}（Android MVP 骨架）",
                style = MaterialTheme.typography.bodyMedium,
            )
            Text(
                text = "同步协议：仓库 docs/android-todo-sync-protocol.md；本 APK 为本地调试构建，未开启混淆、未配置发布签名与推送。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

@Composable
private fun SectionCard(title: String, content: @Composable ColumnScope.() -> Unit) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = MaterialTheme.colorScheme.surfaceVariant,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(14.dp)) {
            Text(title, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
            Spacer(Modifier.height(8.dp))
            content()
        }
    }
}