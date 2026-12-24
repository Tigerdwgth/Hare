package hare.android

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.IOException
import java.security.GeneralSecurityException

/** The app against the shared examples in packages/mobile-contract/bridge-v1.json. */
class PageBridgeContractTest {
    /** Writes down what the bridge asks for. What the app then does is tested on a device. */
    private class Requests : PageRequests {
        val seen = mutableListOf<Any?>()
        var ticket: Ticket? = null
        var heard: Set<String>? = null
        var trouble: Exception? = null

        override suspend fun hello(hears: Set<String>): Ticket? = ticket.also { heard = hears }
        override suspend fun saveTicket(ticket: Ticket) {
            trouble?.let { throw it }
            this.ticket = ticket
        }
        override suspend fun clearTicket(token: String) { seen += token }
        override suspend fun identify(info: ServerInfo) { seen += info }
        override fun show(appearance: Appearance) { seen += appearance }
        override fun copy(text: String) { seen += text }
        override fun paste() = "npm test"
        override fun backDepth(depth: Int) { seen += depth }
        override fun visibleSession(session: SessionRef?) { seen += session }
        override fun openServers() { seen += "servers" }
        override fun openNotifications() { seen += "notifications" }
        override suspend fun readShare(id: String, index: Int, offset: Long): ShareChunk {
            seen.add(listOf(id, index, offset))
            return ShareChunk("aGFyZQ==", done = true)
        }
        override suspend fun finishShare(id: String) { seen += id }
        override suspend fun listening() = Unit
    }

    private val requests = Requests()
    private val bridge = PageBridge(checkNotNull(ServerOrigin.parse("https://hare.example.com")), appVersion = "1.2.3", requests, CoroutineScope(Dispatchers.Unconfined))
    private val contract = Json.parseToJsonElement(checkNotNull(javaClass.getResource("/bridge-v1.json")).readText()).jsonObject

    private fun JsonElement?.at(vararg path: String): JsonElement? = path.fold(this) { value, key -> value?.jsonObject?.get(key) }

    private fun answer(request: JsonElement?): JsonObject = runBlocking {
        Json.parseToJsonElement(bridge.answer(checkNotNull(bridge.parse(request.toString())))).jsonObject
    }

    private fun send(type: String, payload: String) = answer(Json.parseToJsonElement("""{"v":1,"id":"1","type":"$type","payload":$payload}"""))

    @Test
    fun answersEveryPageMessageByTheContract() {
        assertEquals(JsonPrimitive(PageBridge.NAME), contract["name"])
        assertEquals(JsonPrimitive(PageBridge.VERSION), contract["version"])
        for ((type, message) in contract.getValue("pageToApp").jsonObject) {
            val request = message.at("example", "request")
            val reply = answer(request)
            if (type != "hello") assertEquals(type, message.at("example", "reply"), reply)
        }
        assertEquals("sample-ticket", requests.ticket?.token)
        assertEquals(
            listOf(
                "sample-ticket",
                ServerInfo("Zm9vYmFyYmF6cXV4", "alice", listOf("show/1"), listOf("https://hare.example.com")),
                Appearance("dark", "zh-CN", "#101010"), "npm test", 2, SessionRef("workbox", "notes"), "servers", "notifications",
                listOf("share-1", 1, 0L), "share-1",
            ),
            requests.seen,
        )
        assertEquals(contract.at("failure", "reply"), answer(contract.at("failure", "request")))
    }

    @Test
    fun helloDescribesThisAppAndHandsBackTheTicket() {
        val request = contract.at("pageToApp", "hello", "example", "request")
        val result = answer(request)["result"]
        assertEquals(contract.at("pageToApp", "hello", "result")?.jsonObject?.keys, result?.jsonObject?.keys)
        assertEquals(JsonPrimitive(1), result.at("api"))
        assertEquals(JsonPrimitive("android"), result.at("platform"))
        assertEquals(JsonPrimitive("1.2.3"), result.at("appVersion"))
        assertEquals(JsonNull, result.at("ticket"))
        val capabilities = result.at("capabilities")?.jsonArray?.map { it.jsonPrimitive.content }.orEmpty()
        assertEquals(contract.getValue("pageToApp").jsonObject.keys - "hello", capabilities.toSet())

        requests.ticket = Ticket("sample-ticket", "alice")
        assertEquals(contract.at("pageToApp", "ticket.set", "example", "request", "payload"), answer(request)["result"].at("ticket"))
    }

    @Test
    fun wrongOrUnstorableRequestsAreRefused() {
        val invalid = Json.parseToJsonElement("""{"v":1,"id":"1","ok":false,"error":{"code":"invalid"}}""")
        mapOf(
            "ticket.set" to """{"token":"x"}""",
            "ticket.clear" to "null",
            "back.state" to """{"depth":"many"}""",
            "appearance" to """{"theme":"dark","language":"en","background":"red"}""",
            "session.visible" to """{"machineId":"workbox"}""",
        ).forEach { (type, payload) -> assertEquals(type, invalid, send(type, payload)) }
        // The notification service puts the ticket into a header later, where these would throw.
        for (token in listOf("x\u00e9", "one\\ntwo", "")) assertEquals(token, invalid, send("ticket.set", """{"token":"$token","username":"alice"}"""))
        assertNull(requests.ticket)
        assertEquals(emptyList<Any?>(), requests.seen)
        listOf(IOException("disk full"), KeyStoreTrouble(GeneralSecurityException("no key"))).forEach {
            requests.trouble = it
            assertEquals(it.message, invalid, send("ticket.set", """{"token":"x","username":"alice"}"""))
        }
    }

    /** `share` is an event, so nothing answers it; its items must look like those of the contract. */
    @Test
    fun aShareIsWrittenByTheContract() {
        val payload = checkNotNull(contract.at("appToPage", "share", "example", "payload"))
        val share = Share("share-1", listOf(ShareItem("text", "note.txt", "text/plain", 5, "hello"), ShareItem("file", "photo.jpg", "image/jpeg", 48213)))
        assertEquals(payload, Json.encodeToJsonElement(share))
    }

    /** `edges` as well. A screen without a camera in it leaves the hole out. */
    @Test
    fun theEdgesAreWrittenByTheContract() {
        val payload = checkNotNull(contract.at("appToPage", "edges", "example", "payload"))
        assertEquals(payload, Json.encodeToJsonElement(Edges(top = 48, right = 0, bottom = 20, left = 0, hole = Edges.Hole(185, 215))))
        assertEquals("""{"top":0,"right":0,"bottom":20,"left":0}""", Json.encodeToString(Edges(top = 0, right = 0, bottom = 20, left = 0)))
        send("hello", """{"api":1,"capabilities":["back","edges"]}""")
        assertEquals(setOf("back", PageBridge.EDGES), requests.heard)
    }

    @Test
    fun aHiddenSessionIsNull() {
        send("session.visible", "null")
        assertEquals(listOf<Any?>(null), requests.seen)
    }

    @Test
    fun textThatIsNotARequestGetsNoAnswer() {
        listOf("", "hello", "[]", """{"v":2,"id":"1","type":"hello"}""", """{"v":1,"type":"hello"}""").forEach { assertNull(it, bridge.parse(it)) }
    }
}
