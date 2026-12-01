plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.gcs.calltracker"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.gcs.calltracker"
        minSdk = 24
        targetSdk = 34
        versionCode = 9
        versionName = "1.8"
    }

    // Fixed signing key (from GitHub secrets) so every new version installs OVER the old app. Falls back to the default debug key when not set.
    val ksPath = System.getenv("KS_PATH")
    val ksPass = System.getenv("KS_PASS")
    if (!ksPath.isNullOrEmpty() && !ksPass.isNullOrEmpty()) {
        signingConfigs {
            create("fixed") {
                storeFile = file(ksPath)
                storePassword = ksPass
                keyAlias = "ct"
                keyPassword = ksPass
            }
        }
    }

    buildTypes {
        if (!ksPath.isNullOrEmpty() && !ksPass.isNullOrEmpty()) {
            getByName("debug") { signingConfig = signingConfigs.getByName("fixed") }
        }
        release {
            isMinifyEnabled = false
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.work:work-runtime-ktx:2.9.1")
}
