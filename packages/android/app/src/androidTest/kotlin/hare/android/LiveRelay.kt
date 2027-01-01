package hare.android

import android.Manifest
import android.app.NotificationManager
import android.graphics.Bitmap
import android.os.Build
import android.os.SystemClock
import android.service.notification.StatusBarNotification
import android.view.InputDevice
import android.view.MotionEvent
import android.view.accessibility.AccessibilityEvent
import androidx.datastore.dataStoreFile
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.UiDevice
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.File
import java.time.Duration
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
    val untrustedOrigin: String,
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
    /** Something the test server can do (`controlUrl` in serve.mts). Returns its answer, JSON or nothing, when it is done. */
    fun control(command: String): String {
        val request = Request.Builder().url(controlUrl + command).post(ByteArray(0).toRequestBody()).build()
        return http.newCall(request).execute().use {
            check(it.isSuccessful) { "$command: ${it.code}" }
            it.body.string()
        }
    }

    /** Makes a session wait for its user (`permission`, `question`), finish (`done`) or do neither (`idle`). */
    fun put(session: String, state: String) {
        control("/session/$session/$state")
    }

    /** A sign-in of its own, not the app's. */
    fun login(username: String = this.username, password: String = this.password): Ticket =
        api("POST", "/api/login", null, """{"username":"$username","password":"$password"}""").let { (code, body) ->
            check(code == 200) { "login: $code" }
            lenient.decodeFromString(body)
        }

    /** The status and body of a request to the relay's API. */
    fun api(method: String, path: String, ticket: Ticket?, body: String): Pair<Int, String> {
        val request = Request.Builder().url(origin + path).method(method, body.toRequestBody("application/json".toMediaType()))
        ticket?.let { request.header("Authorization", "Bearer ${it.token}") }
        return http.newCall(request.build()).execute().use { it.code to it.body.string() }
    }

    companion object {
        private val lenient = Json { ignoreUnknownKeys = true }
        private val http = OkHttpClient.Builder().readTimeout(Duration.ofSeconds(60)).build()

        fun fromArguments(): LiveRelay {
            val argument = checkNotNull(InstrumentationRegistry.getArguments().getString("hareE2e")) { "start packages/mobile-e2e/serve.mts and pass its state file" }
            // Some fields are for the iOS tests alone.
            return Json { ignoreUnknownKeys = true }.decodeFromString(String(Base64.getDecoder().decode(argument)))
        }
    }
}

/** A file next to the test report under Gradle, otherwise where device-tests.sh fetches it. */
fun output(name: String) =
    File(InstrumentationRegistry.getArguments().getString("additionalTestOutputDir") ?: app.getExternalFilesDir("pictures")?.path, name)

/** Saves what is on screen. */
fun screenshot(name: String) {
    output("$name.png").outputStream().use { instrumentation.uiAutomation.takeScreenshot().compress(Bitmap.CompressFormat.PNG, 100, it) }
}

/**
 * What a finger that came down at [down] does [after] so many milliseconds. UiDevice waits until every touch has been dealt with: on a
 * slow emulator a swipe creeps along for seconds and stops before it lets go, and two taps come too far apart.
 */
private fun touch(action: Int, down: Long, after: Long, x: Float, y: Int) {
    val at = down + after
    SystemClock.sleep(maxOf(0, at - SystemClock.uptimeMillis()))
    val event = MotionEvent.obtain(down, at, action, x, y.toFloat(), 0)
    event.source = InputDevice.SOURCE_TOUCHSCREEN
    check(instrumentation.uiAutomation.injectInputEvent(event, false))
    event.recycle()
}

/** Flicks sideways as a finger does, in a fifth of a second. Android puts a notification back that is let go at the end of a slow swipe. */
fun flick(from: Int, to: Int, y: Int) {
    val start = SystemClock.uptimeMillis()
    touch(MotionEvent.ACTION_DOWN, start, 0, from.toFloat(), y)
    for (part in 1..20) touch(MotionEvent.ACTION_MOVE, start, part * 10L, from + (to - from) * part / 20f, y)
    touch(MotionEvent.ACTION_UP, start, 200, to.toFloat(), y)
}

/** Two taps at one place, as quick as a person's. */
fun tapTwice(x: Int, y: Int) {
    val start = SystemClock.uptimeMillis()
    for (down in listOf(start, start + 150)) {
        touch(MotionEvent.ACTION_DOWN, down, 0, x.toFloat(), y)
        touch(MotionEvent.ACTION_UP, down, 50, x.toFloat(), y)
    }
}

/** Whether [condition] gets true within [time] milliseconds. */
fun becomes(time: Long = TIMEOUT_MS, condition: () -> Boolean): Boolean {
    val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(time)
    while (!condition()) {
        if (System.nanoTime() > deadline) return false
        Thread.sleep(100)
    }
    return true
}

fun waitFor(what: String, condition: () -> Boolean) {
    if (becomes(condition = condition)) return
    screenshot("timeout-${what.replace(Regex("[^A-Za-z0-9]+"), "-").take(40)}")
    throw AssertionError("timed out waiting for $what")
}

/** Runs [action] and waits until the app says [text] in a toast. */
fun assertToast(text: String, action: () -> Unit) {
    instrumentation.uiAutomation.executeAndWaitForEvent(
        action,
        { event -> event.eventType == AccessibilityEvent.TYPE_NOTIFICATION_STATE_CHANGED && event.text.any { text in it } },
        TIMEOUT_MS,
    )
}

/** As with a full storage, the app can read [store] but not write it. */
fun withoutRoomFor(store: String, test: () -> Unit) {
    // DataStore writes a new file next to the old one first. A folder with something in it is in the way there.
    val inTheWay = File(app.dataStoreFile("$store.json").path + ".tmp")
    waitFor("a write of $store to end") { File(inTheWay, "x").mkdirs() }
    try {
        test()
    } finally {
        inTheWay.deleteRecursively()
    }
}

/** What the app keeps lasts from one test to the next. */
fun forgetServers() {
    runBlocking {
        val ids = app.servers.current().servers.map { it.id }
        app.tickets.forget(ids)
        ids.forEach { app.servers.remove(it) }
        app.shares.unfinished().forEach { app.shares.finish(it.id) }
    }
    // Without a server to watch the notification service ends by itself.
    waitFor("the end of the notification service") { app.links.value.isEmpty() && notices().none { it.id == Notices.ID_SERVICE } }
    app.getSystemService(NotificationManager::class.java).cancelAll()
}

/** This app's notifications that are up, as the system knows them. */
fun notices(): List<StatusBarNotification> = app.getSystemService(NotificationManager::class.java).activeNotifications.toList()

fun notice(session: SessionRef, kind: PendingKind): StatusBarNotification? =
    notices().find { it.id == Notices.ID_SESSION && it.tag.endsWith(" ${PendingItem.key(session, kind)}") }

fun waitForNotice(session: SessionRef, kind: PendingKind): StatusBarNotification {
    waitFor("the notification ${session.sessionId} ${kind.wire}") { notice(session, kind) != null }
    return checkNotNull(notice(session, kind))
}

fun allowNotifications() {
    if (Build.VERSION.SDK_INT >= 33) instrumentation.uiAutomation.grantRuntimePermission(app.packageName, Manifest.permission.POST_NOTIFICATIONS)
}

fun waitForLink(server: Server, state: LinkState) = waitFor("the notification connection to be $state") { app.links.value[server.id]?.state == state }

fun record(server: Server): AlertRecord? = runBlocking { app.alerts.read(server.id) }

fun savedServers(): List<Server> = runBlocking { app.servers.current().servers }

fun savedTicket(server: Server): Ticket? = runBlocking { app.tickets.read(server.id) }
