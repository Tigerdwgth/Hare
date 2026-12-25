package hare.android

import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.os.SystemClock
import android.service.notification.StatusBarNotification
import android.util.LruCache
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * The notifications of this app in the notification shade. Everything goes there through [post], which keeps to the pace
 * Android allows (see [PostPace]) and makes sure that a change has arrived. For the main thread.
 */
class Shade(context: Context) {
    private data class Key(val tag: String?, val id: Int)

    private val manager = context.getSystemService(NotificationManager::class.java)
    private val awake = StayAwake(context, "shade")
    private val turn = Mutex()
    private val pace = PostPace(SystemClock.elapsedRealtime())

    /** Tells a notification from the one it replaces. */
    private var revision = System.currentTimeMillis()

    /**
     * What the app has posted and not taken away itself. From Android 16 on, posting one of these again counts as a change
     * even when the user has swiped it away. Android remembers as many.
     */
    private val known = LruCache<Key, Unit>(100)

    /** Posted in this turn and not seen in the shade yet. */
    private val awaited = mutableMapOf<Key, Notification>()

    /** The notifications of this app that are up or on their way there. */
    val active: List<StatusBarNotification> get() = manager.activeNotifications.toList()

    /** Runs [work], which may [post], when all others are done, and returns when the shade shows what it posted. */
    suspend fun inTurn(work: suspend () -> Unit) = turn.withLock { workAndConfirm(work) }

    /** The same for what is not urgent: whatever else is to be shown goes first. */
    suspend fun whenQuiet(work: suspend () -> Unit) {
        do {
            ready()
            val free = turn.withLock { (pause() == 0L).also { if (it) workAndConfirm(work) } }
        } while (!free)
    }

    /** Returns when Android takes a change. Without this [post] waits by itself. */
    suspend fun ready() {
        while (pause() > 0) sleep(pause())
    }

    /** Shows a notification or replaces the one of the same [tag] and [id]. Only [inTurn] or [whenQuiet]. */
    suspend fun post(tag: String?, id: Int, notification: Notification) {
        val key = Key(tag, id)
        if (known[key] != null || active.any { it.place == key }) ready()
        notification.extras.putLong(REVISION, ++revision)
        // What the user has blocked never turns up.
        if (letsThrough(notification)) awaited[key] = notification
        notify(key, notification)
    }

    fun cancel(tag: String?, id: Int) {
        val key = Key(tag, id)
        awaited -= key
        known.remove(key)
        manager.cancel(tag, id)
    }

    /** A notification went to the shade in another way, as that of a service does. */
    fun posted() = pace.posted(SystemClock.elapsedRealtime())

    private fun notify(key: Key, notification: Notification) {
        manager.notify(key.tag, key.id, notification)
        known.put(key, Unit)
        posted()
    }

    private suspend fun workAndConfirm(work: suspend () -> Unit) {
        // The last turn may have been cancelled.
        awaited.clear()
        work()
        confirm()
    }

    /**
     * Android itself also posts for the app, a summary for example, and phones may count in another way, so a change can get
     * lost in spite of the pace. Then the notification from before is still up, and the change is posted once more. One that
     * is not there at all was not lost: the user has swiped it away.
     */
    private suspend fun confirm() {
        val end = SystemClock.elapsedRealtime() + LATEST
        while (awaited.isNotEmpty() && SystemClock.elapsedRealtime() < end) {
            sleep(LOOK_AGAIN)
            val shown = active.associate { it.place to it.notification.extras.getLong(REVISION) }
            if (awaited.entries.removeAll { (key, notification) -> shown[key] == notification.extras.getLong(REVISION) }) posted()
        }
        if (awaited.isEmpty()) return
        val up = active.map { it.place }
        for (key in awaited.keys.filter { it in up }) {
            ready()
            // Unless it was cancelled during the wait.
            awaited[key]?.let { notify(key, it) }
        }
    }

    private fun letsThrough(notification: Notification) =
        manager.areNotificationsEnabled() && manager.getNotificationChannel(notification.channelId)?.importance != NotificationManager.IMPORTANCE_NONE

    private fun pause() = pace.pause(SystemClock.elapsedRealtime())

    /** The phone must not fall asleep meanwhile, nor before the work that follows. */
    private suspend fun sleep(milliseconds: Long) {
        awake.hold(milliseconds + WORK_LIMIT)
        delay(milliseconds)
    }

    private val StatusBarNotification.place get() = Key(tag, id)

    private companion object {
        const val REVISION = "hare.revision"
        const val LOOK_AGAIN = 100L

        /** A change that is not up by then was dropped. Any earlier it may only be late, and posting it again would sound twice. */
        const val LATEST = 3_000L
        const val WORK_LIMIT = 2_000L
    }
}
