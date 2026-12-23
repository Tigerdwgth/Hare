package hare.android

import android.app.Activity
import android.app.Instrumentation
import android.content.Intent
import android.net.Uri
import androidx.core.net.toUri
import androidx.core.view.WindowCompat
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Until
import com.google.zxing.client.android.Intents
import kotlinx.coroutines.runBlocking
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
    fun aSavedServerThatMovedIsAskedAbout() {
        forgetServers()
        val old = checkNotNull(ServerOrigin.parse(relay.redirectOrigin))
        runBlocking { app.servers.opened(Server.at(old), old) }
        LivePage.start { live ->
            live.assertShown("The server sends you on to ${relay.origin}")
            live.tapTag("confirm")
            live.waitForPage(relay.origin)
            waitFor("the record") { savedServers().singleOrNull()?.origins == listOf(old, origin) }
            assertEquals(origin, savedServers().single().current)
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
        live.assertShown("Old server")
        waitFor("the record") { savedServers().size == 1 }
        // Its page has no button for another server, so the app's bar stays.
        live.tapTag("switch-server")
        live.assertShown("Servers")
    }

    @Test
    fun theSignInFormHasAWayToAnotherServer() = LivePage.open(relay) { live ->
        assertNotNull(device.wait(Until.findObject(By.res("switch-server")), TIMEOUT_MS))
        screenshot("sign-in")
        live.signIn(relay)
        assertTrue("signed in, the page has the button itself", device.wait(Until.gone(By.res("switch-server")), TIMEOUT_MS))
        // The page is dark and the phone is light, so the icons of the status bar change with what is in front.
        waitFor("light icons over the page") { !darkIcons(live) }
        // Under Profile in the page
        live.evaluate("globalThis.hareSameDocument = true")
        live.tap("document.querySelector('[aria-label=\"Profile\"]')")
        live.tap("[...document.querySelectorAll('button')].find(b => b.textContent === 'Switch server')")
        live.assertShown("Open now")
        waitFor("dark icons over the list") { darkIcons(live) }
        screenshot("servers")
        waitFor("the page to know it is hidden") { live.evaluate("document.visibilityState") == "\"hidden\"" }
        device.pressBack()
        waitFor("the page to know it is back") { live.evaluate("document.visibilityState") == "\"visible\"" }
        assertEquals("the same page, not a new one", "true", live.evaluate("!!globalThis.hareSameDocument"))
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
        waitFor("one record") { savedServers().size == 1 }
        val merged = savedServers().single()
        assertEquals(setOf(origin, entry), merged.origins.toSet())
        assertEquals(entry, merged.current)
        assertEquals(relay.username, merged.username)
        assertNotEquals("the record of the open page stays", first.id, merged.id)
        assertNull("the other record's ticket is gone", savedTicket(first))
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
