package com.maltese.pet.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.maltese.pet.data.MobilePluginDescriptor
import com.maltese.pet.data.MobilePlugins

/**
 * 移动插件选择页（占位）：列出支持的移动端能力项与占位插件开关（默认全部关闭）。
 * 2.1.1 MVP 仅做清单级展示；真实插件清单由桌面端勾选后经 /v1/sync/mobile-manifest 同步。
 */
@Composable
fun PluginsScreen(enabledPluginIds: Set<String>, onTogglePlugin: (String, Boolean) -> Unit) {
    LazyColumn(
        modifier = Modifier.fillMaxSize().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
        contentPadding = PaddingValues(bottom = 16.dp),
    ) {
        item {
            Column {
                Text("移动端能力", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                Spacer(Modifier.height(4.dp))
                Text(
                    text = "2.1.1 MVP 为占位页：仅做清单级展示，不加载任何插件代码。移动端插件清单由桌面端勾选后经 /v1/sync/mobile-manifest 同步。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        item {
            BuiltinRow(
                name = "待办",
                description = "待办列表展示、新增、勾选与离线缓存（内置能力，已启用）",
            )
        }
        item {
            BuiltinRow(
                name = "小狗桌面小组件（占位）",
                description = "桌面显示待完成计数与同步状态，点击进入待办；关键帧动画在后续迭代完善",
            )
        }
        items(MobilePlugins.PLACEHOLDER_PLUGINS, key = { it.id }) { plugin ->
            PluginRow(
                descriptor = plugin,
                checked = plugin.id in enabledPluginIds,
                onCheckedChange = { enabled -> onTogglePlugin(plugin.id, enabled) },
            )
        }
        item {
            Text(
                text = "以上插件开关为占位项，默认全部关闭且仅保存在本机；不会同步或加载插件 HTML、命令与任何凭据。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

@Composable
private fun BuiltinRow(name: String, description: String) {
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = MaterialTheme.colorScheme.surfaceVariant,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(modifier = Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(modifier = Modifier.weight(1f).padding(end = 8.dp)) {
                Text(name, fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.bodyLarge)
                Text(
                    text = description,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Text(
                text = "已启用",
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.primary,
            )
        }
    }
}

@Composable
private fun PluginRow(
    descriptor: MobilePluginDescriptor,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = MaterialTheme.colorScheme.surfaceVariant,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(modifier = Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(modifier = Modifier.weight(1f).padding(end = 8.dp)) {
                Text(descriptor.name, fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.bodyLarge)
                Text(
                    text = descriptor.description,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Switch(checked = checked, onCheckedChange = onCheckedChange)
        }
    }
}