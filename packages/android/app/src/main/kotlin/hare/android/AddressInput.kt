package hare.android

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** What people type, scan or tap to add a server. */
object AddressInput {
    /** The addresses to try, in this order; empty when [text] is not an address. Without a scheme: https, then http. */
    fun candidates(text: String): List<ServerOrigin> {
        val address = text.trim()
        if ("://" in address) return listOfNotNull(ServerOrigin.parse(address))
        return listOfNotNull(ServerOrigin.parse("https://$address"), ServerOrigin.parse("http://$address"))
    }

    /** What to fill in for a scanned code: the address of a server's page, or a `hare://add` link. Null for any other code. */
    fun fromCode(text: String): String? = if (text.startsWith("hare:")) fromLink(text) else ServerOrigin.parse(text)?.text

    /** What to fill in for `hare://add?url=…`. The whole host is shown, without the path that could hide it. */
    fun fromLink(link: String): String? {
        if (!link.startsWith("hare://")) return null
        val url = ("https" + link.removePrefix("hare")).toHttpUrlOrNull() ?: return null
        val address = url.queryParameter("url")
        if (url.host != "add" || address == null || candidates(address).isEmpty()) return null
        return ServerOrigin.parse(address)?.text ?: address.trim()
    }
}
