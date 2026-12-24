package hare.android

import android.os.SystemClock
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.retryWhen
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.IOException

enum class LinkState { CONNECTING, CONNECTED, WAITING, SIGNED_OUT, RELAY_TOO_OLD }

/** The notification connection of one server. */
data class Link(
    val state: LinkState,
    /** The address it goes to while it is connected. */
    val origin: ServerOrigin? = null,
)

/** How often the phone's way to the internet has changed; see [NetworkWatch.Change]. */
data class Reach(val moves: Int = 0, val changes: Int = 0) {
    fun after(change: NetworkWatch.Change) = Reach(if (change == NetworkWatch.Change.MOVED) moves + 1 else moves, changes + 1)
}

/**
 * Keeps the notification connection of one server (docs/notifications.md, section 7) and turns its lists into
 * notifications. Runs on the main thread, one step after the other.
 */
class NotificationLink(private val app: HareApp, private val id: String, private val timer: WakeTimer, private val network: StateFlow<Reach>) {
    private val awake = StayAwake(app, "link")

    /** The network when the relay was last heard or tried. A change since then is a reason not to wait any longer. */
    private var reached = network.value

    /** Connected as long as someone is signed in. Signing out or cancelling this closes the connection. */
    suspend fun run() {
        show(LinkState.CONNECTING)
        val users = app.tickets.watch(id).map { it?.username }.retryWhen { error, attempt ->
            // The key store failed. The ticket is still there, and so is a connection that stands.
            if (error is IOException) timer.sleepUntil(SystemClock.elapsedRealtime() + (READ_AGAIN shl attempt.toInt().coerceAtMost(READ_AGAIN_STEPS)))
            error is IOException
        }
        users.distinctUntilChanged().collectLatest { user ->
            if (user == null) {
                app.notices.clear(id)
                show(LinkState.SIGNED_OUT)
            } else {
                app.notices.signedInAgain(id)
                stayConnected(user)
            }
        }
    }

    private fun show(state: LinkState, origin: ServerOrigin? = null) = app.links.update { it + (id to Link(state, origin)) }

    private suspend fun stayConnected(user: String) {
        val plan = RetryPlan()
        while (true) {
            // Without a record or a ticket there is nothing to do; whoever took it away also ends this.
            val origins = app.servers.current()[id]?.notifyOrigins ?: return
            val origin = plan.choose(origins)
            reached = network.value
            show(LinkState.CONNECTING)
            awake.hold(CONNECT_LIMIT)
            val ending = try {
                val ticket = renewedTicket(origin) ?: return
                listen(origin, ticket, user, plan)
            } catch (noTicketNow: IOException) {
                // The key store failed.
                Ending.DROPPED
            }
            show(if (ending == Ending.RELAY_TOO_OLD) LinkState.RELAY_TOO_OLD else LinkState.WAITING)
            val until = SystemClock.elapsedRealtime() + plan.pauseAfter(ending, origins.size).inWholeMilliseconds
            val changed = timer.before(until) { if (ending.networkHelps) network.first { it != reached } else awaitCancellation() }
            if (changed != null) plan.pauseAfter(Ending.NETWORK_CHANGED, origins.size)
        }
    }

    /** The stored ticket, exchanged for a new one first when its end comes near. */
    private suspend fun renewedTicket(origin: ServerOrigin): Ticket? {
        val ticket = app.tickets.read(id)
        if (ticket == null || !TicketLife.needsRenewal(ticket.token, System.currentTimeMillis())) return ticket
        try {
            app.relay.renewTicket(origin, ticket)?.let { app.tickets.renew(id, ticket.token, it) }
        } catch (notRenewed: IOException) {
            // No answer, or the new one could not be stored. The old ticket is still good.
        }
        return app.tickets.read(id)
    }

    /** One connection, from the first try to its end. */
    private suspend fun listen(origin: ServerOrigin, ticket: Ticket, user: String, plan: RetryPlan): Ending = coroutineScope {
        val events = Channel<News>(Channel.UNLIMITED)
        val socket = app.relay.openStream(origin, ticket) {
            awake.hold(HANDLE_LIMIT)
            events.trySend(News.FromRelay(it))
        }
        val moves = reached.moves
        val watches = launch {
            launch {
                network.first { it.moves != moves }
                events.trySend(News.Moved)
            }
            launch { app.blocked.drop(1).collect { events.trySend(News.ShowAgain) } }
            launch { app.servers.book.map { it.room }.distinctUntilChanged().drop(1).collect { events.trySend(News.ShowAgain) } }
            // Swiping a group away reports every notification of it, and nothing may take their place in between.
            launch {
                app.alerts.touches.filter { it == id }.collectLatest {
                    delay(SETTLE)
                    events.trySend(News.ShowAgain)
                }
            }
        }
        try {
            handle(events, user, origin, ticket, plan)
        } finally {
            watches.cancel()
            socket.cancel()
        }
    }

    private sealed interface News {
        class FromRelay(val event: RelayClient.StreamEvent) : News

        /** The phone is on another network. */
        data object Moved : News

        /**
         * Other items of the same list may be shown now: the user changed which notifications the phone lets through, dealt
         * with one, or has notifications from more or fewer servers.
         */
        data object ShowAgain : News
    }

    private suspend fun handle(events: Channel<News>, user: String, origin: ServerOrigin, ticket: Ticket, plan: RetryPlan): Ending {
        var list: NotifyMessage.Snapshot? = null
        var patience = CONNECT_LIMIT
        var renewAgainAt = SystemClock.elapsedRealtime() + RENEW_PAUSE
        while (true) {
            val news = timer.before(SystemClock.elapsedRealtime() + patience) { events.receive() } ?: return Ending.DROPPED
            val event = when (news) {
                is News.FromRelay -> news.event
                News.Moved -> return Ending.NETWORK_CHANGED
                News.ShowAgain -> {
                    list?.let { take(it, user, sameConnection = true) }
                    continue
                }
            }
            when (event) {
                is RelayClient.StreamEvent.Closed -> return Ending.ofCloseCode(event.code)
                is RelayClient.StreamEvent.Failed -> return if (event.status == 401) askAboutTicket(origin, ticket) else Ending.DROPPED
                is RelayClient.StreamEvent.Text -> {
                    reached = network.value
                    // Android does not tell about every way to allow notifications.
                    app.noticeBlocked()
                    when (val message = NotifyMessage.parse(event.text)) {
                        is NotifyMessage.Snapshot -> {
                            take(message, user, sameConnection = list != null)
                            list = message
                            patience = message.heartbeatMs + HEARTBEAT_GRACE
                            plan.worked()
                            show(LinkState.CONNECTED, origin)
                        }
                        is NotifyMessage.Test -> app.notices.showTest(message)
                        NotifyMessage.Alive -> app.alerts.heard(id, System.currentTimeMillis())
                        null -> Unit
                    }
                }
            }
            if (SystemClock.elapsedRealtime() >= renewAgainAt) {
                renewedTicket(origin)
                renewAgainAt = SystemClock.elapsedRealtime() + RENEW_PAUSE
            }
        }
    }

    private val ServerBook.room: Int get() = noticeRoom(servers.count { it.watched })

    /** Remembers the relay's list and brings the shade in line with it. The servers do so in turn, no faster than Android goes along. */
    suspend fun take(list: NotifyMessage.Snapshot, user: String, sameConnection: Boolean) = app.notices.turn.withLock {
        val pause = (PAUSE_EACH * compare(list, user, sameConnection)).coerceAtMost(LONGEST_PAUSE)
        awake.hold(pause + HANDLE_LIMIT)
        delay(pause)
    }

    /** Returns how many notifications are new or changed. */
    private suspend fun compare(list: NotifyMessage.Snapshot, user: String, sameConnection: Boolean): Int {
        val now = System.currentTimeMillis()
        val book = app.servers.current()
        val server = book[id] ?: return 0
        app.alerts.read(id)?.let { if (it.username != user) app.notices.clear(id) }
        val viewed = app.viewing?.takeIf { it.server == id }?.session
        // Since the last connection the system may have taken notifications away, which it does not tell the app. Not asked
        // more often: the system lists a new notification only a moment after it was posted.
        val shown = if (sameConnection) null else app.notices.shown(id)
        val blocked = app.blocked.value
        lateinit var outcome: AlertRecord.Outcome
        // Written down before it is shown: when the app ends in between, what is missing in the shade comes back without sound.
        app.alerts.update(id) { last ->
            val record = last?.takeIf { it.username == user } ?: AlertRecord(user, heardAt = now)
            (shown?.let(record::withShade) ?: record).next(list.items, now, sameConnection, viewed, book.room, blocked).also { outcome = it }.record
        }
        return app.notices.show(server, list.items, outcome)
    }

    /** Relays from before this connection answer 401 too, so only the relay's word on the ticket itself counts. */
    private suspend fun askAboutTicket(origin: ServerOrigin, ticket: Ticket): Ending {
        val status = try {
            app.relay.checkTicket(origin, ticket)
        } catch (noAnswer: IOException) {
            return Ending.DROPPED
        }
        return when (status) {
            200 -> Ending.RELAY_TOO_OLD
            401 -> {
                // Deleting the ticket ends this coroutine (see run), but the user must still be told.
                withContext(NonCancellable) {
                    val server = app.servers.current()[id]
                    if (app.tickets.reject(id, ticket.token) && server != null) app.notices.askToSignIn(server)
                }
                Ending.TICKET_ENDED
            }
            else -> Ending.DROPPED
        }
    }

    private companion object {
        /** From the first try to the first list, in milliseconds. */
        const val CONNECT_LIMIT = 30_000L
        const val HANDLE_LIMIT = 2_000L

        /**
         * After each notification, in milliseconds. From an app with more than five in a second Android drops the changes of
         * those it shows, a summary that is to sound for example. It also takes them away a moment later than it is told.
         */
        const val PAUSE_EACH = 250L

        /** Enough after any number of them, and shorter than [HANDLE_LIMIT]: the phone must not fall asleep meanwhile. */
        const val LONGEST_PAUSE = 1_500L

        /** After the user dealt with a notification, in milliseconds. */
        const val SETTLE = 500L
        const val HEARTBEAT_GRACE = 60_000L

        /** The first pause before the stored ticket is read again, in milliseconds. It doubles this many times. */
        const val READ_AGAIN = 5_000L
        const val READ_AGAIN_STEPS = 5

        /** How often a long connection looks at the end of the ticket. */
        const val RENEW_PAUSE = 6 * 60 * 60_000L
    }
}
