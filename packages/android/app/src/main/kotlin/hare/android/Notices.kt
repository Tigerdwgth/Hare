package hare.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import androidx.annotation.StringRes
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.net.toUri

/** Everything Hare shows in the notification shade. Its texts name sessions and machines, never what is said in them. */
class Notices(private val context: Context) {
    private val manager = context.getSystemService(NotificationManager::class.java)

    private val shade = Shade(context)

    enum class Channel(val id: String, @param:StringRes val label: Int, val importance: Int) {
        PERMISSION("permission", R.string.channel_permission, NotificationManager.IMPORTANCE_HIGH),
        ASK("ask", R.string.channel_ask, NotificationManager.IMPORTANCE_HIGH),
        DONE("done", R.string.channel_done, NotificationManager.IMPORTANCE_DEFAULT),
        CONNECTION("connection", R.string.channel_connection, NotificationManager.IMPORTANCE_LOW);

        companion object {
            fun of(kind: PendingKind) = when (kind) {
                PendingKind.PERMISSION -> PERMISSION
                PendingKind.ASK -> ASK
                PendingKind.DONE -> DONE
            }
        }
    }

    /** Again after a change of language: the names in the system's settings follow it. */
    fun createChannels() = manager.createNotificationChannels(Channel.entries.map { NotificationChannel(it.id, context.getString(it.label), it.importance) })

    /** The user's settings for a kind; null before the service has run for the first time. */
    private fun settings(kind: PendingKind): NotificationChannel? = manager.getNotificationChannel(Channel.of(kind).id)

    /** The kinds the user does not let through. Android drops their notifications and does not say so. */
    fun blocked(): Set<PendingKind> {
        if (!manager.areNotificationsEnabled()) return PendingKind.entries.toSet()
        return PendingKind.entries.filterTo(mutableSetOf()) { settings(it)?.importance == NotificationManager.IMPORTANCE_NONE }
    }

    private fun audible(kind: PendingKind) =
        settings(kind)?.let { it.importance >= NotificationManager.IMPORTANCE_DEFAULT && (it.sound != null || it.shouldVibrate()) } == true

    /** Runs [work], which may [show] something, when no other server is at it; returns when the shade is as it should be. */
    suspend fun inTurn(work: suspend () -> Unit) = shade.inTurn(work)

    /** Returns when [show] can change notifications without losing time. */
    suspend fun ready() = shade.ready()

    /**
     * Brings the shade in line with a server's list and what [outcome] says about it. Several new items make one sound
     * together, which then comes from the summary of their group. Only [inTurn].
     */
    suspend fun show(server: Server, items: List<PendingItem>, outcome: AlertRecord.Outcome) {
        val listed = items.associateBy { it.key }.filterKeys { outcome.record.seen[it]?.shown == true }
        val before = shown(server.id)
        for (key in before.filter { outcome.record.seen[it]?.posted != true }) shade.cancel(tag(server.id, key), ID_SESSION)
        if (listed.isEmpty()) shade.cancel(server.id, ID_SUMMARY)
        if (!outcome.shows) return

        val sound = Sound.of(outcome.posts, ::audible)
        val together = sound?.takeIf { it.alone == null }
        // Every change of a notification that is up has to wait for the one before, new ones do not. So the one that sounds
        // comes first if it is a change, and otherwise the summary, which mostly is one.
        val (first, others) = outcome.posts.filter { it.own }.partition { it.item == sound?.alone && it.item.key in before }
        for ((item) in first) shade.post(tag(server.id, item.key), ID_SESSION, session(server, item, silent = false))
        shade.post(server.id, ID_SUMMARY, summary(server, listed.values, together?.kind ?: listed.values.minOf { it.kind }, silent = together == null))
        for ((item) in others) shade.post(tag(server.id, item.key), ID_SESSION, session(server, item, silent = item != sound?.alone))
    }

    /** Takes away all notifications about sessions of this server. */
    fun clear(server: String) {
        for (key in shown(server)) shade.cancel(tag(server, key), ID_SESSION)
        shade.cancel(server, ID_SUMMARY)
    }

    private fun tag(server: String, key: String) = "$server $key"

    /** The keys of the items of this server that are in the shade. */
    fun shown(server: String): Set<String> =
        shade.active.filter { it.id == ID_SESSION && it.tag.orEmpty().startsWith("$server ") }.mapTo(mutableSetOf()) { it.tag.removePrefix("$server ") }

    private fun session(server: Server, item: PendingItem, silent: Boolean): Notification = builder(Channel.of(item.kind))
        .setContentTitle(item.title)
        .setContentText(item.body)
        .setWhen(item.at)
        .setShowWhen(true)
        .setGroup(server.id)
        .setSilent(silent)
        .setAutoCancel(true)
        .setContentIntent(open(OpenLink(server.id, item.session)))
        .setDeleteIntent(DismissReceiver.intent(context, server.id, item.key))
        .build()

    /** @param kind whose settings decide how it sounds */
    private fun summary(server: Server, items: Collection<PendingItem>, kind: PendingKind, silent: Boolean): Notification {
        val title = context.resources.getQuantityString(R.plurals.notice_sessions, items.size, items.size)
        val lines = NotificationCompat.InboxStyle().setBigContentTitle(title).setSummaryText(server.name)
        // Android shows no more lines than that, and a relay may list thousands of items.
        val first = items.sortedWith(MOST_URGENT_FIRST).take(LINES)
        first.forEach { lines.addLine(it.title) }
        return builder(Channel.of(kind))
            .setContentTitle(title)
            .setContentText(first.joinToString { it.title })
            .setStyle(lines)
            .setGroup(server.id)
            .setGroupSummary(true)
            .setSilent(silent)
            .setAutoCancel(true)
            .setContentIntent(open(OpenLink(server.id, session = null)))
            .setDeleteIntent(DismissReceiver.intent(context, server.id, key = null))
            .build()
    }

    /** It sounds like the most urgent kind, which is what the user wants to try. */
    suspend fun showTest(message: NotifyMessage.Test) = shade.inTurn {
        shade.post(
            null,
            ID_TEST,
            builder(Channel.PERMISSION).setContentTitle(message.title).setContentText(message.body).setAutoCancel(true).setContentIntent(openSettings()).build(),
        )
    }

    /** The relay no longer takes the sign-in, so nothing arrives until the user signs in again. */
    suspend fun askToSignIn(server: Server) = shade.inTurn {
        shade.post(
            server.id,
            ID_SIGN_IN,
            builder(Channel.CONNECTION)
                .setContentTitle(context.getString(R.string.notice_sign_in, server.name))
                .setContentText(context.getString(R.string.notice_sign_in_hint))
                .setAutoCancel(true)
                .setContentIntent(open(OpenLink(server.id, session = null)))
                .build(),
        )
    }

    fun signedInAgain(server: String) = shade.cancel(server, ID_SIGN_IN)

    /** The lasting notification every foreground service needs. [states] holds the names of the servers. */
    private fun service(states: List<Pair<String, LinkState>>): Notification {
        val lines = states.map { (name, state) -> context.getString(R.string.link_line, name, context.getString(state.label)) }
        return builder(Channel.CONNECTION)
            .setContentTitle(context.getString(R.string.notice_service))
            .setContentText(lines.joinToString())
            .setStyle(NotificationCompat.BigTextStyle().bigText(lines.joinToString("\n")))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setContentIntent(openSettings())
            .build()
    }

    /** At once: Android does not wait for it. */
    fun startForeground(service: Service, states: List<Pair<String, LinkState>>) {
        ServiceCompat.startForeground(service, ID_SERVICE, service(states), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        shade.posted()
    }

    suspend fun showService(states: List<Pair<String, LinkState>>) = shade.whenQuiet { shade.post(null, ID_SERVICE, service(states)) }

    fun removeService() = shade.cancel(null, ID_SERVICE)

    private fun builder(channel: Channel) = NotificationCompat.Builder(context, channel.id)
        .setSmallIcon(R.drawable.ic_notification)
        .setColor(context.getColor(R.color.brand))

    /** The address tells two of these apart: Android ignores other differences. */
    private fun open(link: OpenLink) = activity(Intent(Intent.ACTION_VIEW, link.address.toUri(), context, MainActivity::class.java))

    private fun openSettings() = activity(Intent(MainActivity.ACTION_NOTIFICATIONS, null, context, MainActivity::class.java))

    private fun activity(intent: Intent) =
        PendingIntent.getActivity(context, 0, intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

    companion object {
        const val ID_SERVICE = 1
        const val ID_SESSION = 2
        const val ID_SUMMARY = 3
        const val ID_SIGN_IN = 4
        const val ID_TEST = 5
        private const val LINES = 6
    }
}

@get:StringRes
val LinkState.label: Int
    get() = when (this) {
        LinkState.CONNECTING -> R.string.link_connecting
        LinkState.CONNECTED -> R.string.link_connected
        LinkState.WAITING -> R.string.link_waiting
        LinkState.SIGNED_OUT -> R.string.link_signed_out
        LinkState.RELAY_TOO_OLD -> R.string.link_too_old
    }
