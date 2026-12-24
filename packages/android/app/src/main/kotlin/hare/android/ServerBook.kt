package hare.android

import kotlinx.serialization.Serializable
import java.util.UUID

/** One server the user added. Its ticket is kept elsewhere ([TicketVault]), under [id]. */
@Serializable
data class Server(
    val id: String,
    /** The name the user gave it. */
    val label: String? = null,
    /** From the relay: the same for every entry of one cluster. A number to tell servers apart, not a proof of who they are. */
    val serverId: String? = null,
    val username: String? = null,
    /** Addresses the user typed or agreed to. */
    val origins: List<ServerOrigin>,
    /** The one used last. */
    val current: ServerOrigin,
    /** Addresses the relay says it has. Using one takes a tap of the user. */
    val entries: List<ServerOrigin> = emptyList(),
    /** The relay has the connection that notifications come on. Known since someone signed in on its page. */
    val streams: Boolean = false,
    /** The user turned notifications on. */
    val notify: Boolean = false,
    /** Records that say they are this server too, but the user said no. */
    val apartFrom: Set<String> = emptySet(),
) {
    val name: String get() = label ?: current.name

    /** The notification service keeps a connection to it. */
    val watched: Boolean get() = streams && notify

    /** Where that connection may go: only addresses the user agreed to, and never from https to http. */
    val notifyOrigins: List<ServerOrigin> get() = (listOf(current) + origins).distinct().filter { it.secure || !current.secure }

    /** The addresses to offer when [origin] does not answer. */
    fun othersThan(origin: ServerOrigin): List<ServerOrigin> = (origins + entries).distinct() - origin

    companion object {
        fun at(origin: ServerOrigin) = Server(id = UUID.randomUUID().toString(), origins = listOf(origin), current = origin)
    }
}

/** All servers of this phone and the one to open when the app starts. */
@Serializable
data class ServerBook(val servers: List<Server> = emptyList(), val last: String? = null) {
    val lastServer: Server? get() = get(last)

    operator fun get(id: String?): Server? = servers.find { it.id == id }

    fun at(origin: ServerOrigin): Server? = servers.find { origin in it.origins }

    /** The server a link names. Two accounts on one relay share its serverId; the one used last is meant then. */
    fun named(link: OpenLink): Server? = get(link.server) ?: servers.filter { it.serverId == link.server }.let { same -> same.find { it.id == last } ?: same.firstOrNull() }

    /** [server] answered at [origin]: it is saved, and the app starts with it from now on. */
    fun opened(server: Server, origin: ServerOrigin): ServerBook {
        val saved = get(server.id) ?: server
        val updated = saved.copy(origins = (saved.origins + origin).distinct(), current = origin)
        return ServerBook(if (saved in servers) servers.map { if (it.id == server.id) updated else it } else servers + updated, last = server.id)
    }

    private fun changed(id: String, change: (Server) -> Server) = copy(servers = servers.map { if (it.id == id) change(it) else it })

    /** The page of this record said who its server is. That is only its word, so it changes no other record. */
    fun identified(id: String, info: ServerInfo): ServerBook = changed(id) {
        it.copy(
            serverId = info.serverId,
            username = info.username,
            entries = info.entries.mapNotNull(ServerOrigin::parse).distinct().take(MAX_ENTRIES),
            streams = NOTIFY_STREAM in info.features,
        )
    }

    /** Another record with the same server and user: the same server at another address, or one that only claims to be it. */
    fun twinOf(id: String): Server? {
        val one = get(id)?.takeIf { it.serverId != null } ?: return null
        return servers.find { it.id != id && it.serverId == one.serverId && it.username == one.username && it.id !in one.apartFrom && id !in it.apartFrom }
    }

    fun keptApart(id: String, other: String): ServerBook = changed(id) { it.copy(apartFrom = it.apartFrom + other) }

    /**
     * The user said that both records are one server: from now on one sign-in goes to the addresses of both. [id] stays, the
     * record of the open page, because the page and its ticket belong to it.
     */
    fun joined(id: String, other: String): ServerBook {
        val open = get(id) ?: return this
        val absorbed = get(other) ?: return this
        val both = open.copy(
            label = open.label ?: absorbed.label,
            origins = (open.origins + absorbed.origins).distinct(),
            notify = open.notify || absorbed.notify,
            apartFrom = open.apartFrom + absorbed.apartFrom,
        )
        // It takes the place of the first of the two.
        return copy(servers = servers.map { if (it == open || it == absorbed) both else it }.distinct(), last = if (last == other) id else last)
    }

    fun renamed(id: String, label: String): ServerBook = changed(id) { it.copy(label = label.trim().ifEmpty { null }) }

    fun notifying(id: String, on: Boolean): ServerBook = changed(id) { it.copy(notify = on) }

    fun without(id: String): ServerBook = ServerBook(servers.filter { it.id != id }, last.takeIf { it != id })
}

private const val MAX_ENTRIES = 20

/** What a relay with the notification connection lists among its features. */
const val NOTIFY_STREAM = "notify-stream/1"
