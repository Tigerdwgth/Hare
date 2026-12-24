package hare.android

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/**
 * `hare://open?server=…&open=<machine>::<session>`. Notifications use it, and any app or web page can send one, so it only
 * names what is already there: a server of this phone, and a session that its page then looks for.
 */
data class OpenLink(
    /** A record of this phone or the relay's own id. */
    val server: String,
    val session: SessionRef?,
) {
    val address: String
        get() {
            val url = HttpUrl.Builder().scheme("https").host(HOST).addQueryParameter("server", server)
            session?.let { url.addQueryParameter("open", it.key) }
            return SCHEME + url.build().toString().removePrefix("https")
        }

    companion object {
        private const val SCHEME = "hare"
        private const val HOST = "open"

        /** Null for any other link. */
        fun parse(link: String): OpenLink? {
            if (!link.startsWith("$SCHEME://")) return null
            val url = ("https" + link.removePrefix(SCHEME)).toHttpUrlOrNull()?.takeIf { it.host == HOST } ?: return null
            val server = url.queryParameter("server") ?: return null
            return OpenLink(server, url.queryParameter("open")?.let(SessionRef::parse))
        }
    }
}
