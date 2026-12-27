# Maltese Android 客户端（T-70 · 2.1.2 内测版）

原生 Kotlin + Jetpack Compose 的 Maltese 手机伴侣 App（包名 `com.maltese.pet`，应用名 `Maltese`）：四大底部 Tab「待办 / 聊天 / 插件 / 我的」，包含桌面待办小组件与双入口「添加桌面小组件」、账号 v2 登录 + Keystore 令牌加密、离线优先待办双向同步（墓碑删除/LWW/outbox/12KB 分包隔离）、桌面下发的手机插件清单与路线 A 纯内存基础聊天。

- 协议与实现契约：[`docs/android-todo-sync-protocol.md`](../docs/android-todo-sync-protocol.md)
- 预研与边界：[`docs/research-android-link.md`](../docs/research-android-link.md)
- 应用内展示版本 `versionName = 0.1.0-mvp`、`versionCode = 1` 按仓库规则**保持不变**（未修改仓库根 `package.json` / `src-tauri/tauri.conf.json` / `Cargo.toml` 版本号；交付文件名 `maltese-android-0.2.0-t70-debug.apk` 只是候选包命名）。

## 工具链与全 F 盘环境

| 项 | 路径 |
| --- | --- |
| JDK 17（Microsoft OpenJDK 17） | `F:\Android\jdk-17` |
| Android SDK（cmdline-tools、platform-tools、android-34、build-tools 34.0.0） | `F:\Android\sdk` |
| Gradle 用户目录（依赖/构建缓存/wrapper 分发） | `F:\Android\gradle-home` |
| Android 用户目录（`debug.keystore` 等） | `F:\Android\.android` |
| AVD 目录 | `F:\Android\avd` |
| 构建临时目录（构建前 `New-Item -ItemType Directory -Force` 创建） | `<F盘临时目录>\tmp` |

系统默认 `java` 可能是 1.8（机器 PATH 中 Oracle Java 8 在前），因此每次运行 Gradle 都必须在 PowerShell 会话内显式指定 JDK 17 并放到 `PATH` 最前，且把 TEMP/TMP 指向 F 盘，确保构建缓存与临时文件全部落 F 盘：

```powershell
$env:JAVA_HOME='F:\Android\jdk-17'; $env:ANDROID_HOME='F:\Android\sdk'; $env:ANDROID_SDK_ROOT='F:\Android\sdk'
$env:GRADLE_USER_HOME='F:\Android\gradle-home'; $env:ANDROID_AVD_HOME='F:\Android\avd'; $env:ANDROID_USER_HOME='F:\Android\.android'
$env:TEMP='<F盘临时目录>\tmp'; $env:TMP='<F盘临时目录>\tmp'
New-Item -ItemType Directory -Force -Path $env:TEMP | Out-Null
$env:PATH="$env:JAVA_HOME\bin;$env:PATH"
```

## 版本固定

| 组件 | 版本 |
| --- | --- |
| Gradle（wrapper） | 8.9 |
| Android Gradle Plugin | 8.7.3 |
| Kotlin / Compose Compiler / Serialization 插件 | 2.0.21 |
| Compose BOM | 2024.09.03（Material 3） |
| compileSdk / targetSdk / minSdk | 34 / 34 / 26 |
| buildToolsVersion | 34.0.0 |
| OkHttp / kotlinx.serialization / DataStore / WorkManager | 4.12.0 / 1.7.3 / 1.1.1 / 2.9.1 |

依赖零新增外部库（均在 `android/gradle/libs.versions.toml` 原有声明范围内），离线构建通过 `--offline` 复用 F 盘缓存。

## 构建、测试与资源生成

在 `android/` 目录（已按上文设置好全部 F 盘环境变量）执行：

```powershell
.\gradlew.bat testDebugUnitTest assembleDebug --offline --no-daemon
# 产物：app\build\outputs\apk\debug\app-debug.apk
# 单测报告：app\build\reports\tests\testDebugUnitTest\index.html
# 单测 XML：app\build\test-results\testDebugUnitTest\TEST-*.xml
```

- 不需要也不入库 `local.properties`（`ANDROID_HOME` 已指向 SDK）；`.gitignore` 已忽略 `.gradle/`、`.kotlin/`、`build/`、`local.properties` 与 `*.apk`。
- 图标与小组件预览图如需从源图重新生成（源图只读不改）：
  - `node scripts/build-icons.mjs`（从 `../src-tauri/icons/icon.png` 与 `../assets/pets/avatars/duo.png` 生成各密度 `ic_launcher*`、`ic_launcher_foreground`、adaptive XML 与 `ic_widget_dog.png`）；
  - `python scripts/build-widget-preview.py`（Pillow 绘制 `drawable-nodpi/widget_preview.png`）。

## 目录结构

```
android/
├── scripts/                               # 图标与小组件预览图生成辅助脚本（不触碰仓库根 scripts/）
└── app/
    ├── build.gradle.kts                   # versionCode=1 / versionName=0.1.0-mvp、BuildConfig、NSC 配置
    └── src/
        ├── main/
        │   ├── AndroidManifest.xml        # allowBackup=false、usesCleartextTraffic=false、待办 receiver exported=true，桌宠 receiver exported=false
        │   ├── res/                       # 官方双狗图标、duo 小狗头像、widget_preview、小组件 RemoteViews 布局与 xml 配置
        │   └── java/com/maltese/pet/
        │       ├── MalteseApplication.kt  # 应用单例、惰性聊天会话仓库（不在未读盘前盲目启动 Worker）
        │       ├── MainActivity.kt        # singleTop + onNewIntent 深链 Flow
        │       ├── auth/                  # TokenVault（Keystore AES-256-GCM 加密盒与密文 SharedPreferences）+ 纯 JVM Codec
        │       ├── chat/                  # 路线 A：DTO 与打字机纯函数、HttpChatRelayApi、纯内存 ChatSessionStore（双契约兼容）
        │       ├── data/                  # TodoRepository（DataStore 命名空间隔离 + outbox + 单飞 refresh + 退避冷却）、AccountScope
        │       ├── sync/                  # SyncProtocol/SyncApi/SyncEngine/TodoMerge/EndpointPolicy/HttpErrorSupport/AuthApi
        │       ├── widget/                # TodoWidgetProvider、WidgetSlotModel（5 槽/requestCode/Pin 差集）、WidgetPinHelper
        │       ├── work/                  # TodoSyncWorker（30min 周期、CONNECT 约束、EXPONENTIAL 退避、finally 刷新小组件）
        │       └── ui/                    # 4 Tab：TodoScreen / ChatScreen / PluginsScreen / SettingsScreen + WidgetPinUi + Theme
        ├── debug/res/xml/network_security_config.xml  # 仅 debug 额外放行回环 http（127.0.0.1/localhost/10.0.2.2）
        └── test/java/com/maltese/pet/      # 10 个 JVM 单测套件（65 用例，含 MockWebServer 与协程虚拟时间）
```

## 当前功能与边界摘要

- **待办**：离线优先增删勾选；删除走墓碑 `deleted=true` 推送到服务端并物理隐藏；`account_id` 命名空间隔离 guest/各账号的缓存、outbox、游标、manifest、`lastSyncAtMs` 与 flags，登出彻底清理；同步状态、冷却倒计时、时钟偏差、`cloud_cleared` 防回填确认、游客数据并入确认、隔离毒丸提示齐全。
- **登录与安全**：`POST /v2/auth/login` 严格 3 字段，密码登录成功立即从界面状态清空；token 由 Android Keystore AES-256-GCM 加密后仅存密文到私有 SharedPreferences；401 单飞 refresh 重试一次，不可恢复则进入 `NeedsLogin` 停后台任务；默认端点「腾讯云官方同步（内测）」`http://119.91.31.134:8787` 精确端口白名单，展示「内测期暂为明文 HTTP，请勿在公共 Wi-Fi 传输敏感内容」；其它地址必须 `https://`（debug 回环除外）。
- **小组件与图标**：复用官方双狗 `icon.png` 启动/adaptive 图标与 `duo.png` 小狗头像；小组件显示计数胶囊 + 5 行静态待办 + 状态与「还有 N 条」+ 空态，独立 requestCode 点击进对应 Tab/聚焦新增/定位高亮待办；「待办」「我的」双入口「添加桌面小组件」，按 Pin 前后实例差集诚实判定，3s/10s 复检，不支持或超时的给出手动图文教程。
- **插件页**：只消费真实 `manifestEntries`（无假开关），空态提示桌面未启用手机插件并可「立即刷新」；`route=="todo"` 跳真实待办并显示真实未完成数，其它 route 提示 Toast 不闪退、不执行插件代码。
- **聊天 Tab（路线 A）**：纯内存零落库，只在 Tab 前台可见时 1s 串行轮询 + 本地 code point 打字机，PC 离线原文提示「电脑不在线，无法回复」，登出/切账号清内存。客户端默认尝试 `/v1/chat-relay/send` + `GET /v1/chat-relay/poll`（协调者冻结契约），遇 404/405 自动切换兼容 Track 1 实际实现的 `POST /v1/chat-relay/messages` + `GET /messages/{request_id}` + 收到回复立即 `ack`（绝不调用 PC 专用的 `POST /poll`，详见协议文档 §8.2）。
- **权限**：应用自身只声明 `INTERNET` 与 `ACCESS_NETWORK_STATE`；合并后 APK 另含 WorkManager/androidx 库带入的 `WAKE_LOCK`、`RECEIVE_BOOT_COMPLETED`、`FOREGROUND_SERVICE` 与自定义签名级权限 `DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`（App 不启动前台服务、不接推送、不监听端口）。

## 已知限制（交付时如实说明）

1. **线上服务端尚未部署本期接口**：截至 2026-12-23 20:55（UTC+8）实测 `http://119.91.31.134:8787/health` 为 `stage: "M3"`，`implemented` 列表尚未包含 `/v2/auth/login`、`/v1/sync/*` 与 `/v1/chat-relay/*`。**尚未做线上端到端联调**，线上部署 Track 1 服务端并开通账号后需实测登录、同步和聊天全流程。
2. **未做真机/AVD 运行验收**：当前环境无连接 Android 设备与可用模拟器。JVM 单测（65 例）和 APK 二进制清单/资源/签名校验均已通过，但小组件在厂商桌面上的 Pin 弹窗与摆放交互、Compose UI 实际渲染和点击、硬件 Keystore 仍需在真机上验收。
3. **内测明文 HTTP 风险**：`http://119.91.31.134:8787` 是内测期明文链路，请勿在公共 Wi-Fi 下登录敏感主密码账号或发送私密内容；后续正式服应切 `https://` 域名并收紧 NSC。
4. **debug 自签**：交付 APK 为 debug 签名，仅供内测安装测试；正式发布需单独配置 release keystore 与混淆签名流水线（本期未涉及）。

## Maltese 桌宠

长按 Android 桌面，在小组件列表选择「Maltese 桌宠」。原「Maltese 待办小组件」继续提供多行列表，应用内添加按钮仍添加待办小组件。

- 点小狗在开心、好奇和困困间循环，点名字切换小白和小鸡毛。各实例分别保存选择，移除实例时清除偏好。
- 点待办打开首条未完成事项。把卡片拉宽至 210 dp 可看到完整台词、聊天与新建入口。
- 实心点表示上次重绘时系统已验证网络，空心点表示未验证。时间为最近成功同步的本地时间。网络可用不保证同步服务可达。
- ↻ 只刷新本机缓存和网络指示，连续点击间隔至少 1.5 秒。应用写入待办缓存时自动重绘，系统更新周期为 30 分钟。没有新增联网任务。
