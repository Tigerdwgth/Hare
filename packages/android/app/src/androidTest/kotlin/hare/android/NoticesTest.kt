package hare.android

import android.app.Notification
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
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
        allowNotifications()
        forgetServers()
        app.notices.createChannels()
        app.noticeBlocked()
    }

    @After
    fun leaveNothingBehind() = forgetServers()

    /** What the connection of one server does with the relay's lists, without the connection. */
    private inner class Watched(name: String) {
        val server: Server = Server.at(checkNotNull(ServerOrigin.parse("https://$name.example.com"))).copy(streams = true, notify = true)
        private val link = NotificationLink(app, server.id, WakeTimer(app), MutableStateFlow(Reach()))
        private var listed = false

        init {
            runBlocking { app.servers.opened(server, server.current) }
        }

        fun list(items: List<PendingItem>) {
            runBlocking(Dispatchers.Main) { link.take(NotifyMessage.Snapshot(items, heartbeatMs = 240_000), "alice", sameConnection = listed) }
            listed = true
        }

        val summary: Notification? get() = notices().find { it.id == Notices.ID_SUMMARY && it.tag == server.id }?.notification

        fun assertShadeAsRecorded(posted: Int) {
            val recorded = checkNotNull(record(server)).seen.filterValues { it.posted }.keys
            assertEquals(posted, recorded.size)
            waitFor("the shade to be as recorded") { app.notices.shown(server.id) == recorded }
        }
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
        app.notices.showTest(NotifyMessage.Test("test", "test"))
        waitFor("the test notification") { notices().any { it.id == Notices.ID_TEST } }
        assertTrue(notices().size <= 25)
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
}
