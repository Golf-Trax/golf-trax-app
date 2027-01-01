import groovy.json.JsonSlurper

// Plugin versions come from the root android build (AGP 9 compiles Kotlin itself, so
// there is no kotlin-android plugin here).
plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "app.golftrax.wear"
    compileSdk = 37

    defaultConfig {
        // Must equal the phone app's: the Data Layer and Google Play pair them by it
        // (and by signing key, so both modules need the same signing config).
        applicationId = "app.golftrax"
        minSdk = 30
        targetSdk = 35
        // One Play listing holds both apps and no code may repeat: see android/app.
        versionCode = 20_000_000 + providers.gradleProperty("golftraxVersionCode").get().toInt()
        versionName = (JsonSlurper().parse(rootProject.file("../package.json")) as Map<*, *>)["version"] as String
    }

    buildFeatures {
        compose = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation(project(":scorecore"))

    implementation("androidx.wear.compose:compose-material3:1.7.2")
    implementation("androidx.wear.compose:compose-foundation:1.7.2")
    // Floors only: Wear Compose brings newer ones.
    implementation("androidx.compose.foundation:foundation:1.9.0")
    implementation("androidx.compose.ui:ui:1.9.0")

    implementation("androidx.activity:activity-compose:1.13.0")
    // Not used directly: Play services brings a Fragment too old for activity results, and
    // lint rejects the permission request without a newer one. Same version as the phone app.
    implementation("androidx.fragment:fragment:1.9.1")
    implementation("androidx.core:core-ktx:1.19.1")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.10.0")
    implementation("androidx.lifecycle:lifecycle-viewmodel-ktx:2.10.0")
    implementation("androidx.lifecycle:lifecycle-viewmodel-savedstate:2.10.0")
    implementation("androidx.wear:wear:1.4.0")
    implementation("androidx.wear:wear-ongoing:1.1.1")
    implementation("com.google.android.gms:play-services-wearable:20.0.1")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")

    testImplementation("junit:junit:4.13.2")
}
