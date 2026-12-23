package hare.android

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The app against the shared examples in packages/mobile-contract/bridge-v1.json. */
class PageBridgeContractTest {
    /** Messages the app answers so far. Every other one gets `unsupported`. */
    private val supported = setOf("hello")

    private val bridge = PageBridge(checkNotNull(ServerOrigin.parse("https://hare.example.com")), appVersion = "1.2.3")
    private val contract = Json.parseToJsonElement(checkNotNull(javaClass.getResource("/bridge-v1.json")).readText()).jsonObject

    private fun JsonElement?.at(vararg path: String): JsonElement? = path.fold(this) { value, key -> value?.jsonObject?.get(key) }

    private fun answer(request: JsonElement?): JsonObject = Json.parseToJsonElement(checkNotNull(bridge.answer(request.toString()))).jsonObject

    @Test
    fun answersEveryPageMessageByTheContract() {
        assertEquals(JsonPrimitive(PageBridge.NAME), contract["name"])
        assertEquals(JsonPrimitive(PageBridge.VERSION), contract["version"])
        val messages = contract.getValue("pageToApp").jsonObject
        assertTrue(messages.keys.containsAll(supported))
        for ((type, message) in messages) {
            val request = message.at("example", "request")
            val reply = answer(request)
            assertEquals(type, JsonPrimitive(1), reply["v"])
            assertEquals(type, request.at("id"), reply["id"])
            if (type in supported) {
                assertEquals(type, JsonPrimitive(true), reply["ok"])
                assertEquals(type, message.at("example", "reply", "result")?.jsonObject?.keys, reply["result"]?.jsonObject?.keys)
            } else {
                assertEquals(type, JsonPrimitive(false), reply["ok"])
                assertEquals(type, JsonPrimitive("unsupported"), reply.at("error", "code"))
            }
        }
        assertEquals(contract.at("failure", "reply"), answer(contract.at("failure", "request")))
    }

    @Test
    fun helloDescribesThisApp() {
        val result = answer(contract.at("pageToApp", "hello", "example", "request"))["result"]
        assertEquals(JsonPrimitive(1), result.at("api"))
        assertEquals(JsonPrimitive("android"), result.at("platform"))
        assertEquals(JsonPrimitive("1.2.3"), result.at("appVersion"))
        assertEquals(JsonNull, result.at("ticket"))
    }

    @Test
    fun textThatIsNotARequestGetsNoAnswer() {
        listOf("", "hello", "[]", """{"v":2,"id":"1","type":"hello"}""", """{"v":1,"type":"hello"}""").forEach { assertNull(it, bridge.answer(it)) }
    }
}
