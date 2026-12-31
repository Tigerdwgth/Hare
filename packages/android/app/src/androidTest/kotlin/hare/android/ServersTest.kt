package hare.android

import android.app.Activity
import android.app.Instrumentation
import android.content.Intent
import android.net.Uri
import androidx.core.net.toUri
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Until
import com.google.zxing.client.android.Intents
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.decodeFromJsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Adding servers, going from one to another, and what happens when one does not answer. */
@RunWith(AndroidJUnit4::class)
@SdkSuppress(minSdkVersion = 30)
class ServersTest {
    private val relay = LiveRelay.fromArguments()
    private val origin = checkNotNull(ServerOrigin.parse(relay.origin))
    private val entry = checkNotNull(ServerOrigin.parse(relay.entryOrigin))

    @Test
    fun badAddressesAndUnreachableServersAreExplained() = LivePage.startFresh { live ->
        live.submit("ftp://workbox")
        live.assertShown("This is not a server address")
        // Nothing listens on this port of the emulator itself.
        live.submit("127.0.0.1:47123")
        live.assertShown("No answer")
        screenshot("unreachable")
        // A documentation address: nobody answers, so the app is still trying when the person gives up.
        live.submit("http://192.0.2.1")
        live.tapText("Cancel")
        assertNotNull(device.wait(Until.findObject(By.res("connect").enabled(true)), TIMEOUT_MS))
        assertEquals(emptyList<Server>(), savedServers())
    }

    @Test
    fun withoutASchemePlainHttpIsFoundAndAskedAbout() = LivePage.startFresh { live ->
        live.submit(origin.name)
        live.assertShown("Use ${relay.origin}?")
        live.assertShown("is not encrypted")
        screenshot("plain-http")
        assertNull("nothing is opened before the user agrees", live.onActivity { it.page })
        live.tapTag("confirm")
        live.waitForPage(relay.origin)
        waitFor("the record") { savedServers().singleOrNull()?.origins == listOf(origin) }
    }

    @Test
    fun aRedirectIsAskedAboutAndItsEndIsBound() = LivePage.startFresh { live ->
        live.submit(relay.redirectOrigin)
        live.assertShown("Use ${relay.origin}?")
        live.assertShown("The server sends you on to ${relay.origin}")
        live.tapTag("confirm")
        live.waitForPage(relay.origin)
        waitFor("the record") { savedServers().singleOrNull()?.origins == listOf(origin) }
        // The address is known now: the same way in needs no second word, and makes no second record.
        live.tapTag("switch-server")
        live.tapTag("add-server")
        live.submit(relay.redirectOrigin)
        live.waitForPage(relay.origin)
        assertEquals(1, savedServers().size)
    }

    /** The relay got an https address after the server was added: the old one sends the page on. */
    @Test
    fun aSavedServerThatMovedIsAskedAbout() = LivePage.startAt(relay.redirectOrigin) { live ->
        live.assertShown("The server sends you on to ${relay.origin}")
        live.tapTag("confirm")
        live.waitForPage(relay.origin)
        waitFor("the record") { savedServers().singleOrNull()?.origins == listOf(ServerOrigin.parse(relay.redirectOrigin), origin) }
        assertEquals(origin, savedServers().single().current)
    }

    @Test
    fun theUserIsToldWhenTheSignInGoesToTheNewAddress() {
        forgetServers()
        val old = checkNotNull(ServerOrigin.parse(relay.redirectOrigin))
        val server = Server.at(old).copy(username = relay.username)
        runBlocking {
            app.tickets.save(server.id, relay.login())
            app.servers.opened(server, old)
        }
        LivePage.start { live ->
            live.assertShown("The server sends you on to ${relay.origin}")
            live.assertShown("your sign-in is sent there right away")
            screenshot("moved-signed-in")
            live.tapTag("confirm")
            live.waitForPage(relay.origin)
            live.waitForPage("the session list without signing in", "document.querySelector('.mobile-session-row')")
        }
    }

    private fun signedInAt(origin: ServerOrigin): Server = runBlocking {
        Server.at(origin).copy(username = relay.username).also {
            app.servers.opened(it, origin)
            app.tickets.save(it.id, relay.login())
        }
    }

    /** The list of sessions, or the session that was open there before. */
    private val signedInPage = "document.querySelector('.mobile-session-row, [data-terminal-composer]')"

    @Test
    fun aFullStorageLeavesTheWayToAnotherServer() {
        forgetServers()
        val first = signedInAt(origin)
        val second = signedInAt(entry)
        LivePage.start { live ->
            live.waitForPage(relay.entryOrigin)
            live.waitForPage("the second server", signedInPage)
            withoutRoomFor("servers") {
                live.onActivity { it.choose(first, origin) }
                live.waitForPage(relay.origin)
                live.waitForPage("the first server", signedInPage)
                assertEquals("which one was last is not stored", second.id, runBlocking { app.servers.current().last })
            }
            runBlocking {
                app.tickets.forget(listOf(second.id))
                app.servers.remove(second.id)
            }
            withoutRoomFor("servers") {
                live.onActivity { it.add() }
                live.connect(relay.entryOrigin)
                // The page of a server that cannot be added does not start, so the app offers another one.
                live.tapTag("switch-server")
                live.assertShown("Servers")
                assertEquals(listOf(first.id), savedServers().map { it.id })
            }
        }
    }

    @Test
    fun aFullStorageDoesNotEndTheAppWhenTheUserChangesServers() {
        allowNotifications()
        forgetServers()
        val first = signedInAt(origin)
        val second = signedInAt(entry)
        fun saved(server: Server) = savedServers().find { it.id == server.id }
        LivePage.start { live ->
            live.waitForPage(relay.entryOrigin)
            waitFor("the relay's identity") { saved(second)?.serverId != null }
            runBlocking { app.servers.identified(first.id, ServerInfo(checkNotNull(saved(second)?.serverId), relay.username, listOf(NOTIFY_STREAM), emptyList())) }
            live.assertShown("Is this the same server?")
            withoutRoomFor("servers") {
                assertToast("Not saved") { live.tapTag("join") }
                assertTrue("the question makes room", device.wait(Until.gone(By.res("join")), TIMEOUT_MS))
                assertEquals("both stay", setOf(first.id, second.id), savedServers().map { it.id }.toSet())
                assertNotNull("with their sign-ins", savedTicket(first))
                assertNotNull(savedTicket(second))
                assertToast("Not saved") { live.onActivity { it.rename(first, "workbox") } }
                assertToast("Not saved") { live.onActivity { it.keep(first, entry) } }
                live.onActivity { it.openNotifications() }
                assertToast("Not saved") { live.tapTag("notify") }
                assertTrue(savedServers().none { it.notify || it.label != null })
            }
            withoutRoomFor("tickets") {
                live.onActivity { it.useEntry(second, entry) }
                live.tapTag("join")
                waitFor("one record") { savedServers().size == 1 }
                Thread.sleep(1000)
                assertNotNull("the other sign-in could not be deleted", savedTicket(first))
            }
            live.recreate()
            waitFor("the next start to delete it") { savedTicket(first) == null }
            assertNotNull(savedTicket(second))
            withoutRoomFor("servers") {
                assertToast("Not saved") { live.onActivity { it.remove(second) } }
                assertNotNull("still there to be removed again", saved(second))
            }
        }
    }

    @Test
    fun aLinkOnlyFillsInTheForm() = LivePage.startFresh { live ->
        val link = "hare://add?url=${Uri.encode("${relay.origin}/m")}"
        instrumentation.targetContext.startActivity(
            Intent(Intent.ACTION_VIEW, link.toUri()).addCategory(Intent.CATEGORY_BROWSABLE).setPackage(app.packageName).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
        waitFor("the address in the form") { device.findObject(By.res("server-address"))?.text == relay.origin }
        Thread.sleep(2000)
        assertNull(live.onActivity { it.page })
        assertEquals(emptyList<Server>(), savedServers())
        live.tapTag("connect")
        live.tapTag("confirm")
        live.waitForPage(relay.origin)
    }

    @Test
    fun aScannedCodeOnlyFillsInTheForm() = LivePage.startFresh { live ->
        // The emulator has no camera, so the scanner's answer is given here; reading a picture is LibrariesTest.
        val codes = ArrayDeque(listOf("WIFI:S:home;;", "${relay.origin}/m"))
        val scanner = { _: Intent -> Instrumentation.ActivityResult(Activity.RESULT_OK, Intent().putExtra(Intents.Scan.RESULT, codes.removeFirst())) }
        Outgoing.capture(Intents.Scan.ACTION, scanner) {
            live.tapTag("scan")
            live.assertShown("does not hold a server address")
            live.tapTag("scan")
            waitFor("the address in the form") { device.findObject(By.res("server-address"))?.text == relay.origin }
        }
        assertNull(live.onActivity { it.page })
        live.recreate()
        waitFor("the address after a restart") { device.findObject(By.res("server-address"))?.text == relay.origin }
        assertEquals(emptyList<Server>(), savedServers())
    }

    @Test
    fun aServerThatDoesNotKnowTheAppIsExplained() = LivePage.startFresh { live ->
        live.connect(relay.silentOrigin)
        live.assertShown("does not know this app")
        screenshot("silent")
        assertEquals(emptyList<Server>(), savedServers())
        live.tapTag("keep")
        assertTrue("the page in front of the question", device.wait(Until.gone(By.res("keep")), TIMEOUT_MS))
        live.assertInPage("Old server")
        waitFor("the record") { savedServers().size == 1 }
        // Its page has no button for another server, so the app's bar stays.
        live.tapTag("switch-server")
        live.assertShown("Servers")
    }

    @Test
    fun theSignInFormHasAWayToAnotherServer() = LivePage.open(relay) { live ->
        assertNotNull(device.wait(Until.findObject(By.res("switch-server")), TIMEOUT_MS))
        assertTrue("the status bar over the sign-in form", statusBar(live))
        screenshot("sign-in")
        live.signIn(relay)
        assertTrue("signed in, the page has the button itself", device.wait(Until.gone(By.res("switch-server")), TIMEOUT_MS))
        // The page is dark and the phone is light, so the icons of the status bar change with what is in front.
        waitFor("light icons over the page") { !darkIcons(live) }
        waitFor("the page without the status bar") { !statusBar(live) }
        val window = live.onActivity { it.window.decorView.height }
        waitFor("the page to reach both edges") { live.onPage { it.webView.height } == window }
        live.waitForPage("room for the gesture bar", "parseInt(document.documentElement.style.getPropertyValue('--safe-bottom')) > 0")
        // In the page's settings
        live.evaluate("globalThis.hareSameDocument = true")
        live.tap("document.querySelector('[aria-label=\"Settings\"]')")
        live.tap("[...document.querySelectorAll('button')].find(b => b.textContent === 'Switch server')")
        live.assertShown("Open now")
        waitFor("dark icons over the list") { darkIcons(live) }
        waitFor("the status bar over the list") { statusBar(live) }
        screenshot("servers")
        waitFor("the page to know it is hidden") { live.evaluate("document.visibilityState") == "\"hidden\"" }
        device.pressBack()
        waitFor("the page to know it is back") { live.evaluate("document.visibilityState") == "\"visible\"" }
        assertEquals("the same page, not a new one", "true", live.evaluate("!!globalThis.hareSameDocument"))
    }

    private fun statusBar(live: LivePage) = live.onActivity {
        checkNotNull(ViewCompat.getRootWindowInsets(it.window.decorView)).isVisible(WindowInsetsCompat.Type.statusBars())
    }

    private fun darkIcons(live: LivePage) = live.onActivity { WindowCompat.getInsetsController(it.window, it.window.decorView).isAppearanceLightStatusBars }

    @Test
    fun twoAddressesOfOneServerBecomeOneAndTheOtherHelpsOut() = LivePage.open(relay) { live ->
        live.signIn(relay)
        waitFor("the relay's identity") { savedServers().singleOrNull()?.serverId != null }
        live.openSession(relay)
        val first = savedServers().single()

        live.onActivity { it.add() }
        live.connect(relay.entryOrigin)
        assertEquals("until someone signs in it is a server of its own", 2, savedServers().size)
        live.evaluate("localStorage.clear()")
        live.reopen()
        live.signIn(relay)
        live.assertShown("Is this the same server?")
        live.assertShown(relay.origin)
        live.assertShown(relay.entryOrigin)
        screenshot("same-server")
        assertEquals("until the user says so, both stay", 2, savedServers().size)
        live.tapTag("join")
        waitFor("one record") { savedServers().size == 1 }
        val merged = savedServers().single()
        assertEquals(setOf(origin, entry), merged.origins.toSet())
        assertEquals(entry, merged.current)
        assertEquals(relay.username, merged.username)
        assertNotEquals("the record of the open page stays", first.id, merged.id)
        waitFor("the other record's ticket to go") { savedTicket(first) == null }
        assertNotNull(savedTicket(merged))
        live.openSession(relay)

        relay.control("/entry/close")
        try {
            live.onPage { it.load() }
            live.assertShown("Cannot open ${relay.entryOrigin}")
            screenshot("entry-down")
            Thread.sleep(2000)
            assertTrue("the app does not change the address by itself", live.phase() is ServerPage.Phase.Failed)
            live.tapText("Use ${relay.origin}")
            live.waitForPage(relay.origin)
            // The same ticket works here, and the session goes on.
            live.waitForTerminal()
            assertEquals(origin, savedServers().single().current)
        } finally {
            relay.control("/entry/open")
        }
    }

    /** Whoever has an account on a server knows its number and its users, and can put up a page that says it is that server. */
    @Test
    fun aServerThatPretendsToBeAnotherGetsNothingOfIt() = LivePage.open(relay) { live ->
        live.signIn(relay)
        waitFor("the relay's identity") { savedServers().singleOrNull()?.serverId != null }
        val real = savedServers().single()
        live.onActivity { it.add() }
        live.connect(relay.silentOrigin)
        // Not before that page is closed: right after the sign-in it asks the relay for a newer ticket and hands that one over too.
        val ticket = checkNotNull(savedTicket(real)).token
        fun pretend() = live.run(
            """
            const replies = [];
            hareNative.onmessage = (event) => replies.push(JSON.parse(event.data).ok);
            const username = '${relay.username}';
            const messages = [['hello', { api: 1, capabilities: [] }], ['ticket.set', { token: 'made-up', username }],
              ['server.info', { serverId: '${real.serverId}', username, features: ['$NOTIFY_STREAM'], entries: [] }]];
            messages.forEach(([type, payload], i) => hareNative.postMessage(JSON.stringify({ v: 1, id: String(i), type, payload })));
            for (let i = 0; i < 100 && replies.length < messages.length; i += 1) await new Promise((r) => setTimeout(r, 100));
            return replies;
            """,
        ).let { Json.decodeFromJsonElement<List<Boolean>>(it) }
        fun assertUntouched() {
            assertEquals("the real server's record", real, savedServers().find { it.id == real.id })
            // Not printed: it is a sign-in.
            assertTrue("the real server's ticket", savedTicket(real)?.token == ticket)
            assertEquals("where the pretender's ticket goes", listOf(checkNotNull(ServerOrigin.parse(relay.silentOrigin))), savedServers().single { it.id != real.id }.notifyOrigins)
        }
        assertEquals(listOf(true, true, true), pretend())
        assertUntouched()
        live.assertShown("Is this the same server?")
        live.assertShown(relay.origin)
        live.assertShown(relay.silentOrigin)
        screenshot("pretender")
        device.pressBack()
        live.tapTag("keep-apart")
        waitFor("the answer to be kept") { savedServers().any { real.id in it.apartFrom } }
        pretend()
        Thread.sleep(2000)
        assertNull("it does not ask again", device.findObject(By.res("join")))
        assertUntouched()
    }

    @Test
    fun removingAServerForgetsItsSignIn() = LivePage.open(relay) { live ->
        live.signIn(relay)
        val server = savedServers().single()
        waitFor("the ticket") { savedTicket(server) != null }
        live.onActivity { it.switchServer() }
        live.tapText("Remove")
        live.assertShown("This phone forgets the server")
        live.tapTag("confirm")
        live.assertShown("Add a server")
        assertEquals(emptyList<Server>(), savedServers())
        assertNull(savedTicket(server))
        assertFalse(live.onActivity { it.page != null })
    }
}
