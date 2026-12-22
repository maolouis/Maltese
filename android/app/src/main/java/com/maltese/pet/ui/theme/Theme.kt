package com.maltese.pet.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

// 品牌色：浅绿 / 浅橙（与桌面端视觉一致）
private val MalteseColors = lightColorScheme(
    primary = Color(0xFF5E9C76),
    onPrimary = Color.White,
    primaryContainer = Color(0xFFCDEBD9),
    onPrimaryContainer = Color(0xFF14361F),
    secondary = Color(0xFFB9793E),
    onSecondary = Color.White,
    secondaryContainer = Color(0xFFFFE0C2),
    onSecondaryContainer = Color(0xFF402100),
    background = Color(0xFFFFFDF8),
    onBackground = Color(0xFF1E2A22),
    surface = Color(0xFFFFFDF8),
    onSurface = Color(0xFF1E2A22),
    surfaceVariant = Color(0xFFE8F1EA),
    onSurfaceVariant = Color(0xFF43544A),
    outline = Color(0xFF7B8F82),
)

@Composable
fun MalteseTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = MalteseColors,
        content = content,
    )
}