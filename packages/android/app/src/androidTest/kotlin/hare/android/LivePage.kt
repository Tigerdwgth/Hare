package hare.android

import android.content.Intent
import android.graphics.Point
import android.graphics.Rect
import android.webkit.WebView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.test.core.app.ActivityScenario
import androidx.test.uiautomator.By
import androidx.test.uiautomator.BySelector
import androidx.test.uiautomator.UiSelector
import androidx.test.uiautomator.Until
import androidx.webkit.WebViewCompat
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import kotlin.math.roundToInt

/** The app as a person sees it, and the page inside it. */
class LivePage(private val scenario: ActivityScenario<MainActivity>) {

    fun recreate() {
        scenario.recreate()
    }

    // The native screens. For what is in the page: assertInPage, tap

    fun assertShown(text: String) {
        if (device.wait(Until.findObject(By.textContains(text)), TIMEOUT_MS) == null) {
            val name = "missing-${text.replace(Regex("[^A-Za-z0-9]+"), "-").take(40)}"
            screenshot(name)
            device.dumpWindowHierarchy(output("$name.xml"))
            throw AssertionError("not on screen: $text")
        }
    }

    fun tapText(text: String) {
        assertShown(text)
        tap(text, By.textContains(text))
    }

    fun tapTag(tag: String) = tap(tag, By.res(tag).enabled(true))

    /** Waits until it keeps still: a message that comes or goes moves what is below it. */
    private fun tap(what: String, selector: BySelector) {
        var place: Rect? = null
        waitFor("$what to tap") {
            val before = place
            place = device.findObject(selector)?.visibleBounds
            place != null && place == before
        }
        checkNotNull(place).let { device.click(it.centerX(), it.centerY()) }
    }

    fun submit(address: String) {
        val field = device.wait(Until.findObject(By.res("server-address").enabled(true)), TIMEOUT_MS)
        assertNotNull("the address field", field)
        field.text = address
        tapTag("connect")
    }

    /** Adds a server that is not in a tailnet, so the app asks first. */
    fun connect(address: String) {
        submit(address)
        tapTag("confirm")
        waitForPage(address)
    }

    fun waitForPage(origin: String) = waitFor("the page of $origin") { onActivity { it.page?.takeIf { page -> page.phase == ServerPage.Phase.Shown }?.origin?.text } == origin }

    fun phase(): ServerPage.Phase? = onActivity { it.page?.phase }

    fun <T> onPage(action: (ServerPage) -> T): T = onActivity { action(checkNotNull(it.page) { "no page is open" }) }

    fun <T> onActivity(action: (MainActivity) -> T): T {
        val result = CompletableFuture<Result<T>>()
        scenario.onActivity { activity -> result.complete(runCatching { action(activity) }) }
        return result.get(TIMEOUT_MS, TimeUnit.MILLISECONDS).getOrThrow()
    }

    // The page

    fun addDocumentStartScript(name: String) = onPage { WebViewCompat.addDocumentStartJavaScript(it.webView, script(name), setOf("*")) }

    /** Opens the relay's phone page again the way the app does. */
    fun reopen() = leave { it.load() }

    fun open(address: String) = leave { it.webView.loadUrl(address) }

    private fun leave(go: (ServerPage) -> Unit) {
        evaluate("globalThis.hareLeaving = true")
        onPage(go)
        waitForNewDocument()
    }

    /** After [leave], or after the web process died: a document that was not there before. */
    fun waitForNewDocument() = waitFor("the page to load") {
        phase() == ServerPage.Phase.Shown && evaluate("!globalThis.hareLeaving && document.readyState === 'complete'") == "true"
    }

    /** Ends the process that runs the page, and returns the web view that is of no use now. */
    fun terminateWebProcess(): WebView = onPage { page ->
        check(checkNotNull(WebViewCompat.getWebViewRenderProcess(page.webView)).terminate())
        page.webView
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

    /** The value of [script] as JSON. */
    fun evaluate(script: String): String {
        val result = CompletableFuture<String>()
        onPage { page -> page.webView.evaluate(script, result) }
        return result.get(TIMEOUT_MS, TimeUnit.MILLISECONDS)
    }

    private fun WebView.evaluate(script: String, result: CompletableFuture<String>) = evaluateJavascript(script) { result.complete(it) }

    fun waitForPage(what: String, condition: String) = waitFor(what) { evaluate("!!($condition)") == "true" }

    /** Asks the page itself: now and then UiAutomator never gets to see what is in a page that does not change. */
    fun assertInPage(text: String) = waitForPage("$text in the page", "document.body?.innerText.includes(${JsonPrimitive(text)})")

    fun signIn(relay: LiveRelay) {
        evaluate(script("sign-in") + "; 0")
        run("return hareSignIn(${JsonPrimitive(relay.username)}, ${JsonPrimitive(relay.password)})")
        waitForPage("the session list", row(relay.sessionId))
    }

    /**
     * Sessions and their states arrive one after another, and each can push down the row that is about to be touched. Whoever
     * opened its neighbour that way goes back to the list.
     */
    fun openSession(relay: LiveRelay, session: String = relay.sessionId) = waitFor("$session, and not its neighbour, to be open") {
        waitFor("the session list to keep still") {
            val rows = evaluate(SESSION_ROWS)
            Thread.sleep(500)
            rows != "[]" && rows == evaluate(SESSION_ROWS)
        }
        tap(row(session))
        waitForTerminal()
        val isOpen = becomes(5_000) { onPage { it.session } == SessionRef(relay.machineId, session) }
        if (!isOpen) tap("document.querySelector('[aria-label=\"Sessions\"]')")
        isOpen
    }

    private fun row(session: String) = "[...document.querySelectorAll('.mobile-session-row .sess-name')].find(e => e.textContent === ${JsonPrimitive(session)})"

    /** The box can be typed in without a connection, the keys below it cannot be pressed. */
    fun waitForTerminal() = waitForPage("the terminal", "$TERMINAL && $COMPOSER && !$COMPOSER.readOnly && document.querySelector('.mobile-key-scroll-wrap:enabled')")

    /** Where an element is, in pixels of the screen. */
    class Box(val left: Int, val top: Int, val right: Int, val bottom: Int)

    fun box(element: String): Box {
        lateinit var text: String
        waitFor("$element to keep still") {
            text = evaluate(measure(element))
            Thread.sleep(100)
            text != "null" && text == evaluate(measure(element))
        }
        val (left, top, right, bottom) = Json.decodeFromString<List<Double>>(text)
        val place = IntArray(2)
        onPage { it.webView.getLocationOnScreen(place) }
        return Box(place[0] + left.roundToInt(), place[1] + top.roundToInt(), place[0] + right.roundToInt(), place[1] + bottom.roundToInt())
    }

    private fun measure(element: String) = """(() => {
        const e = $element;
        if (!e?.checkVisibility()) return null;
        e.scrollIntoView({ block: 'nearest' });
        const { left, top, right, bottom } = e.getBoundingClientRect();
        return [left, top, right, bottom].map(n => n * devicePixelRatio);
    })()"""

    /** Touches the screen where the element is: only a real touch counts as the user's to WebView. */
    fun tap(element: String) {
        val box = box(element)
        assertTrue("touching $element", device.click((box.left + box.right) / 2, (box.top + box.bottom) / 2))
    }

    /** Puts two fingers on the element and moves each of them [far] pixels of the screen outwards. */
    fun spread(element: String, far: Int) {
        val box = box(element)
        val (x, y) = (box.left + box.right) / 2 to (box.top + box.bottom) / 2
        val fingers = device.findObject(UiSelector())
        assertTrue("two fingers on $element", fingers.performTwoPointerGesture(Point(x - 80, y), Point(x + 80, y), Point(x - 80 - far, y), Point(x + 80 + far, y), 30))
    }

    /** Types with key events into what has the focus. */
    fun type(text: String) {
        device.executeShellCommand("input text ${text.replace(" ", "%s")}")
    }

    /** Types a command into the box below the terminal and sends it. */
    fun enter(command: String) {
        tap(COMPOSER)
        waitForPage("the focus", "document.activeElement === $COMPOSER")
        // While it opens, Android connects the keyboard anew and drops what was typed before.
        waitFor("the keyboard") { keyboardHeight() > 0 }
        type(command)
        waitForPage("the typed command", "$COMPOSER.value === ${JsonPrimitive(command)}")
        tap(SEND)
    }

    /** What the terminal shows, typed or printed. */
    fun output(): String = Json.decodeFromString(evaluate("$TERMINAL.textContent"))

    /** A file the dev machine has, on its card above the input box. Its path goes with the next message. */
    fun waitForCard(name: String) = waitForPage("the card of $name", "[...document.querySelectorAll('.mobile-terminal-dock [role=listitem][data-status=ready]')].some(card => card.textContent.includes(${JsonPrimitive(name)}))")

    fun waitForOutput(text: String) = waitForPage("$text in the terminal", "$TERMINAL?.textContent.includes(${JsonPrimitive(text)})")

    fun keyboardHeight(): Int = onPage {
        checkNotNull(ViewCompat.getRootWindowInsets(it.container)).getInsets(WindowInsetsCompat.Type.ime()).bottom
    }

    companion object {
        private const val SESSION_ROWS = "[...document.querySelectorAll('.mobile-session-row')].map(e => [e.textContent, e.getBoundingClientRect().top])"
        private const val TERMINAL = "[...document.querySelectorAll('.xterm-rows')].find(e => e.checkVisibility())"
        const val COMPOSER = "[...document.querySelectorAll('[data-terminal-composer]')].find(e => e.checkVisibility())"

        /** The key in the input box that sends it. */
        const val SEND = "document.querySelector('.mobile-terminal-dock [aria-label^=\"Send the text\"]')"

        fun script(name: String): String = instrumentation.context.assets.open("$name.js").use { it.readBytes().decodeToString() }

        /** Starts the app with what it has stored. */
        fun start(test: (LivePage) -> Unit) = ActivityScenario.launch(MainActivity::class.java).use { test(LivePage(it)) }

        /** Starts the app the way a link, a notification or another app does. */
        fun start(intent: Intent, test: (LivePage) -> Unit) = ActivityScenario.launch<MainActivity>(intent.setClass(app, MainActivity::class.java)).use { test(LivePage(it)) }

        /** Starts the app as after a first install. */
        fun startFresh(test: (LivePage) -> Unit) {
            forgetServers()
            start(test)
        }

        /** Starts the app with one server, which was at [origins] and is opened at the first of them. */
        fun startAt(vararg origins: String, test: (LivePage) -> Unit) {
            forgetServers()
            val known = origins.map { checkNotNull(ServerOrigin.parse(it)) }
            runBlocking { app.servers.opened(Server.at(known.first()).copy(origins = known), known.first()) }
            start(test)
        }

        /** The relay's page in a new app, not signed in, without anything from earlier tests in its storage. */
        fun open(relay: LiveRelay, test: (LivePage) -> Unit) = startFresh { live ->
            live.connect(relay.origin)
            live.evaluate("localStorage.clear()")
            live.reopen()
            // It takes over hareNative.onmessage when it connects, so a test must not have put its own there before.
            live.waitForPage("the page to connect", "hareNative.onmessage")
            test(live)
        }
    }
}
