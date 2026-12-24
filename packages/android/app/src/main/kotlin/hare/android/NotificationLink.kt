package hare.android

import android.os.SystemClock
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.IOException

enum class LinkState { CONNECTING, CONNECTED, WAITING, SIGNED_OUT, RELAY_TOO_OLD }

/**
 * Keeps the notification connection of one server (docs/notifications.md, section 7) and turns its lists into
 * notifications. Runs on the main thread, one step after the other.
 * @param network another number each time the phone is on another network
 */
class NotificationLink(private val app: HareApp, private val id: String, private val timer: WakeTimer, private val network: StateFlow<Int>) {
    private val awake = StayAwake(app, "link")

    /** Connected as long as someone is signed in. Signing out or cancelling this closes the connection. */
    suspend fun run() {
        app.tickets.watch(id).map { it?.username }.distinctUntilChanged().collectLatest { user ->
            if (user == null) {
                app.notices.clear(id)
                show(LinkState.SIGNED_OUT)
            } else {
                app.notices.signedInAgain(id)
                stayConnected(user)
            }
        }
    }

    private fun show(state: LinkState) = app.links.update { it + (id to state) }

    private suspend fun stayConnected(user: String) {
        val plan = RetryPlan()
        while (true) {
            // Without a record or a ticket there is nothing to do; whoever took it away also ends this.
            val origins = app.servers.current()[id]?.notifyOrigins ?: return
            val origin = plan.choose(origins)
            val reached = network.value
            show(LinkState.CONNECTING)
            awake.hold(CONNECT_LIMIT)
            val ticket = renewedTicket(origin) ?: return
            val ending = listen(origin, ticket, user, plan, reached)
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
        } catch (noAnswer: IOException) {
            // The connection will show what is wrong, and the old ticket is still good.
        }
        return app.tickets.read(id)
    }

    /** One connection, from the first try to its end. */
    private suspend fun listen(origin: ServerOrigin, ticket: Ticket, user: String, plan: RetryPlan, reached: Int): Ending = coroutineScope {
        val events = Channel<RelayClient.StreamEvent?>(Channel.UNLIMITED)
        val socket = app.relay.openStream(origin, ticket) {
            awake.hold(HANDLE_LIMIT)
            events.trySend(it)
        }
        // A null among the events: the phone has moved to another network.
        val watch = launch {
            network.first { it != reached }
            events.trySend(null)
        }
        try {
            handle(events, user, origin, ticket, plan)
        } finally {
            watch.cancel()
            socket.cancel()
        }
    }

    private suspend fun handle(events: Channel<RelayClient.StreamEvent?>, user: String, origin: ServerOrigin, ticket: Ticket, plan: RetryPlan): Ending {
        var listsSoFar = 0
        var patience = CONNECT_LIMIT
        var renewAgainAt = SystemClock.elapsedRealtime() + RENEW_PAUSE
        while (true) {
            val received = timer.before(SystemClock.elapsedRealtime() + patience) { Received(events.receive()) } ?: return Ending.DROPPED
            when (val event = received.event) {
                null -> return Ending.NETWORK_CHANGED
                is RelayClient.StreamEvent.Closed -> return Ending.ofCloseCode(event.code)
                is RelayClient.StreamEvent.Failed -> return if (event.status == 401) askAboutTicket(origin, ticket) else Ending.DROPPED
                is RelayClient.StreamEvent.Text -> when (val message = NotifyMessage.parse(event.text)) {
                    is NotifyMessage.Snapshot -> {
                        take(message, user, sameConnection = listsSoFar > 0)
                        listsSoFar += 1
                        patience = message.heartbeatMs + HEARTBEAT_GRACE
                        plan.worked()
                        show(LinkState.CONNECTED)
                    }
                    is NotifyMessage.Test -> app.notices.showTest(message)
                    NotifyMessage.Alive -> app.alerts.read(id)?.let { app.alerts.save(id, it.copy(heardAt = System.currentTimeMillis())) }
                    null -> Unit
                }
            }
            if (SystemClock.elapsedRealtime() >= renewAgainAt) {
                renewedTicket(origin)
                renewAgainAt = SystemClock.elapsedRealtime() + RENEW_PAUSE
            }
        }
    }

    private class Received(val event: RelayClient.StreamEvent?)

    private suspend fun take(list: NotifyMessage.Snapshot, user: String, sameConnection: Boolean) {
        val now = System.currentTimeMillis()
        val server = app.servers.current()[id] ?: return
        val last = app.alerts.read(id)
        if (last != null && last.username != user) app.notices.clear(id)
        val record = last?.takeIf { it.username == user } ?: AlertRecord(user, heardAt = now)
        val viewed = app.viewing?.takeIf { it.server == id }?.session
        val outcome = record.next(list.items, now, sameConnection, viewed)
        app.notices.show(server, list.items, outcome.posts)
        app.alerts.save(id, outcome.record)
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
        const val HEARTBEAT_GRACE = 60_000L

        /** How often a long connection looks at the end of the ticket. */
        const val RENEW_PAUSE = 6 * 60 * 60_000L
    }
}
