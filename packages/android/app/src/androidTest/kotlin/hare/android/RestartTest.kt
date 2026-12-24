package hare.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The two halves around the end of the app's process. The tests run in that process, so packages/android/device-tests.sh
 * runs one half, kills the app and runs the other.
 */
@RunWith(AndroidJUnit4::class)
class RestartTest {
    private val relay = LiveRelay.fromArguments()

    @Test
    fun beforeTheProcessIsKilled() = LivePage.open(relay) { live ->
        live.signIn(relay)
        live.openSession(relay)
        waitFor("the ticket") { savedTicket(savedServers().single()) != null }
        // Chromium writes the page's storage, where the open terminals are, within a few seconds.
        Thread.sleep(8000)
    }

    @Test
    fun afterTheProcessWasKilled() = LivePage.start { live ->
        live.waitForPage(relay.origin)
        live.waitForTerminal()
        assertEquals("no sign-in form", "0", live.evaluate("document.querySelectorAll('form input[name=password]').length"))
        live.enter("echo again-$((10+3))")
        live.waitForOutput("again-13")

        live.evaluate("globalThis.hareSameDocument = true")
        relay.control("/relay/restart")
        live.waitForTerminal()
        live.enter("echo relay-$((20+4))")
        live.waitForOutput("relay-24")
        screenshot("after-restart")
        assertEquals("the page recovered by itself", "true", live.evaluate("!!globalThis.hareSameDocument"))

        // A WebSocket that fails is reported by Chromium with its address, which holds the ticket.
        val ticket = checkNotNull(savedTicket(savedServers().single()))
        val log = device.executeShellCommand("logcat -d")
        assertTrue("the log is there", log.length > 1000)
        assertFalse("the ticket is in the system log", log.contains(ticket.token))
        assertFalse("a ticket is in the system log", Regex("token=ey").containsMatchIn(log))
    }

    /**
     * Leaves the app signed in with notifications on. device-tests.sh goes on without any test code in the app's process:
     * an app under test may do things in the background that Android forbids others.
     */
    @Test
    fun turnNotificationsOn() = LivePage.startFresh { live ->
        allowNotifications()
        // Through the second entry, which the script can take away.
        live.connect(relay.entryOrigin)
        live.signIn(relay)
        waitFor("the relay's features") { savedServers().single().streams }
        val server = savedServers().single()
        runBlocking { app.servers.notify(server.id, true) }
        waitForLink(server, LinkState.CONNECTED)
        waitFor("the ticket") { savedTicket(server) != null }
    }
}
