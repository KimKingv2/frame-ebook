plugins {
    id("com.android.application")
}

dependencies {
    implementation("androidx.webkit:webkit:1.18.0")
}

android {
    namespace = "com.kimkingv2.frameebook"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.kimkingv2.frameebook"
        minSdk = 26
        targetSdk = 35
        versionCode = 13
        versionName = "0.2.11"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".preview8"
            versionNameSuffix = "-preview8"
        }
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }
}
