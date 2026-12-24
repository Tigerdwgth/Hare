package hare.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NavigationTest {
    private val bound = checkNotNull(ServerOrigin.parse("http://100.64.0.10:3000"))

    private fun route(address: String, arriving: Boolean = false) = Navigation.route(bound, address, arriving)

    private fun assertAll(route: Route, vararg addresses: String) = addresses.forEach { assertEquals(it, route, route(it)) }

    @Test
    fun thePhonePageAndFeishusSignInStay() = assertAll(
        Route.Stay,
        "http://100.64.0.10:3000/m", "http://100.64.0.10:3000/m?open=workbox%3A%3Anotes", "http://100.64.0.10:3000/m/", "http://100.64.0.10:3000/m/x",
        "http://100.64.0.10:3000/api/feishu/callback?code=x&state=y",
        "https://accounts.feishu.cn/open-apis/authen/v1/authorize?x=1", "https://feishu.cn/", "https://open.larksuite.com/x",
    )

    @Test
    fun theDesktopPageBecomesThePhonePage() {
        assertEquals(Route.Load("http://100.64.0.10:3000/m?feishu=sync_denied"), route("http://100.64.0.10:3000/?feishu=sync_denied"))
        assertEquals(Route.Load("http://100.64.0.10:3000/m"), route("http://100.64.0.10:3000/"))
    }

    @Test
    fun everythingElseOpensOutside() = assertAll(
        Route.Outside,
        "http://100.64.0.10:3000/preview/token/index.html", "http://100.64.0.10:3000/api/feishu", "http://100.64.0.10:3000/mx",
        "http://100.64.0.10:3000/m/../preview/x", "https://100.64.0.10:3000/m", "http://100.64.0.10/m", "http://workbox:3000/m",
        "https://example.com/", "http://accounts.feishu.cn/", "https://feishu.cn.example.com/", "https://notfeishu.cn/",
        "mailto:alice@example.com", "tel:+15550100",
    )

    @Test
    fun addressesThatReachIntoAppsAreRefused() = assertAll(
        Route.Refuse,
        "intent://x#Intent;scheme=http;end", "javascript:alert(1)", "file:///data/x", "content://media/x", "hare://add?url=x", "market://details?id=x", "about:blank",
    )

    @Test
    fun aServerThatAnswersFromAnotherAddressAsksFirst() {
        val https = checkNotNull(ServerOrigin.parse("https://hare.example.com"))
        assertEquals(Route.Moved(https), route("https://hare.example.com/m", arriving = true))
        assertEquals(Route.Moved(checkNotNull(ServerOrigin.parse("https://accounts.feishu.cn"))), route("https://accounts.feishu.cn/x", arriving = true))
        // Another server may send /m to its front page. Sending it back would never end.
        assertEquals(Route.Stay, route("http://100.64.0.10:3000/", arriving = true))
    }

    @Test
    fun onlyLinksForTheBrowserMailAndPhoneLeaveTheApp() {
        listOf("https://example.com", "HTTP://example.com", "mailto:a@example.com", "tel:1").forEach { assertTrue(it, Navigation.opensOutside(it)) }
        listOf("intent:#Intent;end", "javascript:1", "file:///x", "data:text/html,x", "x", "").forEach { assertFalse(it, Navigation.opensOutside(it)) }
    }
}
