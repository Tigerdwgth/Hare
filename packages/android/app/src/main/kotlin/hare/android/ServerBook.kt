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

    /**
     * The relay said who it is. Other records of the same server and user are the same server at another address, so they
     * become one. The record of the open page stays: the page and its ticket belong to it.
     */
    fun identified(id: String, info: ServerInfo): ServerBook {
        val open = get(id) ?: return this
        val (same, others) = servers.partition { it.id == id || (it.serverId == info.serverId && it.username == info.username) }
        val merged = open.copy(
            label = open.label ?: same.firstNotNullOfOrNull { it.label },
            serverId = info.serverId,
            username = info.username,
            origins = (open.origins + same.flatMap { it.origins }).distinct(),
            entries = info.entries.mapNotNull(ServerOrigin::parse).distinct().take(MAX_ENTRIES),
            streams = NOTIFY_STREAM in info.features,
            notify = same.any { it.notify },
        )
        // It takes the place of the first of them, and nothing before that one goes away.
        return copy(servers = others.toMutableList().apply { add(servers.indexOf(same.first()), merged) })
    }

    fun renamed(id: String, label: String): ServerBook =
        copy(servers = servers.map { if (it.id == id) it.copy(label = label.trim().ifEmpty { null }) else it })

    fun notifying(id: String, on: Boolean): ServerBook = copy(servers = servers.map { if (it.id == id) it.copy(notify = on) else it })

    fun without(id: String): ServerBook = ServerBook(servers.filter { it.id != id }, last.takeIf { it != id })
}

private const val MAX_ENTRIES = 20

/** What a relay with the notification connection lists among its features. */
const val NOTIFY_STREAM = "notify-stream/1"
