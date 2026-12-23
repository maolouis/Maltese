plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

android {
    namespace = "com.maltese.pet"
    compileSdk = 34
    // 显式固定为已安装的 build-tools 34.0.0（避免 AGP 默认值触发额外下载）
    buildToolsVersion = "34.0.0"

    defaultConfig {
        applicationId = "com.maltese.pet"
        minSdk = 26
        targetSdk = 34
        versionCode = 1
        // 固定 MVP 展示版本：不触及仓库 package.json / tauri.conf.json / Cargo.toml 的发布版本号
        versionName = "0.1.0-mvp"
        // 内测默认同步端点：精确 http://119.91.31.134:8787（EndpointPolicy 白名单锁定，不扩张其它 http 地址）
        buildConfigField("String", "DEFAULT_SYNC_BASE_URL", "\"http://119.91.31.134:8787\"")
    }

    buildTypes {
        debug {
            // 仅调试构建额外允许回环地址（10.0.2.2 / 127.0.0.1 / localhost）的 http:// 联调
            // （内测白名单 119.91.31.134:8787 在 debug 与 release 均允许）
            buildConfigField("boolean", "ALLOW_CLEARTEXT_LOOPBACK", "true")
            isMinifyEnabled = false
        }
        release {
            buildConfigField("boolean", "ALLOW_CLEARTEXT_LOOPBACK", "false")
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.activity.compose)
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.graphics)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.datastore.preferences)
    implementation(libs.androidx.work.runtime.ktx)
    implementation(libs.okhttp)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.kotlinx.coroutines.android)

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.okhttp.mockwebserver)
}
