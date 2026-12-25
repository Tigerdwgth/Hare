package hare.android

import android.app.Notification
import android.app.NotificationManager
import android.content.ComponentName
import android.content.pm.PackageManager
import android.service.notification.StatusBarNotification
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** More waiting sessions than Android shows notifications, in the real shade: on Android 10 it drops the 26th, later the 51st. */
@RunWith(AndroidJUnit4::class)
class NoticesTest {
    private var now = System.currentTimeMillis()

    @Before
    fun emptyShade() {
        restartReceiver(PackageManager.COMPONENT_ENABLED_STATE_DISABLED)
        allowNotifications()
        forgetServers()
        app.notices.createChannels()
        app.noticeBlocked()
    }

    @After
    fun leaveNothingBehind() {
        forgetServers()
        restartReceiver(PackageManager.COMPONENT_ENABLED_STATE_DEFAULT)
    }

    /**
     * A new emulator tells apps minutes later that it has started. That starts the real service, which takes away the
     * notifications of these servers, as nobody has signed in to them.
     */
    private fun restartReceiver(state: Int) =
        app.packageManager.setComponentEnabledSetting(ComponentName(app, RestartReceiver::class.java), state, PackageManager.DONT_KILL_APP)

    /** What the connection of one server does with the relay's lists, without the connection. */
    private inner class Watched(name: String) {
        val server: Server = Server.at(checkNotNull(ServerOrigin.parse("https://$name.example.com"))).copy(streams = true, notify = true)
        private val link = NotificationLink(app, server.id, WakeTimer(app), MutableStateFlow(Reach()))
        private var listed = false

        init {
            runBlocking { app.servers.opened(server, server.current) }
        }

        suspend fun take(items: List<PendingItem>) = link.take(NotifyMessage.Snapshot(items, heartbeatMs = 240_000), "alice", sameConnection = listed)

        fun list(items: List<PendingItem>) {
            onMain { take(items) }
            listed = true
        }

        val summary: Notification? get() = notices().find { it.id == Notices.ID_SUMMARY && it.tag == server.id }?.notification

        fun assertShadeAsRecorded(posted: Int) {
            val recorded = checkNotNull(record(server)).seen.filterValues { it.posted }.keys
            assertEquals(posted, recorded.size)
            waitFor("the shade to be as recorded") { app.notices.shown(server.id) == recorded }
        }
    }

    private fun onMain(work: suspend () -> Unit) = runBlocking(Dispatchers.Main) { work() }

    /**
     * Uses up what Android lets an app post in a moment, and the app does not know: Android posts for it too. New ones are
     * never dropped but count, so after these any change is dropped for the better part of a second.
     */
    private fun useUpTheRate() {
        val manager = app.getSystemService(NotificationManager::class.java)
        fun scratch() = notices().count { it.id == ID_BURST }
        // From here on the app sees no reason to wait by itself.
        Thread.sleep(PostPace.GAP)
        // After a quiet hour Android lets more pass than may be up at the same time.
        for (round in 1..4) {
            waitFor("room for the burst") { scratch() == 0 }
            val tags = (1..BURST).map { "burst $round $it" }
            val notification = Notification.Builder(app, Notices.Channel.CONNECTION.id).setSmallIcon(R.drawable.ic_notification).setGroup("burst").build()
            for (tag in tags) manager.notify(tag, ID_BURST, notification)
            waitFor("the burst") { scratch() == BURST }
            // Up to Android 13 they count a moment after they are listed.
            Thread.sleep(PostPace.COUNTS_WITHIN)
            for (tag in tags) manager.cancel(tag, ID_BURST)
        }
    }

    /** What the system says about when it last took this notification. */
    private fun assertPostedOnce(find: () -> StatusBarNotification?) {
        val posted = checkNotNull(find()).postTime
        Thread.sleep(5_000)
        assertEquals("not once more", posted, checkNotNull(find()).postTime)
    }

    private fun waiting(session: String, kind: PendingKind) = PendingItem(SessionRef("workbox", session), kind, now++, "$session waits", "workbox")

    private fun Notification?.title() = this?.extras?.getCharSequence(Notification.EXTRA_TITLE)?.toString()

    @Test
    fun aServerWithManyWaitingSessionsDoesNotTakeTheRoomOfAnother() {
        val crowded = Watched("crowded")
        val other = Watched("other")
        crowded.list(emptyList())
        other.list(emptyList())
        for (round in 1..5) crowded.list((1..60).map { waiting("crowd-$round-$it", PendingKind.PERMISSION) })
        waitFor("the summary of all") { crowded.summary.title() == "60 sessions need you" }

        val mine = waiting("mine", PendingKind.PERMISSION)
        other.list(listOf(mine))
        assertEquals("it is heard", Notification.GROUP_ALERT_ALL, waitForNotice(mine.session, mine.kind).notification.groupAlertBehavior)
        waitFor("its summary") { other.summary.title() == "1 session needs you" }
        crowded.assertShadeAsRecorded(noticeRoom(2))
        other.assertShadeAsRecorded(1)

        other.list(listOf(mine) + (1..60).map { waiting("mine-$it", PendingKind.PERMISSION) })
        waitFor("the summary of all") { other.summary.title() == "61 sessions need you" }
        other.assertShadeAsRecorded(noticeRoom(2))
        onMain { app.notices.showTest(NotifyMessage.Test("test", "test")) }
        waitFor("the test notification") { notices().any { it.id == Notices.ID_TEST } }
        assertTrue(notices().size <= 25)
    }

    @Test
    fun aSummaryThatAndroidDropsIsPostedAgainAndSoundsOnce() {
        val server = Watched("workbox")
        server.list(emptyList())
        val before = listOf(waiting("build", PendingKind.ASK), waiting("docs", PendingKind.ASK))
        server.list(before)
        waitFor("the summary of two") { server.summary.title() == "2 sessions need you" }

        useUpTheRate()
        server.list(before + waiting("notes", PendingKind.PERMISSION) + waiting("tests", PendingKind.PERMISSION))
        waitFor("the summary of four") { server.summary.title() == "4 sessions need you" }
        assertEquals("it is heard", Notification.GROUP_ALERT_ALL, server.summary?.groupAlertBehavior)
        assertEquals("permission", server.summary?.channelId)
        assertPostedOnce { notices().find { it.id == Notices.ID_SUMMARY } }
    }

    /** The question was answered, and before the app heard of it the session asked the next one. */
    @Test
    fun aSessionThatAsksAgainIsHeardAgain() {
        val server = Watched("workbox")
        server.list(emptyList())
        val docs = waiting("docs", PendingKind.ASK)
        val build = waiting("build", PendingKind.ASK)
        server.list(listOf(docs, build))
        waitForNotice(build.session, build.kind)
        // The app makes no sound twice in half a minute for the same session, so this is the record of one that asked before.
        runBlocking { app.alerts.update(server.server.id) { last -> checkNotNull(last).copy(seen = last.seen.mapValues { it.value.copy(soundedAt = null) }) } }

        useUpTheRate()
        val again = waiting("docs", PendingKind.ASK)
        server.list(listOf(again, build))
        waitFor("the new question") { notice(docs.session, docs.kind)?.notification?.`when` == again.at }
        assertEquals("its own sound", Notification.GROUP_ALERT_ALL, notice(docs.session, docs.kind)?.notification?.groupAlertBehavior)
        assertPostedOnce { notice(docs.session, docs.kind) }
    }

    @Test
    fun theServiceNoticeSaysTheLatestStateAfterABurst() {
        fun show(state: LinkState) = onMain { app.notices.showService(listOf("workbox" to state)) }
        fun text() = notices().find { it.id == Notices.ID_SERVICE }?.notification?.extras?.getCharSequence(Notification.EXTRA_TEXT).toString()
        try {
            show(LinkState.CONNECTING)
            useUpTheRate()
            show(LinkState.CONNECTED)
            waitFor("the latest state") { app.getString(LinkState.CONNECTED.label) in text() }
        } finally {
            onMain { app.notices.removeService() }
        }
    }

    @Test
    fun nothingIsShownWhenTheUserSignsOutDuringTheWait() {
        val server = Watched("workbox")
        server.list(emptyList())
        val first = waiting("docs", PendingKind.ASK)
        server.list(listOf(first))
        waitForNotice(first.session, first.kind)
        val second = waiting("build", PendingKind.ASK)
        runBlocking(Dispatchers.Main) {
            val news = launch(start = CoroutineStart.UNDISPATCHED) { server.take(listOf(first, second)) }
            // Shorter than the wait after the notification before.
            delay(300)
            assertFalse("it is not remembered yet", second.key in checkNotNull(app.alerts.read(server.server.id)).seen)
            news.cancelAndJoin()
            app.notices.clear(server.server.id)
        }
        Thread.sleep(5_000)
        assertTrue(notices().none { it.tag.orEmpty().startsWith(server.server.id) })
        server.list(listOf(first, second))
        assertEquals("it is still news", Notification.GROUP_ALERT_ALL, waitForNotice(second.session, second.kind).notification.groupAlertBehavior)
    }

    @Test
    fun whatHasNoRoomIsHeardThroughTheSummaryAndTheMostUrgentGetsRoom() {
        val server = Watched("workbox")
        server.list(emptyList())
        val asks = (1..noticeRoom(1)).map { waiting("ask-$it", PendingKind.ASK) }
        server.list(asks)
        server.assertShadeAsRecorded(asks.size)

        val done = waiting("done", PendingKind.DONE)
        server.list(asks + done)
        waitFor("the summary to sound for it") { server.summary?.let { it.channelId == "done" && it.groupAlertBehavior == Notification.GROUP_ALERT_ALL } == true }
        assertEquals("${asks.size + 1} sessions need you", server.summary.title())
        assertNull(notice(done.session, done.kind))

        val permission = waiting("permission", PendingKind.PERMISSION)
        server.list(asks + done + permission)
        assertEquals("its own sound", Notification.GROUP_ALERT_ALL, waitForNotice(permission.session, permission.kind).notification.groupAlertBehavior)
        waitFor("the oldest question to make room") { notice(asks.first().session, PendingKind.ASK) == null }
        waitFor("a silent summary") { server.summary?.groupAlertBehavior == Notification.GROUP_ALERT_CHILDREN }
        server.assertShadeAsRecorded(asks.size)

        server.list(asks + done)
        assertEquals("back without sound", Notification.GROUP_ALERT_SUMMARY, waitForNotice(asks.first().session, PendingKind.ASK).notification.groupAlertBehavior)
        server.assertShadeAsRecorded(asks.size)
    }

    private companion object {
        const val ID_BURST = 100

        /** With what else is up, no more than Android 10 allows. */
        const val BURST = 18
    }
}
