// T-45 Android 客户端（2.1.1 MVP 骨架）
// 版本固定见 gradle/libs.versions.toml；Gradle 版本固定见 gradle/wrapper/gradle-wrapper.properties。
plugins {
    alias(libs.plugins.android.application) apply false
    alias(libs.plugins.kotlin.android) apply false
    alias(libs.plugins.kotlin.compose) apply false
    alias(libs.plugins.kotlin.serialization) apply false
}