import org.jetbrains.kotlin.gradle.dsl.JvmTarget

// No versions here: settings.gradle.kts (standalone) or the root build supplies them.
plugins {
    id("org.jetbrains.kotlin.jvm")
    application
}

group = "app.golftrax"

// Java 17 bytecode, so the Android modules can use it whatever JDK builds it.
java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_17
    }
}

application {
    applicationName = "scorecore"
    mainClass = "app.golftrax.scorecore.CliKt"
}

dependencies {
    testImplementation(kotlin("test"))
}

val vectors = file("../../conformance/score-vectors.json")

tasks.test {
    useJUnitPlatform()
    inputs.file(vectors)
    systemProperty("vectors", vectors.path)
}
