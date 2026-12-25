package hare.android

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.res.Configuration
import android.net.Uri
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleService
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** Holds one notification connection per server that has notifications on. It runs only while there is such a server. */
class NotificationService : LifecycleService() {
    private val app get() = application as HareApp
    private val network = MutableStateFlow(Reach())
    private val timer by lazy { WakeTimer(this) }
    private val watch by lazy { NetworkWatch(this) { change -> network.update { it.after(change) } } }
    private val blockedOrAllowed = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) = app.noticeBlocked()
    }
    private val jobs = mutableMapOf<String, Job>()

    /** The phone's languages, or those the user picked for this app. */
    private val languages by lazy { MutableStateFlow(resources.configuration.locales) }

    /** The names of the servers and how their connections are. */
    private var states = emptyList<Pair<String, LinkState>>()

    override fun onCreate() {
        super.onCreate()
        app.notices.createChannels()
        app.noticeBlocked()
        // Android allows only a few seconds until this call, so it comes before anything is read.
        goForeground()
        timer.start()
        watch.start()
        val settings = IntentFilter(NotificationManager.ACTION_APP_BLOCK_STATE_CHANGED).apply { addAction(NotificationManager.ACTION_NOTIFICATION_CHANNEL_BLOCK_STATE_CHANGED) }
        ContextCompat.registerReceiver(this, blockedOrAllowed, settings, ContextCompat.RECEIVER_NOT_EXPORTED)
        lifecycleScope.launch {
            app.servers.book.map { book -> book.servers.filter { it.watched }.mapTo(mutableSetOf()) { it.id } }.distinctUntilChanged().collect(::follow)
        }
        lifecycleScope.launch {
            combine(app.servers.book, app.links, languages) { book, links, language ->
                language to book.servers.mapNotNull { server -> links[server.id]?.let { server.name to it.state } }
            }.distinctUntilChanged().collectLatest { (_, now) ->
                states = now
                app.notices.showService(now)
            }
        }
    }

    /** Android starts it again without an intent when it had to end the process. */
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        super.onStartCommand(intent, flags, startId)
        goForeground()
        return START_STICKY
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        app.notices.createChannels()
        languages.value = newConfig.locales
    }

    override fun onDestroy() {
        super.onDestroy()
        unregisterReceiver(blockedOrAllowed)
        timer.stop()
        watch.stop()
        app.links.value = emptyMap()
        // A last change of state may have put it back after stopForeground took it away.
        app.notices.removeService()
    }

    private fun goForeground() = app.notices.startForeground(this, states)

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
                if (app.servers.current().servers.any { it.watched }) NotificationService.start(app)
            } finally {
                pending.finish()
            }
        }
    }
}

/** Android tells it that the user swiped a notification away, or the summary with all of them. */
class DismissReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val about = checkNotNull(intent.data).schemeSpecificPart.split(' ', limit = 2)
        val app = context.applicationContext as HareApp
        val pending = goAsync()
        app.scope.launch {
            app.alerts.touched(about.first()) { record -> about.getOrNull(1)?.let(record::dismissed) ?: record.opened(null) }
            pending.finish()
        }
    }

    companion object {
        /**
         * What it is about is in the address, because Android tells two of these apart by that.
         * In the foreground queue: the other one can be behind by half a minute, after a restart of the phone for example.
         * @param key null for the summary
         */
        fun intent(context: Context, server: String, key: String?): PendingIntent = PendingIntent.getBroadcast(
            context, 0,
            Intent(context, DismissReceiver::class.java).setData(Uri.fromParts("hare", listOfNotNull(server, key).joinToString(" "), null)).addFlags(Intent.FLAG_RECEIVER_FOREGROUND),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }
}
