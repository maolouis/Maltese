package com.maltese.pet.ui

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.widget.Toast
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import com.maltese.pet.R
import com.maltese.pet.widget.PinEvaluation
import com.maltese.pet.widget.PinWidgetResult
import com.maltese.pet.widget.TodoWidgetProvider
import com.maltese.pet.widget.WidgetPinHelper
import com.maltese.pet.widget.WidgetSlotModel
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** 小组件 pin 控制器（前后实例差集复检，绝不谎报「已添加成功」，S8）。 */
class WidgetPinUiController {
    var boundCount by mutableStateOf(0)
        private set
    var statusNote by mutableStateOf<String?>(null)
        private set
    var showManualDialog by mutableStateOf(false)
    var manualDialogExtra by mutableStateOf<String?>(null)
        private set

    private var beforeIds: List<Int> = emptyList()

    fun refreshBoundCount(context: Context) {
        boundCount = TodoWidgetProvider.boundInstanceCount(context)
    }

    fun openManualGuide(extra: String? = null) {
        manualDialogExtra = extra
        showManualDialog = true
    }

    fun requestAdd(context: Context, scope: CoroutineScope) {
        val appContext = context.applicationContext
        beforeIds = currentWidgetIds(appContext)
        refreshBoundCount(appContext)
        when (val result = WidgetPinHelper.requestPinToHome(appContext)) {
            is PinWidgetResult.Unsupported -> {
                openManualGuide("当前桌面不支持一键请求添加小组件，请按以下步骤手动添加：")
            }
            is PinWidgetResult.Failed -> {
                // 不谎报已添加：诚实说明原因并给出手动教程
                openManualGuide("桌面启动器未直接完成一键添加（${result.reason}）。请按以下步骤手动添加，或稍后重试：")
            }
            is PinWidgetResult.Requested -> {
                Toast.makeText(appContext, "请在桌面弹窗中确认添加小组件", Toast.LENGTH_LONG).show()
                statusNote = "请在桌面弹窗中确认添加；确认后回到本页会自动刷新实例数。"
                scope.launch {
                    delay(3_000L)
                    val ok3s = recheckAdded(appContext, finalCheck = false)
                    if (!ok3s) {
                        delay(7_000L)
                        recheckAdded(appContext, finalCheck = true)
                    }
                }
            }
        }
    }

    private fun recheckAdded(context: Context, finalCheck: Boolean): Boolean {
        val afterIds = currentWidgetIds(context)
        refreshBoundCount(context)
        return when (val eval = WidgetSlotModel.evaluatePinOutcome(beforeIds, afterIds, requestAccepted = true, finalCheck = finalCheck)) {
            is PinEvaluation.Added -> {
                statusNote = "已添加到桌面（新增 ${eval.newIds.size} 个小组件）。"
                true
            }
            PinEvaluation.NotAddedAfterCheck -> {
                statusNote = "未检测到新添加的小组件（可能取消了桌面确认弹窗），可重试上方按钮或查看手动添加教程。"
                false
            }
            else -> false
        }
    }

    private fun currentWidgetIds(context: Context): List<Int> = runCatching {
        val manager = AppWidgetManager.getInstance(context) ?: return emptyList()
        manager.getAppWidgetIds(ComponentName(context, TodoWidgetProvider::class.java)).toList()
    }.getOrDefault(emptyList())
}

@Composable
fun rememberWidgetPinController(): WidgetPinUiController {
    return remember { WidgetPinUiController() }
}

/** 降级/手动添加引导弹窗（所有机型通用，含国产 ROM 常见入口别名说明）。 */
@Composable
fun WidgetPinGuideDialog(controller: WidgetPinUiController) {
    if (controller.showManualDialog) {
        AlertDialog(
            onDismissRequest = { controller.showManualDialog = false },
            title = { Text("如何添加 Maltese 桌面小组件") },
            text = {
                Column {
                    val extra = controller.manualDialogExtra
                    if (!extra.isNullOrBlank()) {
                        Text(
                            text = extra,
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.primary,
                            fontWeight = FontWeight.Medium,
                        )
                        Spacer(Modifier.height(8.dp))
                    }
                    Text(text = WidgetPinHelper.MANUAL_GUIDE_FULL, style = MaterialTheme.typography.bodyMedium)
                }
            },
            confirmButton = {
                TextButton(onClick = { controller.showManualDialog = false }) {
                    Text("知道了")
                }
            },
        )
    }
}

/**
 * 待办页顶部醒目引导卡（spec：小狗 + 文案 + 实心按钮「添加桌面小组件」+ 已绑定实例数 + 查看添加方法）。
 */
@Composable
fun WidgetPromoCard(
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val controller = rememberWidgetPinController()

    androidx.lifecycle.compose.LifecycleEventEffect(
        androidx.lifecycle.Lifecycle.Event.ON_RESUME,
    ) { controller.refreshBoundCount(context) }

    Surface(
        shape = RoundedCornerShape(14.dp),
        color = MaterialTheme.colorScheme.primaryContainer,
        modifier = modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(
                    painter = painterResource(id = R.drawable.ic_widget_dog),
                    contentDescription = null,
                    tint = androidx.compose.ui.graphics.Color.Unspecified,
                    modifier = Modifier.size(38.dp),
                )
                Spacer(Modifier.width(10.dp))
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "把待办放到手机桌面",
                        fontWeight = FontWeight.Bold,
                        style = MaterialTheme.typography.titleSmall,
                    )
                    Text(
                        text = if (controller.boundCount > 0) {
                            "已添加 ${controller.boundCount} 个小组件 · 点下方按钮可再添加"
                        } else {
                            "添加后不用打开 App 也能看小狗和待办"
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                IconButton(onClick = onDismiss, modifier = Modifier.size(28.dp)) {
                    Icon(Icons.Default.Close, contentDescription = "关闭引导提示", modifier = Modifier.size(18.dp))
                }
            }
            Spacer(Modifier.height(8.dp))
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(onClick = { controller.openManualGuide(null) }) {
                    Text("查看添加方法")
                }
                Spacer(Modifier.width(8.dp))
                Button(onClick = { controller.requestAdd(context, scope) }) {
                    Text("添加桌面小组件")
                }
            }
            controller.statusNote?.let { note ->
                Spacer(Modifier.height(6.dp))
                Text(text = note, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }

    WidgetPinGuideDialog(controller)
}

/** 「我的/SettingsScreen」顶部常驻「桌面小组件」卡：按钮「添加桌面小组件」+ 当前实例数 + 手动教程。 */
@Composable
fun WidgetSettingsCard(modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val controller = rememberWidgetPinController()

    androidx.lifecycle.compose.LifecycleEventEffect(
        androidx.lifecycle.Lifecycle.Event.ON_RESUME,
    ) { controller.refreshBoundCount(context) }

    Surface(
        shape = RoundedCornerShape(14.dp),
        color = MaterialTheme.colorScheme.surfaceVariant,
        modifier = modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(
                    painter = painterResource(id = R.drawable.ic_widget_dog),
                    contentDescription = null,
                    tint = androidx.compose.ui.graphics.Color.Unspecified,
                    modifier = Modifier.size(32.dp),
                )
                Spacer(Modifier.width(8.dp))
                Column {
                    Text("桌面小组件", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                    Text(
                        text = "当前桌面已添加 ${controller.boundCount} 个 Maltese 小组件",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            Spacer(Modifier.height(10.dp))
            Button(
                onClick = { controller.requestAdd(context, scope) },
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text("添加桌面小组件")
            }
            Spacer(Modifier.height(6.dp))
            OutlinedButton(
                onClick = { controller.openManualGuide(null) },
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text("手动添加图文教程")
            }
            Spacer(Modifier.height(8.dp))
            Text(
                text = WidgetPinHelper.MANUAL_GUIDE_SHORT,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            controller.statusNote?.let { note ->
                Spacer(Modifier.height(6.dp))
                Text(text = note, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.primary)
            }
        }
    }

    WidgetPinGuideDialog(controller)
}
