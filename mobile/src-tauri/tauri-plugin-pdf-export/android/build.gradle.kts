// Mirrors tauri-plugin-ime-inset's module (itself tauri-plugin-deep-link 2.4.9's
// shape, the known-good one against the tauri 2.x android template). The
// dependency SET is that module's unchanged, so this plugin builds against the
// same Android baseline as every sibling; the renderer itself needs nothing
// beyond the framework (`android.webkit.WebView`, `android.print.*`) and
// `:tauri-android` for the `Plugin`/`Invoke` base classes.
plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "md.myne.pdfexport"
    compileSdk = 36

    defaultConfig {
        minSdk = 24
        consumerProguardFiles("consumer-rules.pro")
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    kotlinOptions {
        jvmTarget = "1.8"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.9.0")
    implementation("androidx.appcompat:appcompat:1.6.0")
    implementation(project(":tauri-android"))
}
