package hare.android

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** What to do when the page's main frame is about to go to another address. */
sealed interface Route {
    data object Stay : Route

    /** Open [address] in the app instead. */
    data class Load(val address: String) : Route

    /** The server answered from another address than the one the app is bound to; the user has to agree first. */
    data class Moved(val origin: ServerOrigin) : Route

    /** Open it in the browser or in the app for it. */
    data object Outside : Route

    data object Refuse : Route
}

object Navigation {
    private val FEISHU = listOf("feishu.cn", "larksuite.com")

    /** @param arriving the server redirects while the app opens its page */
    fun route(bound: ServerOrigin, address: String, arriving: Boolean): Route {
        val url = address.toHttpUrlOrNull() ?: return if (opensOutside(address)) Route.Outside else Route.Refuse
        val origin = ServerOrigin.of(url)
        return when {
            arriving && origin == bound -> Route.Stay
            arriving && origin != null -> Route.Moved(origin)
            // Its sign-in keeps cookies in this web view, so it cannot run in the browser.
            isFeishu(url) -> Route.Stay
            origin != bound -> Route.Outside
            url.encodedPath == "/m" || url.encodedPath.startsWith("/m/") || url.encodedPath == "/api/feishu/callback" -> Route.Stay
            // The desktop page; Feishu's sign-in returns there when it fails, with the reason in the query.
            url.encodedPath == "/" -> Route.Load(url.newBuilder().encodedPath("/m").build().toString())
            else -> Route.Outside
        }
    }

    /** Links that may leave the app. Others (intent:, file:, content:, javascript:) could reach into this or another app. */
    fun opensOutside(address: String): Boolean = address.substringBefore(':', "").lowercase() in setOf("http", "https", "mailto", "tel")

    private fun isFeishu(url: HttpUrl) = url.isHttps && FEISHU.any { url.host == it || url.host.endsWith(".$it") }
}
