# Maltese Android 客户端（T-45 · 2.1.1 MVP 骨架）

原生 Kotlin + Jetpack Compose 的最小 Android 工程：待办列表（离线优先 + 同步状态/断线提示）、桌面小组件占位（`AppWidgetProvider`）、移动插件选择页占位，以及与桌面端待办同步协议的完整客户端协议层与 JVM 单测。

- 协议契约：[`docs/android-todo-sync-protocol.md`](../docs/android-todo-sync-protocol.md)
- 预研与边界：`docs/research-android-link.md`；基础聊天按预研结论延期至 2.1.2+，本期不做。
- 本模块 `versionName = 0.1.0-mvp`、`versionCode = 1`（仅 MVP 展示版本；未改动仓库 `package.json` / `tauri.conf.json` / `Cargo.toml` 的发布版本号）。

## 工具链与全 F 盘环境

| 项 | 路径 |
| --- | --- |
| JDK 17（Microsoft OpenJDK 17.0.21.1） | `F:\Android\jdk-17` |
| Android SDK（cmdline-tools 24.0、platform-tools 37.0.3、android-34、build-tools 34.0.0） | `F:\Android\sdk` |
| Gradle 用户目录（依赖/构建缓存/wrapper 分发） | `F:\Android\gradle-home` |
| Android 用户目录（adbkey / Android CLI 缓存） | `F:\Android\.android` |
| AVD 目录 | `F:\Android\avd` |
| 构建临时目录 | `F:\temp\t45-apk-20261222\tmp` |

上述 `JAVA_HOME` / `ANDROID_HOME` / `ANDROID_SDK_ROOT` / `GRADLE_USER_HOME` / `ANDROID_AVD_HOME` / `ANDROID_USER_HOME` 已持久化到用户级 `HKCU\Environment`。在旧终端中首次构建前先设置（PowerShell 示例）：

```powershell
$env:JAVA_HOME='F:\Android\jdk-17'; $env:ANDROID_HOME='F:\Android\sdk'; $env:ANDROID_SDK_ROOT='F:\Android\sdk'
$env:GRADLE_USER_HOME='F:\Android\gradle-home'; $env:ANDROID_AVD_HOME='F:\Android\avd'; $env:ANDROID_USER_HOME='F:\Android\.android'
$env:TEMP='F:\temp\t45-apk-20261222\tmp'; $env:TMP='F:\temp\t45-apk-20261222\tmp'
$env:Path="F:\Android\jdk-17\bin;F:\Android\sdk\platform-tools;$env:Path"
```

> 系统原有 Oracle Java 8 未卸载、未被覆盖：默认 `java` 仍是 1.8.0_451（机器 PATH 在前）；Gradle/AGP 读取 `JAVA_HOME`（JDK 17），`javac` 也解析到 JDK 17。

## 版本固定

| 组件 | 版本 |
| --- | --- |
| Gradle（wrapper） | 8.9（`gradle/wrapper/gradle-wrapper.properties`） |
| Android Gradle Plugin | 8.7.3（`gradle/libs.versions.toml`） |
| Kotlin / Compose Compiler / Serialization 插件 | 2.0.21 |
| Compose BOM | 2024.09.03（Material 3） |
| compileSdk / targetSdk / minSdk | 34 / 34 / 26 |
| buildToolsVersion | 34.0.0（显式固定，复用已安装 SDK） |
| OkHttp / kotlinx.serialization / DataStore / WorkManager | 4.12.0 / 1.7.3 / 1.1.1 / 2.9.1 |

## 构建与验证

```powershell
cd android
.\gradlew.bat assembleDebug       # 产出 app\build\outputs\apk\debug\app-debug.apk
.\gradlew.bat testDebugUnitTest   # JVM 单测（协议序列化 / LWW 合并 / 端点策略 / HTTP 客户端）
```

- 不需要 `local.properties`（`ANDROID_HOME` 已指向 `F:\Android\sdk`）；即使生成也不入库。
- 首次构建需联网下载 Gradle 分发包与 AndroidX/AGP/Kotlin 依赖，全部落在 `GRADLE_USER_HOME=F:\Android\gradle-home`；debug 签名用的 `debug.keystore` 位于 `F:\Android\.android\debug.keystore`。
- 注：AGP 内嵌的 analytics 组件仍会在 `%USERPROFILE%\.android\analytics.settings` 写一个 127 字节的匿名统计关闭标记（`hasOptedIn:false`），与 SDK / 依赖 / 缓存无关，其余 Android 产物均在 F 盘。

## 目录结构

```
android/
├── gradlew / gradlew.bat / gradle/wrapper/   # Gradle wrapper（固定 8.9）
├── gradle/libs.versions.toml                  # 版本目录
├── settings.gradle.kts / build.gradle.kts / gradle.properties
└── app/
    ├── build.gradle.kts
    └── src/
        ├── main/
        │   ├── AndroidManifest.xml            # allowBackup=false、usesCleartextTraffic=false、小组件 receiver
        │   ├── res/                           # 品牌色主题、strings、图标、小组件布局/配置、network_security_config
        │   └── java/com/maltese/pet/
        │       ├── MalteseApplication.kt / MainActivity.kt
        │       ├── sync/                      # 纯协议层：DTO、LWW 合并、端点策略、OkHttp 客户端、状态
        │       ├── data/                      # TodoRepository（DataStore + outbox + 同步状态机）、MobilePlugins
        │       ├── widget/TodoWidgetProvider.kt   # 桌面小组件占位（计数 + 同步状态 + 点击进 App）
        │       ├── work/TodoSyncWorker.kt     # WorkManager 周期同步（30 分钟、仅已配置且联网）
        │       └── ui/                        # Compose：待办 / 插件 / 我的（含主题与状态文案）
        ├── debug/res/xml/network_security_config.xml  # 仅 debug 允许回环 http（10.0.2.2/127.0.0.1/localhost）
        └── test/java/com/maltese/pet/sync/    # JVM 单测（无 Robolectric）
```

## 当前功能（MVP 骨架）

- **主界面「待办」**：待办列表（未完成在前）、新增、勾选完成/取消、空态、加载态；顶部同步状态卡 + 离线提示条（未配置 / 已配置未同步 / 同步中 / 已同步含时间 / 同步失败含重试与 `retry_after`）。所有操作离线可用并持久化到 DataStore。
- **「插件」**：移动端能力列表占位 —— 内置「待办」「小狗桌面小组件（占位）」+ 3 个占位插件开关（video-automation / relation / orca-monitor，**默认全部关闭**、仅本机占位、不加载任何插件代码）。
- **「我的」**：同步服务地址配置与校验（`EndpointPolicy`：https-only；仅 debug 允许回环 `http://`；拒绝 userinfo/query/fragment）、清除、立即同步、状态展示、隐私说明与版本。
- **桌面小组件**：`TodoWidgetProvider` + RemoteViews（`LinearLayout` + 3 个 `TextView`），显示「待完成 N 条」与同步状态，点击打开 `MainActivity`；缓存未命中时显示默认文案。**关键帧动画（ViewFlipper）留待 S10 迭代**。
- **同步协议层**：`/v1/sync/snapshot`、`/v1/sync/todos`、`/v1/sync/todos/push`、`/v1/sync/mobile-manifest`、`DELETE /v1/sync/data` 的 DTO 与 OkHttp 客户端；LWW 合并、墓碑、outbox 批次（≤20）、16KB 体积校验、时钟偏差提示。
- **安全基线**：不硬编码端点/密钥（`DEFAULT_SYNC_BASE_URL=""`）；`allowBackup=false`；不开放任何本机端口；release 禁止明文，debug 仅回环白名单。应用清单仅声明 `INTERNET` + `ACCESS_NETWORK_STATE` 两个权限；合并后的 APK 另含 WorkManager 2.9.1 / androidx.core 库自带的 `WAKE_LOCK`、`RECEIVE_BOOT_COMPLETED`、`FOREGROUND_SERVICE` 与 `com.maltese.pet.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`（仅用于周期同步任务，不启动前台服务、不接入推送）。

## 已知限制 / 后续阶段

- **登录与设备令牌**：未接入（`currentDeviceToken()` 恒为 `null`）→ 未登录时不发起任何网络请求；配置端点后点「立即同步」会显示"尚未绑定设备令牌"提示。S7 接入 `/v2/auth/login` + Android Keystore 加密令牌。
- **服务端 `/v1/sync/*`**：`relation-worker` 尚未实现（需先获批 schema 红线）；本工程按契约完成客户端协议层与单测。
- **小组件动画**：当前为静态占位（计数 + 状态）；`ViewFlipper` 待机/开心帧动画与抽帧 PNG 属 S10。
- **未配置发布签名/混淆/推送**；未接入 FCM/厂商推送；不含聊天功能（2.1.2+）。