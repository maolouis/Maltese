package com.maltese.pet.ui

import android.os.Build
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
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import com.maltese.pet.BuildConfig
import com.maltese.pet.data.TodoRepository
import com.maltese.pet.data.TodoUiState
import com.maltese.pet.sync.AuthValidator
import com.maltese.pet.sync.SyncStatus
import kotlinx.coroutines.launch

@Composable
fun SettingsScreen(uiState: TodoUiState, repository: TodoRepository) {
    val scope = rememberCoroutineScope()
    var endpointDraft by remember(uiState.syncEndpoint) { mutableStateOf(uiState.syncEndpoint) }
    var endpointError by remember { mutableStateOf<String?>(null) }
    var accountIdDraft by remember { mutableStateOf("") }
    var passwordDraft by remember { mutableStateOf("") }
    var deviceNameDraft by remember { mutableStateOf(AuthValidator.suggestedDeviceName(Build.MODEL)) }
    var showPassword by remember { mutableStateOf(false) }
    var authMessage by remember { mutableStateOf<String?>(null) }
    var showLogoutDialog by remember { mutableStateOf(false) }
    var showClearCloudDialog by remember { mutableStateOf(false) }
    var cloudActionBusy by remember { mutableStateOf(false) }
    var clearCloudResult by remember { mutableStateOf<String?>(null) }

    val scrollState = rememberScrollState()

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(scrollState)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        // 1) 「我的」顶部常驻「桌面小组件」入口卡：主按钮「添加桌面小组件」+ 实例数 + 手动教程
        WidgetSettingsCard()

        // 2) 账号与云端同步（默认内测端点 + 明文风险提示 + 登录/登出 + 清除云端二次确认）
        SectionCard(title = "账号与云端同步") {
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = Color(0xFFE6F4EA),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.padding(10.dp)) {
                    Text(
                        text = "腾讯云官方同步（内测）",
                        fontWeight = FontWeight.Bold,
                        style = MaterialTheme.typography.bodyMedium,
                        color = Color(0xFF1E4D32),
                    )
                    Spacer(Modifier.height(4.dp))
                    Text(
                        text = "内测期暂为明文 HTTP，请勿在公共 Wi-Fi 传输敏感内容",
                        style = MaterialTheme.typography.bodySmall,
                        color = Color(0xFF8C3B06),
                        fontWeight = FontWeight.Medium,
                    )
                    Spacer(Modifier.height(4.dp))
                    Text(
                        text = "当前服务地址：${uiState.syncEndpoint.ifBlank { "未配置" }}",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }

            Spacer(Modifier.height(12.dp))

            if (uiState.isLoggedIn) {
                Text("已登录", fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.primary)
                Spacer(Modifier.height(4.dp))
                Text("账号 ID：${uiState.accountId ?: "-"}", style = MaterialTheme.typography.bodySmall)
                Text("设备 ID：${uiState.deviceId ?: "-"}", style = MaterialTheme.typography.bodySmall)
                Text(
                    text = "令牌已通过 Android Keystore AES-GCM 加密保存（不落明文、不进备份、不写日志）。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Spacer(Modifier.height(10.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(
                        onClick = { repository.syncNow() },
                        enabled = uiState.syncEndpoint.isNotBlank() && uiState.syncStatus !is SyncStatus.Syncing,
                    ) { Text("立即同步") }
                    OutlinedButton(
                        onClick = { showLogoutDialog = true },
                        enabled = !uiState.authBusy,
                    ) { Text("退出登录") }
                }
                Spacer(Modifier.height(8.dp))
                OutlinedButton(
                    onClick = { clearCloudResult = null; showClearCloudDialog = true },
                    enabled = uiState.syncEndpoint.isNotBlank() && !cloudActionBusy,
                ) {
                    Text(if (cloudActionBusy) "正在清除…" else "清除云端同步数据")
                }
                clearCloudResult?.let { msg ->
                    Spacer(Modifier.height(6.dp))
                    Text(text = msg, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.primary)
                }
            } else {
                Text("登录账号后启用双向同步与路线 A 聊天", fontWeight = FontWeight.Medium)
                Spacer(Modifier.height(8.dp))
                OutlinedTextField(
                    value = accountIdDraft,
                    onValueChange = { accountIdDraft = it; authMessage = null },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text("账号 ID（UUID）") },
                    placeholder = { Text("00000000-0000-0000-0000-000000000001") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Ascii),
                )
                Spacer(Modifier.height(8.dp))
                OutlinedTextField(
                    value = passwordDraft,
                    onValueChange = { passwordDraft = it; authMessage = null },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text("密码（至少 12 个字符）") },
                    singleLine = true,
                    visualTransformation = if (showPassword) VisualTransformation.None else PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                    trailingIcon = {
                        TextButton(onClick = { showPassword = !showPassword }) {
                            Text(if (showPassword) "隐藏" else "显示")
                        }
                    },
                )
                Spacer(Modifier.height(8.dp))
                OutlinedTextField(
                    value = deviceNameDraft,
                    onValueChange = { if (it.length <= 32) deviceNameDraft = it },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text("设备名称") },
                    singleLine = true,
                )
                Spacer(Modifier.height(10.dp))
                Button(
                    onClick = {
                        authMessage = null
                        val pwd = passwordDraft
                        scope.launch {
                            val err = repository.login(
                                rawAccountId = accountIdDraft,
                                password = pwd,
                                deviceName = deviceNameDraft,
                                rawEndpoint = endpointDraft.ifBlank { null },
                            )
                            if (err == null) {
                                // 安全要求：登录成功立即清空密码输入框内存 state
                                passwordDraft = ""
                                accountIdDraft = accountIdDraft.trim().lowercase()
                            } else {
                                authMessage = err
                            }
                        }
                    },
                    enabled = !uiState.authBusy,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(if (uiState.authBusy) "正在登录…" else "登录并开启同步")
                }
                if (uiState.authBusy) {
                    Spacer(Modifier.height(6.dp))
                    LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                }
                authMessage?.let { msg ->
                    Spacer(Modifier.height(6.dp))
                    Text(text = msg, style = MaterialTheme.typography.bodySmall, color = Color(0xFF9A2E1F))
                }
            }

            Spacer(Modifier.height(12.dp))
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
        }

        // 3) 高级设置：自定义服务地址（默认内测白名单精确锁定，其它公网仅 https://）
        SectionCard(title = "高级设置（自定义服务地址）") {
            OutlinedTextField(
                value = endpointDraft,
                onValueChange = {
                    endpointDraft = it
                    endpointError = null
                },
                modifier = Modifier.fillMaxWidth(),
                label = { Text("同步服务地址（https:// 或内测白名单）") },
                placeholder = { Text("http://119.91.31.134:8787 或 https://sync.example.com") },
                singleLine = true,
                isError = endpointError != null,
                supportingText = {
                    val error = endpointError
                    Text(
                        text = error ?: if (BuildConfig.ALLOW_CLEARTEXT_LOOPBACK) {
                            "内测白名单仅放行精确 http://119.91.31.134:8787；自定义公网/局域网须用 https://；debug 构建额外允许回环 http://"
                        } else {
                            "内测白名单仅放行精确 http://119.91.31.134:8787；其它公网/局域网仅允许 https://"
                        },
                    )
                },
            )
            Spacer(Modifier.height(8.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Button(onClick = {
                    endpointError = repository.updateEndpoint(endpointDraft)
                }) {
                    Text("保存并校验")
                }
                OutlinedButton(onClick = {
                    repository.useDefaultEndpoint()
                }) {
                    Text("恢复内测默认")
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
            Text(
                text = "更换或清除服务地址会自动重置同步游标、清单缓存与「上次同步时间」（保留本机已有待办，避免旧游标漏拉）。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        // 4) 隐私与数据
        SectionCard(title = "隐私与数据") {
            Text(
                text = "• 待办同步仅上传标题、完成状态与时间字段，以及清单的 id/name/kind/route；不上传剪贴板、通知、文件路径或任何凭据。\n" +
                    "• 令牌使用 Android Keystore AES-GCM 加密保存，allowBackup=false，不写日志。\n" +
                    "• 聊天采用路线 A 纯内存中继：不建聊天表、手机与服务端均不落盘聊天正文，PC 离线不做离线漫游；进程退出或退出登录后聊天立即清空。\n" +
                    "• 客户端仅使用登录后签发的设备令牌访问 /v1/ 业务接口，不接触服务端 APP_SECRET。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        // 5) 关于
        SectionCard(title = "关于") {
            Text(
                text = "Maltese 待办 ${BuildConfig.VERSION_NAME}（Android · 2.1.2 功能构建）",
                style = MaterialTheme.typography.bodyMedium,
            )
            Text(
                text = "同步与聊天协议：docs/android-todo-sync-protocol.md；本 APK 为本地调试构建（versionName 未升），未配置发布签名。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }

    // 登出二次确认
    if (showLogoutDialog) {
        AlertDialog(
            onDismissRequest = { showLogoutDialog = false },
            title = { Text("退出登录") },
            text = {
                Text("退出后将撤销本设备的设备令牌，并清除本账号在本机的缓存与未同步队列（不影响电脑端数据），且清空内存中的聊天内容。")
            },
            confirmButton = {
                TextButton(onClick = {
                    showLogoutDialog = false
                    scope.launch {
                        repository.logout()
                        passwordDraft = ""
                    }
                }) { Text("确认退出") }
            },
            dismissButton = {
                TextButton(onClick = { showLogoutDialog = false }) { Text("取消") }
            },
        )
    }

    // QA D6 清除云端同步数据二次确认（两种明确处理方式）
    if (showClearCloudDialog) {
        AlertDialog(
            onDismissRequest = { if (!cloudActionBusy) showClearCloudDialog = false },
            title = { Text("清除云端同步数据") },
            text = {
                Text("此操作会删除服务端保存的本账号全部同步待办（不可撤销），其它已同步设备下次同步也会提示云端已清空。请选择本机数据的处理方式：")
            },
            confirmButton = {
                TextButton(
                    enabled = !cloudActionBusy,
                    onClick = {
                        cloudActionBusy = true
                        scope.launch {
                            val err = repository.deleteCloudData(alsoClearLocal = true)
                            cloudActionBusy = false
                            showClearCloudDialog = false
                            clearCloudResult = err ?: "已清空云端与本机同步数据"
                        }
                    },
                ) { Text("清空云端与本机") }
            },
            dismissButton = {
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    TextButton(
                        enabled = !cloudActionBusy,
                        onClick = {
                            cloudActionBusy = true
                            scope.launch {
                                val err = repository.deleteCloudData(alsoClearLocal = false)
                                cloudActionBusy = false
                                showClearCloudDialog = false
                                clearCloudResult = err ?: "已清空云端数据；本机待办已保留并暂停自动上传，可在待办页选择是否重新上传"
                            }
                        },
                    ) { Text("仅清云端（保留本机）") }
                    TextButton(enabled = !cloudActionBusy, onClick = { showClearCloudDialog = false }) { Text("取消") }
                }
            },
        )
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
