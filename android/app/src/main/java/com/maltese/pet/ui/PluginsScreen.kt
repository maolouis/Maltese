package com.maltese.pet.ui

import android.widget.Toast
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.maltese.pet.R
import com.maltese.pet.data.MobilePlugins
import com.maltese.pet.data.TodoUiState
import com.maltese.pet.sync.MobileManifestEntry

/**
 * 插件页（QA D11 / RESEARCH S6）：
 * - **真实渲染服务端同步的 `uiState.manifestEntries`**（来自 `/v1/sync/mobile-manifest`），彻底删除旧的 3 个假占位开关；
 * - 点击 `route == "todo"` 跳转真实待办 Tab；其它非 todo 路由显示说明并提示仅桌面端可用（绝不闪退）；
 * - 空态显示「桌面还没有启用的手机插件」+「立即刷新」按钮，手动拉取最新清单；登录未同步时显示同步引导。
 */
@Composable
fun PluginsScreen(
    uiState: TodoUiState,
    onOpenRoute: (String) -> Unit,
    onRefreshManifest: (onDone: (Boolean) -> Unit) -> Unit,
) {
    val context = LocalContext.current
    var refreshing by remember { mutableStateOf(false) }

    fun triggerRefresh() {
        if (refreshing) return
        refreshing = true
        onRefreshManifest { ok ->
            refreshing = false
            Toast.makeText(
                context,
                if (ok) "已刷新插件清单" else "刷新未完成：请确认已登录、网络正常且服务端已开通同步接口",
                Toast.LENGTH_SHORT,
            ).show()
        }
    }

    val activeTodoCount = uiState.todos.count { !it.completed }

    LazyColumn(
        modifier = Modifier.fillMaxSize().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
        contentPadding = PaddingValues(bottom = 16.dp),
    ) {
        item {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text("移动端能力清单", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                    Spacer(Modifier.height(4.dp))
                    Text(
                        text = "显示桌面端同步到手机的插件清单（/v1/sync/mobile-manifest）。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                OutlinedButton(onClick = { triggerRefresh() }, enabled = !refreshing) {
                    Icon(Icons.Default.Refresh, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(4.dp))
                    Text(if (refreshing) "刷新中…" else "刷新清单")
                }
            }
        }

        // 清单非空但当前清单未包含 todo 时，也保留内置待办入口便于用户使用基础功能
        if (uiState.manifestEntries.isEmpty()) {
            item {
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = MaterialTheme.colorScheme.surfaceVariant,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(modifier = Modifier.padding(20.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                        Icon(
                            painter = painterResource(id = R.drawable.ic_widget_dog),
                            contentDescription = null,
                            tint = Color.Unspecified,
                            modifier = Modifier.size(56.dp),
                        )
                        Spacer(Modifier.height(10.dp))
                        Text(
                            text = if (!uiState.isLoggedIn) "登录并同步后展示手机插件" else "桌面还没有启用的手机插件",
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Spacer(Modifier.height(6.dp))
                        Text(
                            text = if (!uiState.isLoggedIn) {
                                "请先到「我的」登录同一账号并开启同步；登录后此处会展示桌面端推送到手机的插件清单。"
                            } else {
                                "当前云端清单为空。在桌面端勾选允许同步到手机的插件后，点击「立即刷新」即可看到；下方也可直接进入内置待办。"
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        Spacer(Modifier.height(12.dp))
                        Button(onClick = { triggerRefresh() }, enabled = !refreshing && uiState.isLoggedIn) {
                            Text(if (refreshing) "正在刷新…" else "立即刷新")
                        }
                        Spacer(Modifier.height(8.dp))
                        OutlinedButton(onClick = { onOpenRoute(MobilePlugins.ROUTE_TODO) }) {
                            Text("打开内置待办")
                        }
                    }
                }
            }
        } else {
            items(uiState.manifestEntries, key = { it.id + ":" + it.route }) { entry ->
                ManifestEntryRow(
                    entry = entry,
                    activeTodoCount = activeTodoCount,
                    onClick = { onOpenRoute(entry.route) },
                )
            }
        }

        item {
            Spacer(Modifier.height(4.dp))
            Text(
                text = "隐私说明：插件清单只包含 id / 名称 / 类型 / 路由，不同步插件 HTML、命令、设置或凭据。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

@Composable
private fun ManifestEntryRow(
    entry: MobileManifestEntry,
    activeTodoCount: Int,
    onClick: () -> Unit,
) {
    val isTodoRoute = MobilePlugins.resolveRouteTarget(entry.route) is MobilePlugins.RouteTarget.TodoTab
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = MaterialTheme.colorScheme.surfaceVariant,
        modifier = Modifier.fillMaxWidth().clickable(onClick = onClick),
    ) {
        Row(modifier = Modifier.padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(modifier = Modifier.weight(1f).padding(end = 8.dp)) {
                Text(entry.name, fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.bodyLarge)
                Spacer(Modifier.height(2.dp))
                Text(
                    text = MobilePlugins.entrySubtitle(entry.kind, entry.route),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                if (isTodoRoute) {
                    Spacer(Modifier.height(4.dp))
                    Text(
                        text = "本机待完成 $activeTodoCount 条",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.primary,
                        fontWeight = FontWeight.Medium,
                    )
                }
            }
            Text(
                text = if (isTodoRoute) "进入 ›" else "›",
                fontWeight = FontWeight.Bold,
                color = MaterialTheme.colorScheme.primary,
                style = MaterialTheme.typography.titleMedium,
            )
        }
    }
}
