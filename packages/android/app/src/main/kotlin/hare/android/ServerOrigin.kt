package hare.android

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** The scheme, host and port of a relay: what the user connects to and what the page bridge is bound to. */
@ConsistentCopyVisibility
data class ServerOrigin private constructor(private val root: HttpUrl) {
    /** `scheme://host`, with the port when it is not the default one. */
    val text: String = root.toString().removeSuffix("/")

    /** The phone page of this relay. */
    val page: String = "$text/m"

    companion object {
        /** Reads an address the user typed. A path is dropped, because people paste the address of an open page. */
        fun parse(address: String): ServerOrigin? {
            val url = address.trim().toHttpUrlOrNull() ?: return null
            if (url.username.isNotEmpty() || url.password.isNotEmpty()) return null
            return ServerOrigin(HttpUrl.Builder().scheme(url.scheme).host(url.host).port(url.port).build())
        }
    }
}
