package hare.android

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.PowerManager
import android.os.SystemClock
import androidx.core.content.ContextCompat
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Waits that end even while the phone sleeps: a coroutine's own delay stands still then, so an alarm backs it up. All waits
 * share one alarm. For the main thread only; times are [SystemClock.elapsedRealtime].
 */
class WakeTimer(private val context: Context) {
    private val alarms = context.getSystemService(AlarmManager::class.java)
    private val awake = StayAwake(context, "timer")
    private val waits = mutableListOf<Long>()
    private val rang = MutableSharedFlow<Unit>(extraBufferCapacity = 1)

    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            // The alarm keeps the phone awake only until this returns, and the waiting coroutine runs after that.
            awake.hold(HANDOVER_MS)
            rang.tryEmit(Unit)
        }
    }
    private val alarm = PendingIntent.getBroadcast(context, 0, Intent(ACTION).setPackage(context.packageName), PendingIntent.FLAG_IMMUTABLE)

    fun start() {
        ContextCompat.registerReceiver(context, receiver, IntentFilter(ACTION), ContextCompat.RECEIVER_NOT_EXPORTED)
    }

    fun stop() {
        context.unregisterReceiver(receiver)
        alarms.cancel(alarm)
    }

    suspend fun sleepUntil(time: Long) {
        waits += time
        alarms.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, waits.min(), alarm)
        try {
            while (true) {
                val left = time - SystemClock.elapsedRealtime()
                if (left <= 0) return
                withTimeoutOrNull(left) { rang.first() }
                // An alarm that rang for another wait is gone, and this one still needs it.
                if (SystemClock.elapsedRealtime() < time) alarms.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, waits.min(), alarm)
            }
        } finally {
            waits -= time
        }
    }

    /** What [work] returns, or null when it is not done by [time]. */
    suspend fun <T : Any> before(time: Long, work: suspend () -> T): T? = coroutineScope {
        val result = async { work() }
        val end = launch { sleepUntil(time) }
        select<T?> {
            result.onAwait { it }
            end.onJoin { null }
        }.also { coroutineContext.cancelChildren() }
    }

    private companion object {
        const val ACTION = "hare.android.WAKE"
        const val HANDOVER_MS = 5_000L
    }
}

/** Keeps the processor running for a moment. Without it the phone may fall asleep in the middle of a reconnect or a message. */
class StayAwake(context: Context, name: String) {
    private val lock = context.getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "hare:$name").apply { setReferenceCounted(false) }

    fun hold(milliseconds: Long) = lock.acquire(milliseconds)

    fun release() = lock.release()
}
