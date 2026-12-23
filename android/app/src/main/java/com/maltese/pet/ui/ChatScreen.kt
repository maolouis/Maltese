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
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.maltese.pet.R
import com.maltese.pet.chat.ChatBubble
import com.maltese.pet.chat.ChatLogic
import com.maltese.pet.chat.ChatUiState

@Composable
fun ChatScreen(
    uiState: ChatUiState,
    isLoggedIn: Boolean,
    onSend: (String) -> Unit,
    onRefresh: () -> Unit,
    onNavigateSettings: () -> Unit,
) {
    var draft by rememberSaveable { mutableStateOf("") }
    val listState = rememberLazyListState()

    LaunchedEffect(uiState.messages.size, uiState.messages.lastOrNull()?.displayText?.length) {
        if (uiState.messages.isNotEmpty()) {
            runCatching { listState.animateScrollToItem(uiState.messages.size - 1) }
        }
    }

    Column(
        modifier = Modifier.fillMaxSize().padding(horizontal = 16.dp),
    ) {
        Spacer(Modifier.height(12.dp))

        // PC 在线状态与「电脑不在线，无法回复」醒目提示卡
        val offline = uiState.pcOnline == false || uiState.banner == ChatLogic.PC_OFFLINE_MESSAGE
        val bannerBg = when {
            offline -> Color(0xFFFFEBD6)
            uiState.pcOnline == true -> Color(0xFFDDF3E4)
            else -> Color(0xFFF1F4F0)
        }
        Surface(
            shape = RoundedCornerShape(14.dp),
            color = bannerBg,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(modifier = Modifier.padding(12.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(modifier = Modifier.weight(1f)) {
                        when {
                            offline -> Text(
                                text = ChatLogic.PC_OFFLINE_MESSAGE,
                                fontWeight = FontWeight.Bold,
                                style = MaterialTheme.typography.bodyLarge,
                                color = Color(0xFF8C3B06),
                            )
                            uiState.pcOnline == true -> Text(
                                text = "电脑在线 · 可以和小狗聊天",
                                fontWeight = FontWeight.Bold,
                                style = MaterialTheme.typography.bodyMedium,
                                color = Color(0xFF1E4D32),
                            )
                            else -> Text(
                                text = "待确认电脑在线状态（发送消息后自动检测）",
                                fontWeight = FontWeight.SemiBold,
                                style = MaterialTheme.typography.bodyMedium,
                            )
                        }
                        Spacer(Modifier.height(4.dp))
                        Text(
                            text = if (offline) {
                                "请确认电脑已开机并打开 Maltese 桌面端保持在线；恢复在线后每秒自动检测。不做离线留言漫游。"
                            } else {
                                "路线 A 内存中继：聊天正文只短暂经过内存，不保存云端聊天记录；打字效果为本地模拟流式。"
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        if (uiState.banner != null && !offline) {
                            Spacer(Modifier.height(4.dp))
                            Text(
                                text = uiState.banner ?: "",
                                style = MaterialTheme.typography.bodySmall,
                                color = Color(0xFF8C3B06),
                            )
                        }
                    }
                    OutlinedButton(onClick = onRefresh) {
                        Text("刷新")
                    }
                }
            }
        }

        if (!isLoggedIn) {
            Spacer(Modifier.height(12.dp))
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = MaterialTheme.colorScheme.surfaceVariant,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.padding(12.dp)) {
                    Text("聊天需要先登录账号（与电脑端同一 account_id）", fontWeight = FontWeight.Medium)
                    Spacer(Modifier.height(6.dp))
                    Button(onClick = onNavigateSettings) {
                        Text("去「我的」登录")
                    }
                }
            }
        }

        Spacer(Modifier.height(8.dp))

        if (uiState.messages.isEmpty()) {
            Box(modifier = Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Icon(
                        painter = androidx.compose.ui.res.painterResource(id = R.drawable.ic_widget_dog),
                        contentDescription = null,
                        tint = Color.Unspecified,
                        modifier = Modifier.size(64.dp),
                    )
                    Spacer(Modifier.height(8.dp))
                    Text("和小狗聊聊天吧", fontWeight = FontWeight.SemiBold)
                    Spacer(Modifier.height(4.dp))
                    Text(
                        text = if (offline) "电脑不在线时无法回复，电脑上线后再来找小狗吧" else "小狗会用电脑本机模型回复你",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        } else {
            LazyColumn(
                state = listState,
                modifier = Modifier.weight(1f).fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(8.dp),
                contentPadding = PaddingValues(vertical = 4.dp),
            ) {
                items(uiState.messages, key = { it.id }) { bubble ->
                    ChatBubbleRow(bubble)
                }
            }
        }

        Spacer(Modifier.height(8.dp))
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.fillMaxWidth().padding(bottom = 10.dp),
        ) {
            OutlinedTextField(
                value = draft,
                onValueChange = { draft = it },
                modifier = Modifier.weight(1f),
                placeholder = { Text(if (offline) "电脑不在线，暂无法回复…" else "和小狗说点什么…") },
                maxLines = 3,
                enabled = isLoggedIn,
            )
            Spacer(Modifier.width(8.dp))
            Button(
                onClick = {
                    val text = draft.trim()
                    if (text.isNotEmpty()) {
                        onSend(text)
                        // PC 明确离线时保留草稿，避免用户打字丢失同时看到「电脑不在线，无法回复」
                        if (uiState.pcOnline != false) draft = ""
                    }
                },
                enabled = isLoggedIn && draft.isNotBlank() && !uiState.sending,
            ) {
                if (uiState.sending) {
                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = Color.White)
                } else {
                    Text("发送")
                }
            }
        }
    }
}

@Composable
private fun ChatBubbleRow(bubble: ChatBubble) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = if (bubble.isUser) Arrangement.End else Arrangement.Start,
        verticalAlignment = Alignment.Top,
    ) {
        if (!bubble.isUser) {
            Icon(
                painter = androidx.compose.ui.res.painterResource(id = R.drawable.ic_widget_dog),
                contentDescription = null,
                tint = Color.Unspecified,
                modifier = Modifier.size(30.dp).padding(top = 4.dp),
            )
            Spacer(Modifier.width(6.dp))
        }
        Surface(
            shape = RoundedCornerShape(14.dp),
            color = if (bubble.isUser) Color(0xFFDDF3E4) else Color.White,
            modifier = Modifier.widthIn(max = 300.dp),
        ) {
            Text(
                text = bubble.displayText + if (bubble.isRevealing) "▍" else "",
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                style = MaterialTheme.typography.bodyMedium,
            )
        }
    }
}
