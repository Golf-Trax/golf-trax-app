// Used only when this directory is built on its own (docs/MOBILE.md §8). The root
// android build includes it as `:scorecore` and supplies the same plugin version.
pluginManagement {
    repositories {
        gradlePluginPortal()
        mavenCentral()
    }
    plugins {
        id("org.jetbrains.kotlin.jvm") version "2.4.21"
    }
}

dependencyResolutionManagement {
    repositories {
        mavenCentral()
    }
}

rootProject.name = "scorecore"
