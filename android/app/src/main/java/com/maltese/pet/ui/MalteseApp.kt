package com.maltese.pet.ui

import android.content.Intent
import android.widget.Toast
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Build
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Email
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.maltese.pet.MalteseApplication
import com.maltese.pet.data.MobilePlugins
import com.maltese.pet.data.TodoRepository
import com.maltese.pet.widget.WidgetSlotModel

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MalteseApp(launchIntent: Intent? = null) {
    val context = LocalContext.current
    val repository = remember { TodoRepository.getInstance(context) }
    val chatStore = remember { (context.applicationContext as MalteseApplication).chatSessionStore }
    val uiState by repository.state.collectAsStateWithLifecycle()
    val chatUiState by chatStore.state.collectAsStateWithLifecycle()

    var selectedTab by rememberSaveable { mutableStateOf(MainTab.Todo) }
    var focusAddSignal by remember { mutableStateOf(0) }
    var highlightTodoId by remember { mutableStateOf<String?>(null) }

    // QA D5：每次 ON_RESUME 生命周期事件都触发 onForeground（从桌面/其它 App 切回也会立即拉取，不再只首次触发）
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
        repository.onForeground()
    }

    // 小组件深链：解析 EXTRA_OPEN_TAB / EXTRA_TODO_ID / EXTRA_FOCUS_ADD（singleTop onNewIntent 也会触发）
    LaunchedEffect(launchIntent) {
        val intent = launchIntent ?: return@LaunchedEffect
        val tabValue = intent.getStringExtra(WidgetSlotModel.EXTRA_OPEN_TAB)
        val targetTab = MainTab.fromWidgetTab(tabValue) ?: MainTab.Todo
        selectedTab = targetTab
        if (targetTab == MainTab.Todo) {
            if (intent.getBooleanExtra(WidgetSlotModel.EXTRA_FOCUS_ADD, false)) {
                focusAddSignal++
            }
            highlightTodoId = intent.getStringExtra(WidgetSlotModel.EXTRA_TODO_ID)
        }
    }

    // 账号切换或登出时清空上一账号的内存聊天正文（纯内存零落库边界；首次组合不重复清空）
    var lastAccountId by remember { mutableStateOf<String?>(uiState.accountId) }
    LaunchedEffect(uiState.accountId) {
        if (uiState.accountId != lastAccountId) {
            lastAccountId = uiState.accountId
            chatStore.onAccountChanged()
        }
    }

    // 聊天 Tab 前台可见时才轮询（每 1s）；切走 Tab 或 Activity 退到后台立即停止
    val lifecycleOwner = androidx.lifecycle.compose.LocalLifecycleOwner.current
    val lifecycleState by lifecycleOwner.lifecycle.currentStateFlow.collectAsStateWithLifecycle()
    LaunchedEffect(selectedTab, lifecycleState, uiState.accountId) {
        if (selectedTab == MainTab.Chat && lifecycleState.isAtLeast(Lifecycle.State.STARTED)) {
            chatStore.startPolling()
        } else {
            chatStore.stopPolling()
        }
    }
    DisposableEffect(Unit) {
        onDispose { chatStore.stopPolling() }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(if (selectedTab == MainTab.Chat) "和小狗聊天" else "Maltese") },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.primaryContainer,
                    titleContentColor = MaterialTheme.colorScheme.onPrimaryContainer,
                ),
            )
        },
        bottomBar = {
            NavigationBar {
                NavigationBarItem(
                    selected = selectedTab == MainTab.Todo,
                    onClick = { selectedTab = MainTab.Todo },
                    icon = { Icon(Icons.Default.Check, contentDescription = null) },
                    label = { Text("待办") },
                )
                NavigationBarItem(
                    selected = selectedTab == MainTab.Chat,
                    onClick = { selectedTab = MainTab.Chat },
                    icon = { Icon(Icons.Default.Email, contentDescription = null) },
                    label = { Text("聊天") },
                )
                NavigationBarItem(
                    selected = selectedTab == MainTab.Plugins,
                    onClick = { selectedTab = MainTab.Plugins },
                    icon = { Icon(Icons.Default.Build, contentDescription = null) },
                    label = { Text("插件") },
                )
                NavigationBarItem(
                    selected = selectedTab == MainTab.Me,
                    onClick = { selectedTab = MainTab.Me },
                    icon = { Icon(Icons.Default.Settings, contentDescription = null) },
                    label = { Text("我的") },
                )
            }
        },
    ) { innerPadding ->
        Box(modifier = Modifier.padding(innerPadding).fillMaxSize()) {
            when (selectedTab) {
                MainTab.Todo -> TodoScreen(
                    uiState = uiState,
                    onAdd = repository::addTodo,
                    onToggle = repository::toggleTodo,
                    onDelete = repository::deleteTodo,
                    focusAddSignal = focusAddSignal,
                    highlightTodoId = highlightTodoId,
                    onNavigateSettings = { selectedTab = MainTab.Me },
                    onDismissWidgetPromo = { repository.setWidgetGuideDismissed(true) },
                    onKeepCloudEmpty = { repository.resolveCloudClearChoice(true) },
                    onReuploadLocalChanges = { repository.resolveCloudClearChoice(false) },
                    onConfirmGuestImport = repository::confirmGuestImport,
                )
                MainTab.Chat -> ChatScreen(
                    uiState = chatUiState,
                    isLoggedIn = uiState.isLoggedIn,
                    onSend = { text -> chatStore.send(text) },
                    onRefresh = { chatStore.refreshNow() },
                    onNavigateSettings = { selectedTab = MainTab.Me },
                )
                MainTab.Plugins -> PluginsScreen(
                    uiState = uiState,
                    onOpenRoute = { route ->
                        when (MobilePlugins.resolveRouteTarget(route)) {
                            is MobilePlugins.RouteTarget.TodoTab -> selectedTab = MainTab.Todo
                            is MobilePlugins.RouteTarget.UnsupportedRoute -> {
                                Toast.makeText(
                                    context,
                                    "路由「$route」的页面仅桌面端提供，手机端不支持打开",
                                    Toast.LENGTH_SHORT,
                                ).show()
                            }
                        }
                    },
                    onRefreshManifest = { done -> repository.refreshManifest(done) },
                )
                MainTab.Me -> SettingsScreen(uiState = uiState, repository = repository)
            }
        }
    }
}
