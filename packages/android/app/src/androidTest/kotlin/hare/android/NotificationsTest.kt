package hare.android

import android.content.Intent
import androidx.core.net.toUri
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Until
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** Notifications as the user meets them: turned on, tapped, and left out for the session on screen. */
@RunWith(AndroidJUnit4::class)
@SdkSuppress(minSdkVersion = 33)
class NotificationsTest {
    private val relay = LiveRelay.fromArguments()
    private val build = SessionRef(relay.machineId, "build")
    private val docs = SessionRef(relay.machineId, "docs")

    @Before
    fun nothingWaits() = listOf(build, docs).forEach { relay.put(it.sessionId, "idle") }

    @After
    fun leaveNothingBehind() {
        forgetServers()
        nothingWaits()
    }

    /** Signed in, on the session list, with notifications on. */
    private fun watched(test: (LivePage, Server) -> Unit) = LivePage.open(relay) { live ->
        allowNotifications()
        live.signIn(relay)
        waitFor("the relay's features") { savedServers().single().streams }
        val server = savedServers().single()
        runBlocking { app.servers.notify(server.id, true) }
        waitForLink(server, LinkState.CONNECTED)
        test(live, server)
    }

    @Test
    fun theyAreTurnedOnAndTriedFromThePage() = LivePage.open(relay) { live ->
        live.signIn(relay)
        waitFor("the relay's features") { savedServers().single().streams }
        assertTrue("off until the user turns it on", app.links.value.isEmpty())
        live.tap("document.querySelector('[aria-label=\"Settings\"]')")
        live.tap("[...document.querySelectorAll('[role=tab]')].find(b => b.textContent === 'Notifications')")
        live.tap("[...document.querySelectorAll('button')].find(b => b.textContent === \"Open the app's notification settings\")")
        live.assertShown("Hare tells you when a session waits for you")
        live.tapTag("notify")
        // Android asks once per installation, and another test may have come first.
        device.wait(Until.findObject(By.res("com.android.permissioncontroller:id/permission_allow_button")), 5000)?.click()
        val server = savedServers().single()
        waitForLink(server, LinkState.CONNECTED)
        live.assertShown("Last contact")
        live.tapTag("notify-test")
        live.assertShown("Sent. It should be here now.")
        waitFor("the test notification") { notices().any { it.id == Notices.ID_TEST } }
        screenshot("notification-settings")
        live.tapTag("notify")
        waitFor("the end of the service") { app.links.value.isEmpty() && notices().none { it.id == Notices.ID_SERVICE } }
        device.pressBack()
        live.waitForPage("the page again", "document.visibilityState === 'visible'")
    }

    @Test
    fun tappingANoticeOpensItsSession() = watched { live, _ ->
        live.openSession(relay)
        device.pressHome()
        relay.put("docs", "question")
        waitForNotice(docs, PendingKind.ASK)
        device.openNotification()
        // The title, in the user's language on the relay, starts with the name of the session.
        val shown = device.wait(Until.findObject(By.textStartsWith("docs ")), TIMEOUT_MS)
        assertNotNull("the notification in the shade", shown)
        shown.click()
        waitFor("the session of the notification") { live.onPage { it.session } == docs && app.viewing?.session == docs }
        live.waitForTerminal()
        waitFor("the tapped notification to go") { notice(docs, PendingKind.ASK) == null }
    }

    /** How the shade shows and opens a group differs between phones, so this starts at what a tap on its summary sends. */
    @Test
    fun openingTheSummaryDealsWithAllOfThem() = watched { live, server ->
        listOf(build, docs).forEach {
            relay.put(it.sessionId, "permission")
            waitForNotice(it, PendingKind.PERMISSION)
        }
        waitFor("the summary") { notices().any { it.id == Notices.ID_SUMMARY } }
        live.onActivity { notices().first { it.id == Notices.ID_SUMMARY }.notification.contentIntent.send() }
        // As the system does with a tapped group.
        app.notices.clear(server.id)
        val keys = listOf(build, docs).map { PendingItem.key(it, PendingKind.PERMISSION) }
        waitFor("the app to know") { keys.all { record(server)?.seen?.get(it)?.wanted == false } }
        relay.control("/relay/restart")
        val back = System.currentTimeMillis()
        waitFor("a list from the new relay with them") { record(server).let { it != null && it.heardAt > back && it.listed.containsAll(keys) } }
        relay.put("docs", "question")
        waitForNotice(docs, PendingKind.ASK)
        assertNull(notice(build, PendingKind.PERMISSION))
    }

    /** The user adds a second address of a server whose notifications are on. */
    @Test
    fun whatWaitsStaysWhenTwoRecordsBecomeOne() = watched { live, first ->
        relay.put("docs", "question")
        val key = PendingItem.key(docs, PendingKind.ASK)
        waitForNotice(docs, PendingKind.ASK)
        val sounded = record(first)?.seen?.get(key)?.soundedAt
        assertNotNull(sounded)
        live.onActivity { it.add() }
        live.connect(relay.entryOrigin)
        live.evaluate("localStorage.clear()")
        live.reopen()
        live.signIn(relay)
        live.tapTag("join")
        waitFor("one record") { savedServers().size == 1 }
        val joined = savedServers().single()
        waitForLink(joined, LinkState.CONNECTED)
        waitFor("the notification under the new record") { notice(docs, PendingKind.ASK)?.tag?.startsWith(joined.id) == true }
        assertEquals("no second sound", sounded, record(joined)?.seen?.get(key)?.soundedAt)
        relay.put("build", "question")
        waitForNotice(build, PendingKind.ASK)
    }

    @Test
    fun signingOutOnThePageEndsTheConnection() = watched { live, server ->
        fun sendTest() = relay.api("POST", "/api/notify/test", relay.login(), """{"channel":"app"}""").first
        assertEquals(200, sendTest())
        fun signOutIn(place: String) = "[...document.querySelectorAll('$place button')].find(b => b.textContent.trim() === 'Sign out')"
        live.tap("document.querySelector('[aria-label=\"Settings\"]')")
        live.tap(signOutIn("body"))
        live.tap(signOutIn("[role=alertdialog]"))
        waitForLink(server, LinkState.SIGNED_OUT)
        assertNull(savedTicket(server))
        waitFor("the relay to have no app connected") { sendTest() == 404 }
    }

    @Test
    fun aLinkOpensTheSessionInANewApp() {
        watched { _, _ -> }
        val server = savedServers().single()
        val link = OpenLink(checkNotNull(server.serverId), build)
        LivePage.start(Intent(Intent.ACTION_VIEW, link.address.toUri())) { live ->
            live.waitForPage(relay.origin)
            waitFor("the session of the link") { live.onPage { it.session } == build && app.viewing?.session == build }
            live.waitForTerminal()
        }
        LivePage.start(Intent(Intent.ACTION_VIEW, "hare://open?server=unknown&open=x::y".toUri())) { live ->
            live.waitForPage(relay.origin)
            assertEquals("another server is not made up", 1, savedServers().size)
            assertFalse(live.onPage { it.session } == SessionRef("x", "y"))
        }
    }

    @Test
    fun theSessionOnScreenIsNotAnnounced() = watched { live, server ->
        live.openSession(relay, "build")
        waitFor("the app to know it is on screen") { app.viewing == Viewing(server.id, build) }
        relay.put("build", "permission")
        waitFor("the list with it") { PendingItem.key(build, PendingKind.PERMISSION) in record(server)?.listed.orEmpty() }
        relay.put("docs", "permission")
        waitForNotice(docs, PendingKind.PERMISSION)
        assertNull(notice(build, PendingKind.PERMISSION))

        device.pressHome()
        waitFor("the app to be out of sight") { app.viewing == null }
        relay.put("build", "question")
        waitForNotice(build, PendingKind.ASK)
    }
}
