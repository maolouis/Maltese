package com.maltese.pet

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import com.maltese.pet.ui.MalteseApp
import com.maltese.pet.ui.theme.MalteseTheme

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            MalteseTheme {
                MalteseApp()
            }
        }
    }
}