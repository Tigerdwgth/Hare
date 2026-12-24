package hare.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleService
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** Holds one notification connection per server that has notifications on. It runs only while there is such a server. */
class NotificationService : LifecycleService() {
    private val app get() = application as HareApp
    private val network = MutableStateFlow(0)
    private val timer by lazy { WakeTimer(this) }
    private val watch by lazy { NetworkWatch(this) { network.update { it + 1 } } }
    private val jobs = mutableMapOf<String, Job>()

    /** The names of the servers and how their connections are. */
    private var states = emptyList<Pair<String, LinkState>>()

    override fun onCreate() {
        super.onCreate()
        app.notices.createChannels()
        // Android allows only a few seconds until this call, so it comes before anything is read.
        goForeground()
        timer.start()
        watch.start()
        lifecycleScope.launch {
            app.servers.book.map { book -> book.servers.filter { it.watched }.mapTo(mutableSetOf()) { it.id } }.distinctUntilChanged().collect(::follow)
        }
        lifecycleScope.launch {
            combine(app.servers.book, app.links) { book, links -> book.servers.mapNotNull { server -> links[server.id]?.let { server.name to it } } }
                .distinctUntilChanged().collect {
                    states = it
                    app.notices.showService(app.notices.service(it))
                }
        }
    }

    /** Android starts it again without an intent when it had to end the process. */
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        super.onStartCommand(intent, flags, startId)
        goForeground()
        return START_STICKY
    }

    override fun onDestroy() {
        super.onDestroy()
        timer.stop()
        watch.stop()
        app.links.value = emptyMap()
        // A last change of state may have put it back after stopForeground took it away.
        app.notices.removeService()
    }

    private fun goForeground() =
        ServiceCompat.startForeground(this, Notices.ID_SERVICE, app.notices.service(states), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)

    private suspend fun follow(wanted: Set<String>) {
        for (id in jobs.keys - wanted) {
            // Turned off, removed or merged into another record: nothing of it stays.
            jobs.remove(id)?.cancelAndJoin()
            app.links.update { it - id }
            app.notices.clear(id)
            app.notices.signedInAgain(id)
        }
        app.alerts.keepOnly(wanted)
        if (wanted.isEmpty()) {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
            stopSelf()
        }
        for (id in wanted - jobs.keys) jobs[id] = lifecycleScope.launch { NotificationLink(app, id, timer, network).run() }
    }

    companion object {
        /** Only while the app is on screen or Android has just restarted the phone or the app: otherwise it is not allowed. */
        fun start(context: Context) = ContextCompat.startForegroundService(context, Intent(context, NotificationService::class.java))
    }
}

/** Brings the notifications back after the phone was restarted or the app updated. */
class RestartReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED && intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        val app = context.applicationContext as HareApp
        val pending = goAsync()
        app.scope.launch {
            try {
                if (app.servers.current().servers.any { it.watched }) {
                    app.alerts.shadeWasEmptied()
                    NotificationService.start(app)
                }
            } finally {
                pending.finish()
            }
        }
    }
}
