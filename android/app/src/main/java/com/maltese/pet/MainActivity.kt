package com.maltese.pet

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.maltese.pet.ui.MalteseApp
import com.maltese.pet.ui.theme.MalteseTheme
import kotlinx.coroutines.flow.MutableStateFlow

/** 主 Activity：Manifest `singleTop`，小组件点击回到已有实例时通过 `onNewIntent` 更新 deep-link 状态流。 */
class MainActivity : ComponentActivity() {

    private val launchIntents = MutableStateFlow<Intent?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        launchIntents.value = intent
        setContent {
            MalteseTheme {
                val currentIntent = launchIntents.collectAsStateWithLifecycle().value
                MalteseApp(launchIntent = currentIntent)
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        launchIntents.value = intent
    }
}
