package hare.android

import android.graphics.Bitmap
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.UiDevice
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.File
import java.util.Base64
import java.util.concurrent.TimeUnit

val instrumentation = InstrumentationRegistry.getInstrumentation()

val device: UiDevice = UiDevice.getInstance(instrumentation)

/** The app under test. The tests run in its process. */
val app: HareApp get() = instrumentation.targetContext.applicationContext as HareApp

const val TIMEOUT_MS = 30_000L

/** The relay that packages/mobile-e2e/serve.mts started: its state file, base64 encoded, in the `hareE2e` argument. */
@Serializable
data class LiveRelay(
    val origin: String,
    val otherOrigin: String,
    val username: String,
    val password: String,
    val machineId: String,
    val sessionId: String,
    val previewUrl: String,
    val redirectOrigin: String,
    val silentOrigin: String,
    val entryOrigin: String,
    val controlUrl: String,
) {
    /** `/relay/restart`, `/entry/close` or `/entry/open`; returns when it is done. */
    fun control(command: String) {
        val request = Request.Builder().url(controlUrl + command).post(ByteArray(0).toRequestBody()).build()
        OkHttpClient().newCall(request).execute().use { check(it.isSuccessful) { "$command: ${it.code}" } }
    }

    companion object {
        fun fromArguments(): LiveRelay {
            val argument = checkNotNull(InstrumentationRegistry.getArguments().getString("hareE2e")) { "start packages/mobile-e2e/serve.mts and pass its state file" }
            return Json.decodeFromString(String(Base64.getDecoder().decode(argument)))
        }
    }
}

/** Saves what is on screen: next to the test report under Gradle, otherwise where device-tests.sh fetches it. */
fun screenshot(name: String) {
    val directory = InstrumentationRegistry.getArguments().getString("additionalTestOutputDir") ?: app.getExternalFilesDir("pictures")?.path
    File(directory, "$name.png").outputStream().use { instrumentation.uiAutomation.takeScreenshot().compress(Bitmap.CompressFormat.PNG, 100, it) }
}

fun waitFor(what: String, condition: () -> Boolean) {
    val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(TIMEOUT_MS)
    while (!condition()) {
        if (System.nanoTime() > deadline) {
            screenshot("timeout-${what.replace(Regex("[^A-Za-z0-9]+"), "-").take(40)}")
            throw AssertionError("timed out waiting for $what")
        }
        Thread.sleep(100)
    }
}

/** What the app keeps lasts from one test to the next. */
fun forgetServers() = runBlocking {
    val ids = app.servers.current().servers.map { it.id }
    app.tickets.forget(ids)
    ids.forEach { app.servers.remove(it) }
}

fun savedServers(): List<Server> = runBlocking { app.servers.current().servers }

fun savedTicket(server: Server): Ticket? = runBlocking { app.tickets.read(server.id) }
