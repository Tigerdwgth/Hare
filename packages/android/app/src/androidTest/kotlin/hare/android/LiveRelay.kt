package hare.android

import android.graphics.Bitmap
import android.webkit.WebView
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import androidx.webkit.WebViewCompat
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import org.junit.Assert.assertNotNull
import java.io.File
import java.util.Base64
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

private val instrumentation = InstrumentationRegistry.getInstrumentation()

val device: UiDevice = UiDevice.getInstance(instrumentation)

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
) {
    companion object {
        fun fromArguments(): LiveRelay {
            val argument = checkNotNull(InstrumentationRegistry.getArguments().getString("hareE2e")) { "start packages/mobile-e2e/serve.mts and pass its state file" }
            // Some fields are for the iOS tests alone.
            return Json { ignoreUnknownKeys = true }.decodeFromString(String(Base64.getDecoder().decode(argument)))
        }
    }
}

/** Types the address and connects, as a person does. */
fun submitAddress(address: String) {
    val field = device.wait(Until.findObject(By.res("server-address")), TIMEOUT_MS)
    assertNotNull("the address field", field)
    field.text = address
    device.wait(Until.findObject(By.res("connect").enabled(true)), TIMEOUT_MS).click()
}

fun assertShown(text: String) = assertNotNull(text, device.wait(Until.findObject(By.textStartsWith(text)), TIMEOUT_MS))

/** Saves what is on screen next to the test report. */
fun screenshot(name: String) {
    val directory = InstrumentationRegistry.getArguments().getString("additionalTestOutputDir") ?: return
    File(directory, "$name.png").outputStream().use { instrumentation.uiAutomation.takeScreenshot().compress(Bitmap.CompressFormat.PNG, 100, it) }
}

/** The app with a relay's page open, and the shared page scripts at hand. */
class LivePage(private val scenario: ActivityScenario<MainActivity>) {

    fun connect(address: String) {
        submitAddress(address)
        waitFor("the page of $address") { phase() == ServerPage.Phase.Shown }
    }

    /** Waits until the page is given up and returns the reason. */
    fun waitForFailure(): String {
        waitFor("the page to fail") { phase() is ServerPage.Phase.Failed }
        return (phase() as ServerPage.Phase.Failed).reason
    }

    fun phase(): ServerPage.Phase? = onActivity { it.page?.phase }

    fun <T> onPage(action: (ServerPage) -> T): T = onActivity { action(checkNotNull(it.page)) }

    private fun <T> onActivity(action: (MainActivity) -> T): T {
        val result = CompletableFuture<T>()
        scenario.onActivity { activity -> result.complete(action(activity)) }
        return result.get(TIMEOUT_MS, TimeUnit.MILLISECONDS)
    }

    fun addDocumentStartScript(name: String) = onPage { WebViewCompat.addDocumentStartJavaScript(it.webView, script(name), setOf("*")) }

    /** Opens the relay's phone page again the way the app does. */
    fun reopen() {
        evaluate("globalThis.hareLeaving = true")
        onPage { it.load() }
        waitFor("the page again") { phase() == ServerPage.Phase.Shown && evaluate("!globalThis.hareLeaving && document.readyState === 'complete'") == "true" }
    }

    fun open(address: String) {
        evaluate("globalThis.hareLeaving = true")
        onPage { it.webView.loadUrl(address) }
        waitFor(address) { evaluate("!globalThis.hareLeaving && document.readyState === 'complete'") == "true" }
    }

    /** Runs [body] as an async function in the page and returns what it resolves to. */
    fun run(body: String): JsonElement {
        evaluate(
            "globalThis.hareRun = null; (async () => { $body })().then(" +
                "(value) => { hareRun = JSON.stringify({ value: value ?? null }); }, (error) => { hareRun = JSON.stringify({ error: String(error) }); }); 0",
        )
        lateinit var text: String
        waitFor("the script to finish") {
            text = evaluate("globalThis.hareRun")
            text != "null"
        }
        val outcome = Json.decodeFromString<Outcome>(Json.decodeFromString<String>(text))
        check(outcome.error == null) { "the page script failed: ${outcome.error}" }
        return outcome.value
    }

    @Serializable
    private data class Outcome(val value: JsonElement = JsonNull, val error: String? = null)

    private fun evaluate(script: String): String {
        val result = CompletableFuture<String>()
        onPage { page -> page.webView.evaluate(script, result) }
        return result.get(TIMEOUT_MS, TimeUnit.MILLISECONDS)
    }

    private fun WebView.evaluate(script: String, result: CompletableFuture<String>) = evaluateJavascript(script) { result.complete(it) }

    private fun waitFor(what: String, condition: () -> Boolean) {
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(TIMEOUT_MS)
        while (!condition()) {
            check(System.nanoTime() < deadline) { "timed out waiting for $what; phase ${phase()}" }
            Thread.sleep(100)
        }
    }

    companion object {
        fun script(name: String): String = instrumentation.context.assets.open("$name.js").use { it.readBytes().decodeToString() }

        fun open(address: String, test: (LivePage) -> Unit) = ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            test(LivePage(scenario).apply { connect(address) })
        }
    }
}
