package hare.android

import kotlinx.serialization.Serializable

/** What the page can ask of the app or tell it. One call at a time, in the order the page sent them. */
interface PageRequests {
    /** A page has loaded and listens for events from now on. Returns the sign-in to use. */
    suspend fun hello(): Ticket?
    suspend fun saveTicket(ticket: Ticket)
    suspend fun clearTicket(token: String)
    suspend fun identify(info: ServerInfo)
    fun show(appearance: Appearance)
    fun copy(text: String)
    fun paste(): String
    fun backDepth(depth: Int)
    fun visibleSession(session: SessionRef?)
    fun openServers()
}

@Serializable
data class SessionRef(val machineId: String, val sessionId: String) {
    /** How `/m?open=` names a session. */
    val key: String get() = "$machineId::$sessionId"
}

@Serializable
data class ServerInfo(val serverId: String, val username: String, val features: List<String>, val entries: List<String>)

@Serializable
data class Appearance(val theme: String, val language: String, val background: String) {
    init {
        require(theme == "light" || theme == "dark")
        require(COLOR.matches(background))
    }

    val dark: Boolean get() = theme == "dark"

    /** `#rrggbb` as an opaque color int. */
    val backgroundColor: Int get() = background.drop(1).toInt(16) or OPAQUE
}

private val COLOR = Regex("#[0-9a-fA-F]{6}")
private const val OPAQUE = 0xFF shl 24
