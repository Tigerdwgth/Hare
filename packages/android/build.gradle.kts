buildscript {
    repositories {
        google()
        mavenCentral()
    }
    dependencies {
        // AGP compiles Kotlin itself (no org.jetbrains.kotlin.android plugin) and brings an older Kotlin; this sets the version.
        classpath(libs.kotlin.gradle.plugin)
    }
}

plugins {
    alias(libs.plugins.android.application) apply false
    alias(libs.plugins.kotlin.compose) apply false
    alias(libs.plugins.kotlin.serialization) apply false
}
