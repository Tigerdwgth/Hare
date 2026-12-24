package hare.android

import android.app.Notification
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.uiautomator.By
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import kotlin.time.Duration.Companion.days

/**
 * The notification service against the real relay, on every Android version: it needs no page. The waiting sessions are real
 * ones, whose agent hooks report to a real dev machine.
 */
@RunWith(AndroidJUnit4::class)
class NotificationServiceTest {
    private val relay = LiveRelay.fromArguments()
    private val origin = checkNotNull(ServerOrigin.parse(relay.origin))
    private val entry = checkNotNull(ServerOrigin.parse(relay.entryOrigin))
    private val build = SessionRef(relay.machineId, "build")
    private val docs = SessionRef(relay.machineId, "docs")

    @Before
    fun nothingWaits() {
        allowNotifications()
        forgetServers()
        settle()
    }

    @After
    fun leaveNothingBehind() {
        forgetServers()
        settle()
    }

    private fun settle() = listOf(build, docs).forEach { relay.put(it.sessionId, "idle") }

    private fun watch(ticket: Ticket = relay.login(), origins: List<ServerOrigin> = listOf(origin)): Server {
        val server = Server.at(origins.first()).copy(origins = origins, username = ticket.username, streams = true, notify = true)
        runBlocking {
            app.tickets.save(server.id, ticket)
            app.servers.opened(server, server.current)
        }
        NotificationService.start(app)
        waitForLink(server, LinkState.CONNECTED)
        return server
    }

    private fun summary(server: Server): Notification? = notices().find { it.id == Notices.ID_SUMMARY && it.tag == server.id }?.notification

    private fun title(notification: Notification) = notification.extras.getCharSequence(Notification.EXTRA_TITLE).toString()

    /** Asks the relay for a test notification with a sign-in of its own; the status says whether an app is connected. */
    private fun sendTest(ticket: Ticket) = relay.api("POST", "/api/notify/test", ticket, """{"channel":"app"}""").first

    @Test
    fun whatWaitsAppearsAndGoesWithIt() {
        relay.put("docs", "permission")
        val server = watch()
        relay.put("build", "permission")
        val permission = waitForNotice(build, PendingKind.PERMISSION).notification
        assertEquals("permission", permission.channelId)
        assertTrue(title(permission), title(permission).startsWith("build"))
        assertNull("what waited before is old news", notice(docs, PendingKind.PERMISSION))
        waitFor("the summary") { summary(server) != null }
        device.openNotification()
        waitFor("it in the shade") { device.hasObject(By.textContains("build")) }
        screenshot("notification")
        device.pressBack()

        relay.put("build", "question")
        assertEquals("ask", waitForNotice(build, PendingKind.ASK).notification.channelId)
        waitFor("the first one to go") { notice(build, PendingKind.PERMISSION) == null }
        relay.put("build", "idle")
        waitFor("nothing to be left") { notices().map { it.id } == listOf(Notices.ID_SERVICE) }
    }

    @Test
    fun severalAtOnceMakeOneSound() {
        val ticket = relay.login()
        fun permissions(on: Boolean) = assertEquals(200, relay.api("PUT", "/api/notify/kinds", ticket, """{"kinds":{"permission":$on}}""").first)
        permissions(false)
        try {
            val server = watch()
            relay.put("build", "permission")
            relay.put("docs", "permission")
            permissions(true)
            val together = listOf(build, docs).map { waitForNotice(it, PendingKind.PERMISSION).notification }
            waitFor("the summary") { summary(server) != null }
            val group = checkNotNull(summary(server))
            assertEquals("2 sessions need you", title(group))
            assertEquals("the summary makes the sound", Notification.GROUP_ALERT_ALL, group.groupAlertBehavior)
            assertEquals("permission", group.channelId)
            for (one in together) {
                assertEquals("the others leave it to the summary", Notification.GROUP_ALERT_SUMMARY, one.groupAlertBehavior)
                assertEquals(group.group, one.group)
            }

            relay.put("docs", "question")
            val alone = waitForNotice(docs, PendingKind.ASK).notification
            assertEquals("one alone makes its own sound", Notification.GROUP_ALERT_ALL, alone.groupAlertBehavior)
            waitFor("a silent summary") { summary(server)?.groupAlertBehavior == Notification.GROUP_ALERT_CHILDREN }
        } finally {
            permissions(true)
        }
    }

    @Test
    fun theRelayMayRestartWithoutASecondNotice() {
        val server = watch()
        relay.put("build", "permission")
        waitForNotice(build, PendingKind.PERMISSION)
        val key = PendingItem.key(build, PendingKind.PERMISSION)
        // It is written down just after it is shown.
        waitFor("the record of it") { record(server)?.seen?.get(key)?.soundedAt != null }
        val before = record(server)?.seen?.get(key)?.soundedAt
        relay.control("/relay/restart")
        val back = System.currentTimeMillis()
        waitFor("a list from the new relay") { (record(server)?.heardAt ?: 0) > back }
        waitForLink(server, LinkState.CONNECTED)
        // The dev machine reports to the new relay a little later than this app, so the item may have been gone for a moment.
        waitFor("the item in the new relay's list") { key in record(server)?.listed.orEmpty() }
        waitForNotice(build, PendingKind.PERMISSION)
        assertEquals("no second sound", before, record(server)?.seen?.get(key)?.soundedAt)
        relay.put("docs", "done")
        assertEquals("done", waitForNotice(docs, PendingKind.DONE).notification.channelId)
    }

    @Test
    fun anotherEntryTakesOverWhenOneIsGone() {
        val server = watch(origins = listOf(entry, origin))
        relay.control("/entry/close")
        try {
            relay.put("build", "permission")
            waitForNotice(build, PendingKind.PERMISSION)
            assertEquals("the page's address stays the user's choice", entry, savedServers().single().current)
        } finally {
            relay.control("/entry/open")
        }
        waitForLink(server, LinkState.CONNECTED)
    }

    @Test
    fun signingOutClosesTheConnection() {
        val ticket = relay.login()
        val server = watch(ticket)
        val other = relay.login()
        assertEquals(200, sendTest(other))
        waitFor("the test notification") { notices().any { it.id == Notices.ID_TEST } }
        relay.put("build", "permission")
        waitForNotice(build, PendingKind.PERMISSION)

        runBlocking { app.tickets.clear(server.id, ticket.token) }
        waitFor("the relay to have no app connected") { sendTest(other) == 404 }
        waitForLink(server, LinkState.SIGNED_OUT)
        waitFor("what it said to go too") { notice(build, PendingKind.PERMISSION) == null }

        runBlocking { app.tickets.save(server.id, relay.login()) }
        waitForLink(server, LinkState.CONNECTED)
        assertEquals(200, sendTest(other))
    }

    @Test
    fun turningItOffEndsTheService() {
        val server = watch()
        runBlocking { app.servers.notify(server.id, false) }
        waitFor("the relay to have no app connected") { sendTest(relay.login()) == 404 }
        waitFor("the end of the service") { notices().isEmpty() && app.links.value.isEmpty() }
        waitFor("no memory of it") { record(server) == null }
    }

    /** What happens to this phone when the password is changed somewhere else. */
    @Test
    fun aRefusedTicketIsForgottenAndTheUserIsTold() {
        val name = "bob-${System.currentTimeMillis()}"
        assertEquals(200, relay.api("POST", "/api/admin/users", relay.login(), """{"username":"$name","password":"bob-pass"}""").first)
        val server = watch(relay.login(name, "bob-pass"))
        val changed = relay.api("POST", "/api/change-password", relay.login(name, "bob-pass"), """{"oldPassword":"bob-pass","newPassword":"bob-other"}""")
        assertEquals(200, changed.first)
        waitFor("the ticket to be deleted") { savedTicket(server) == null }
        waitFor("the request to sign in") { notices().any { it.id == Notices.ID_SIGN_IN && it.tag == server.id } }
        waitForLink(server, LinkState.SIGNED_OUT)

        runBlocking { app.tickets.save(server.id, relay.login(name, "bob-other")) }
        waitForLink(server, LinkState.CONNECTED)
        waitFor("the request to go") { notices().none { it.id == Notices.ID_SIGN_IN } }
    }

    @Test
    fun aTicketNearItsEndIsRenewedAndStillBelongsToThePage() {
        val old = Ticket(Json.decodeFromString(relay.control("/ticket/aging")), relay.username)
        assertTrue(TicketLife.needsRenewal(old.token, System.currentTimeMillis()))
        val server = watch(old)
        val new = checkNotNull(savedTicket(server))
        assertNotEquals(old.token, new.token)
        assertTrue(checkNotNull(TicketLife.expiresAt(new.token)) > System.currentTimeMillis() + 29.days.inWholeMilliseconds)
        // A page that was open all the time signs out with the ticket it knows.
        runBlocking { app.tickets.clear(server.id, old.token) }
        assertNull(savedTicket(server))
        waitForLink(server, LinkState.SIGNED_OUT)
    }
}
