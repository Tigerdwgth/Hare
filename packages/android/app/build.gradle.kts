import groovy.json.JsonSlurper

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

// The apps carry the version of the repository's package.json.
val packageJson = providers.fileContents(rootProject.layout.projectDirectory.file("../../package.json")).asText
val hareVersion = packageJson.map { (JsonSlurper().parseText(it) as Map<*, *>)["version"] as String }.get()

android {
    namespace = "hare.android"
    compileSdk {
        // Compose 1.13.1 asks for at least 37.1.
        version = release(37) { minorApiLevel = 1 }
    }

    defaultConfig {
        applicationId = providers.gradleProperty("hare.applicationId").get()
        minSdk = 29
        // 37 puts the local network behind a runtime permission whose rules for tailnet addresses are unclear.
        targetSdk = 36
        versionName = hareVersion
        versionCode = hareVersion.split(".").map(String::toInt).let { (major, minor, patch) -> major * 10000 + minor * 100 + patch }
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    buildTypes {
        debug {
            // Installs next to the released app.
            applicationIdSuffix = ".debug"
        }
    }

    buildFeatures {
        compose = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    sourceSets {
        // The message examples and the page scripts are shared with the iOS tests.
        named("test") { resources.directories += "../../mobile-contract" }
        named("androidTest") { assets.directories += "../../mobile-e2e/page" }
    }
}

dependencies {
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.material3)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.browser)
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.datastore)
    implementation(libs.androidx.lifecycle.service)
    implementation(libs.androidx.webkit)
    implementation(libs.coroutines.android)
    implementation(libs.okhttp)
    implementation(libs.serialization.json)
    implementation(libs.zxing.embedded)

    testImplementation(libs.junit)

    androidTestImplementation(libs.androidx.test.core)
    androidTestImplementation(libs.androidx.test.espresso.web)
    androidTestImplementation(libs.androidx.test.ext.junit)
    androidTestImplementation(libs.androidx.test.runner)
    androidTestImplementation(libs.androidx.test.uiautomator)
}
