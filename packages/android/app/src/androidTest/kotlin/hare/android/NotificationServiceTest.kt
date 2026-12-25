package hare.android

import android.app.LocaleManager
import android.app.Notification
import android.app.NotificationManager
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.LocaleList
import android.os.SystemClock
import android.provider.Settings
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.uiautomator.By
import androidx.test.uiautomator.StaleObjectException
import androidx.test.uiautomator.Until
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

    private fun watch(ticket: Ticket = relay.login(), origins: List<ServerOrigin> = listOf(origin)): Server =
        start(ticket, origins).also { waitForLink(it, LinkState.CONNECTED) }

    private fun start(ticket: Ticket, origins: List<ServerOrigin>): Server {
        val server = Server.at(origins.first()).copy(origins = origins, username = ticket.username, streams = true, notify = true)
        runBlocking {
            app.tickets.save(server.id, ticket)
            app.servers.opened(server, server.current)
        }
        NotificationService.start(app)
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

    /** What the user set for "finished" counts for sessions that finished, whatever else is in the shade. */
    @Test
    fun theOneSoundIsThatOfTheNewOnes() {
        val ticket = relay.login()
        fun done(on: Boolean) = assertEquals(200, relay.api("PUT", "/api/notify/kinds", ticket, """{"kinds":{"done":$on}}""").first)
        val notes = SessionRef(relay.machineId, relay.sessionId)
        done(false)
        try {
            val server = watch()
            relay.put("build", "permission")
            waitForNotice(build, PendingKind.PERMISSION)
            relay.put("docs", "done")
            relay.put(relay.sessionId, "done")
            done(true)
            listOf(docs, notes).forEach { waitForNotice(it, PendingKind.DONE) }
            waitFor("the summary of all three") { summary(server)?.let(::title) == "3 sessions need you" }
            val group = checkNotNull(summary(server))
            assertEquals("the summary makes the sound", Notification.GROUP_ALERT_ALL, group.groupAlertBehavior)
            assertEquals("done", group.channelId)
        } finally {
            done(true)
            relay.put(relay.sessionId, "idle")
        }
    }

    private fun channel(kind: PendingKind) = app.getSystemService(NotificationManager::class.java).getNotificationChannel(Notices.Channel.of(kind).id)

    /** Blocks a kind on the page of the system's settings, or allows it again. */
    private fun allow(kind: PendingKind, on: Boolean) {
        app.startActivity(
            Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, app.packageName)
                .putExtra(Settings.EXTRA_CHANNEL_ID, channel(kind).id).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK),
        )
        val switch = device.wait(Until.findObject(By.pkg("com.android.settings").checkable(true)), TIMEOUT_MS)
        screenshot("channel-${if (on) "blocked" else "allowed"}")
        checkNotNull(switch) { "no switch in the settings" }.click()
        waitFor("the setting") { (channel(kind).importance != NotificationManager.IMPORTANCE_NONE) == on }
        device.pressHome()
    }

    @Test
    @SdkSuppress(minSdkVersion = 33)
    fun whatWaitsAppearsWhenTheUserAllowsItAgain() {
        val server = watch()
        relay.put("build", "question")
        waitForNotice(build, PendingKind.ASK)
        val key = PendingItem.key(docs, PendingKind.ASK)
        allow(PendingKind.ASK, false)
        try {
            waitFor("the notification to go") { notice(build, PendingKind.ASK) == null }
            relay.put("docs", "question")
            waitFor("the list with both") { key in record(server)?.listed.orEmpty() }
            Thread.sleep(1000)
            assertNull(notice(docs, PendingKind.ASK))
        } finally {
            allow(PendingKind.ASK, true)
        }
        for (session in listOf(build, docs)) {
            assertEquals("without sound", Notification.GROUP_ALERT_SUMMARY, waitForNotice(session, PendingKind.ASK).notification.groupAlertBehavior)
        }
        assertNull(record(server)?.seen?.get(key)?.soundedAt)
    }

    @Test
    fun whatTheUserSwipesAwayStaysAway() {
        val server = watch()
        relay.put("build", "permission")
        waitForNotice(build, PendingKind.PERMISSION)
        device.openNotification()
        waitFor("it to go") {
            // Again when the shade was still opening.
            val row = device.wait(Until.findObject(By.textStartsWith("build ")), 1000)
            // The shade may draw the row anew between finding it and asking where it is.
            val at = try { row?.visibleCenter } catch (_: StaleObjectException) { null }
            at?.let { flick(device.displayWidth / 10, device.displayWidth * 9 / 10, it.y) }
            Thread.sleep(1000)
            notice(build, PendingKind.PERMISSION) == null
        }
        device.pressBack()
        val key = PendingItem.key(build, PendingKind.PERMISSION)
        waitFor("the app to hear of it") { record(server)?.seen?.get(key)?.wanted == false }

        relay.control("/relay/restart")
        val back = System.currentTimeMillis()
        waitFor("a list from the new relay with it") { record(server).let { it != null && it.heardAt > back && key in it.listed } }
        relay.put("docs", "permission")
        waitForNotice(docs, PendingKind.PERMISSION)
        assertNull(notice(build, PendingKind.PERMISSION))
    }

    /** With six servers each has room for two. */
    @Test
    fun whatTheSummaryNamedGetsItsNotificationWhenThereIsRoom() {
        val notes = SessionRef(relay.machineId, relay.sessionId)
        runBlocking {
            repeat(5) { Server.at(origin).copy(streams = true, notify = true).let { other -> app.servers.opened(other, origin) } }
        }
        try {
            val server = watch()
            val order = listOf(build, docs, notes)
            order.forEach {
                relay.put(it.sessionId, "permission")
                waitForNotice(it, PendingKind.PERMISSION)
            }
            waitFor("the oldest to make room") { notice(build, PendingKind.PERMISSION) == null }
            waitFor("the summary of all three") { summary(server)?.let(::title) == "3 sessions need you" }

            // As the system does with one that is swiped away.
            val swiped = waitForNotice(docs, PendingKind.PERMISSION)
            app.getSystemService(NotificationManager::class.java).cancel(swiped.tag, swiped.id)
            swiped.notification.deleteIntent.send()
            assertEquals("without sound", Notification.GROUP_ALERT_SUMMARY, waitForNotice(build, PendingKind.PERMISSION).notification.groupAlertBehavior)
            waitFor("the summary of two") { summary(server)?.let(::title) == "2 sessions need you" }

            relay.put("docs", "question")
            val key = PendingItem.key(docs, PendingKind.ASK)
            waitFor("one only the summary shows") { summary(server)?.let(::title) == "3 sessions need you" && record(server)?.seen?.get(key)?.summarized == true }
            assertNull(notice(docs, PendingKind.ASK))
            checkNotNull(summary(server)).deleteIntent.send()
            waitFor("all to go with the summary") { notices().none { it.id == Notices.ID_SESSION || it.id == Notices.ID_SUMMARY } }
            assertEquals(false, record(server)?.seen?.get(key)?.wanted)
        } finally {
            relay.put(relay.sessionId, "idle")
        }
    }

    @Test
    @SdkSuppress(minSdkVersion = 33)
    fun theNamesInTheSettingsFollowTheLanguage() {
        watch()
        val languages = app.getSystemService(LocaleManager::class.java)
        fun name() = channel(PendingKind.ASK).name.toString()
        assertEquals("Waiting for your answer", name())
        languages.applicationLocales = LocaleList.forLanguageTags("zh-CN")
        try {
            waitFor("the Chinese name") { name() == "等你回答" }
        } finally {
            languages.applicationLocales = LocaleList.getEmptyLocaleList()
        }
        waitFor("the English name") { name() == "Waiting for your answer" }
    }

    private val connectivity = app.getSystemService(ConnectivityManager::class.java)

    private fun online() = @Suppress("DEPRECATION") connectivity.allNetworks.any {
        val network = connectivity.getNetworkCapabilities(it)
        network != null && network.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) && network.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
    }

    private fun vpn(on: Boolean) {
        val tests = instrumentation.context.packageName
        device.executeShellCommand("appops set $tests ACTIVATE_VPN allow")
        // Also when nothing of that package has run yet, and at once.
        device.executeShellCommand("am broadcast -f 0x10000020 -n $tests/hare.android.vpn.SplitVpn\$Switch --ez on $on")
        waitFor("the VPN to be ${if (on) "on" else "off"}") {
            (connectivity.getNetworkCapabilities(connectivity.activeNetwork)?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true) == on
        }
    }

    /** With Tailscale the app's own network, the VPN, stays the same one while the phone has no network. */
    @Test
    fun underAVpnThePhoneComingBackOnlineEndsTheWait() {
        val ticket = relay.login()
        vpn(on = true)
        try {
            device.executeShellCommand("svc data disable")
            waitFor("the phone to be offline") { !online() }
            val vpn = connectivity.activeNetwork
            val server = start(ticket, listOf(origin))
            // The pauses are 2, 4, 8, 16, 32 and 64 seconds, a fifth more or less: after 80 seconds the last of these has 20 to go.
            Thread.sleep(80_000)
            assertEquals(LinkState.WAITING, app.links.value[server.id]?.state)
            device.executeShellCommand("svc data enable")
            val end = SystemClock.elapsedRealtime() + 15_000
            while (app.links.value[server.id]?.state != LinkState.CONNECTED && SystemClock.elapsedRealtime() < end) Thread.sleep(100)
            assertEquals("connected without waiting for the end of the pause", LinkState.CONNECTED, app.links.value[server.id]?.state)
            assertEquals("the app's network is still the same", vpn, connectivity.activeNetwork)
        } finally {
            device.executeShellCommand("svc data enable")
            vpn(on = false)
            waitFor("the relay to be in reach") { runCatching { relay.login() }.isSuccess }
        }
    }

    @Test
    fun theRelayMayRestartWithoutASecondNotice() {
        val server = watch()
        relay.put("build", "permission")
        waitForNotice(build, PendingKind.PERMISSION)
        val key = PendingItem.key(build, PendingKind.PERMISSION)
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
            waitForLink(server, LinkState.CONNECTED)
            assertEquals("the page's address stays the user's choice", entry, savedServers().single().current)
            assertEquals("the test takes the way the notifications come", RelayClient.TestResult.SENT, runBlocking { app.sendTest(server.id) })
            waitFor("the test notification") { notices().any { it.id == Notices.ID_TEST } }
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
