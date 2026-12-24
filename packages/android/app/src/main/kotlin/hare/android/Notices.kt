package hare.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.annotation.StringRes
import androidx.core.app.NotificationCompat
import androidx.core.net.toUri

/** Everything Hare shows in the notification shade. Its texts name sessions and machines, never what is said in them. */
class Notices(private val context: Context) {
    private val manager = context.getSystemService(NotificationManager::class.java)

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

    /** Again after a change of language: the names follow it. */
    fun createChannels() = manager.createNotificationChannels(Channel.entries.map { NotificationChannel(it.id, context.getString(it.label), it.importance) })

    /**
     * Brings the shade in line with a server's list: takes away what is no longer in it and adds [posts]. Several new ones
     * make one sound together, which then comes from the summary of their group.
     */
    fun show(server: Server, items: List<PendingItem>, posts: List<AlertPost>) {
        val listed = items.associateBy { tag(server.id, it) }
        val before = shown(server.id)
        for (tag in before - listed.keys) manager.cancel(tag, ID_SESSION)
        val together = posts.count { !it.quiet } > 1
        for (post in posts) manager.notify(tag(server.id, post.item), ID_SESSION, session(server, post.item, silent = post.quiet || together))

        val now = (before intersect listed.keys) + posts.map { tag(server.id, it.item) }
        when {
            now.isEmpty() -> manager.cancel(server.id, ID_SUMMARY)
            posts.isNotEmpty() || now != before -> manager.notify(server.id, ID_SUMMARY, summary(server, listed.filterKeys { it in now }.values, silent = !together))
        }
    }

    /** Takes away all notifications about sessions of this server. */
    fun clear(server: String) {
        for (tag in shown(server)) manager.cancel(tag, ID_SESSION)
        manager.cancel(server, ID_SUMMARY)
    }

    private fun tag(server: String, item: PendingItem) = "$server ${item.key}"

    private fun shown(server: String): Set<String> =
        manager.activeNotifications.filter { it.id == ID_SESSION }.mapNotNull { it.tag }.filterTo(mutableSetOf()) { it.startsWith("$server ") }

    private fun session(server: Server, item: PendingItem, silent: Boolean): Notification = builder(Channel.of(item.kind))
        .setContentTitle(item.title)
        .setContentText(item.body)
        .setWhen(item.at)
        .setShowWhen(true)
        .setGroup(server.id)
        .setSilent(silent)
        .setAutoCancel(true)
        .setContentIntent(open(OpenLink(server.id, item.session)))
        .build()

    private fun summary(server: Server, items: Collection<PendingItem>, silent: Boolean): Notification {
        val title = context.resources.getQuantityString(R.plurals.notice_sessions, items.size, items.size)
        val lines = NotificationCompat.InboxStyle().setBigContentTitle(title).setSummaryText(server.name)
        items.forEach { lines.addLine(it.title) }
        return builder(Channel.of(items.minOf { it.kind }))
            .setContentTitle(title)
            .setContentText(items.joinToString { it.title })
            .setStyle(lines)
            .setGroup(server.id)
            .setGroupSummary(true)
            .setSilent(silent)
            .setAutoCancel(true)
            .setContentIntent(open(OpenLink(server.id, session = null)))
            .build()
    }

    /** It sounds like the most urgent kind, which is what the user wants to try. */
    fun showTest(message: NotifyMessage.Test) = manager.notify(
        ID_TEST,
        builder(Channel.PERMISSION).setContentTitle(message.title).setContentText(message.body).setAutoCancel(true).setContentIntent(openSettings()).build(),
    )

    /** The relay no longer takes the sign-in, so nothing arrives until the user signs in again. */
    fun askToSignIn(server: Server) = manager.notify(
        server.id,
        ID_SIGN_IN,
        builder(Channel.CONNECTION)
            .setContentTitle(context.getString(R.string.notice_sign_in, server.name))
            .setContentText(context.getString(R.string.notice_sign_in_hint))
            .setAutoCancel(true)
            .setContentIntent(open(OpenLink(server.id, session = null)))
            .build(),
    )

    fun signedInAgain(server: String) = manager.cancel(server, ID_SIGN_IN)

    /** The lasting notification every foreground service needs. [states] holds the names of the servers. */
    fun service(states: List<Pair<String, LinkState>>): Notification {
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

    fun showService(service: Notification) = manager.notify(ID_SERVICE, service)

    fun removeService() = manager.cancel(ID_SERVICE)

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
