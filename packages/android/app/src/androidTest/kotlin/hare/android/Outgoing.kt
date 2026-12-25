package hare.android

import android.app.Instrumentation
import android.content.Intent
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/** Requests of the app to other apps (browser, photo picker, camera, scanner), caught before they start. */
class Outgoing(private val action: String, private val answer: (Intent) -> Instrumentation.ActivityResult) : Instrumentation.ActivityMonitor() {
    val intents = LinkedBlockingQueue<Intent>()

    override fun onStartActivity(intent: Intent): Instrumentation.ActivityResult? {
        if (intent.action != action) return null
        intents += intent
        return answer(intent)
    }

    fun next(): Intent = checkNotNull(intents.poll(TIMEOUT_MS, TimeUnit.MILLISECONDS)) { "nothing was opened" }

    companion object {
        fun capture(action: String, answer: (Intent) -> Instrumentation.ActivityResult, test: (Outgoing) -> Unit) {
            val outgoing = Outgoing(action, answer)
            instrumentation.addMonitor(outgoing)
            try {
                test(outgoing)
            } finally {
                instrumentation.removeMonitor(outgoing)
            }
        }
    }
}
