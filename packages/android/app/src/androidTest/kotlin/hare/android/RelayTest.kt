package hare.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Until
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith

/** The app against a real relay over plain http. */
@RunWith(AndroidJUnit4::class)
@SdkSuppress(minSdkVersion = 30)
class RelayTest {
    private val relay = LiveRelay.fromArguments()

    @Serializable
    private data class Socket(val url: String, val types: List<String>, val whoami: String?, val closed: Int?)

    @Test
    fun signInAndTheWebSocketReceivesWhoami() = LivePage.open(relay.origin) { live ->
        live.addDocumentStartScript("record-websocket")
        live.addDocumentStartScript("sign-in")
        live.reopen()
        assertEquals("${relay.origin}/m", live.onPage { it.webView.url })

        live.run("return hareSignIn(${JsonPrimitive(relay.username)}, ${JsonPrimitive(relay.password)})")
        val sockets = live.run(
            "for (let i = 0; i < 100 && !hareSockets.some((s) => s.whoami); i += 1) await new Promise((r) => setTimeout(r, 100)); return hareSockets",
        ).let { Json.decodeFromJsonElement<List<Socket>>(it) }
        val connected = checkNotNull(sockets.find { it.whoami != null }) { "no socket received whoami: $sockets" }
        assertEquals("${relay.origin.replace("http://", "ws://")}/ws", connected.url)
        assertEquals(relay.username, connected.whoami)
        assertNull(connected.closed)

        assertNotNull("the session on screen", device.wait(Until.findObject(By.textContains(relay.sessionId)), TIMEOUT_MS))
        screenshot("signed-in")
    }

    /** The native client the notification service will use reaches the same relay with the same ticket. */
    @Test
    fun nativeRequestsReachTheRelay() {
        val client = OkHttpClient()
        val account = buildJsonObject {
            put("username", relay.username)
            put("password", relay.password)
        }
        val login = Request.Builder().url("${relay.origin}/api/login").post(account.toString().toRequestBody("application/json".toMediaType())).build()
        val token = client.newCall(login).execute().use { Json.parseToJsonElement(it.body.string()).jsonObject.getValue("token").jsonPrimitive.content }
        val me = Request.Builder().url("${relay.origin}/api/me").header("Authorization", "Bearer $token").build()
        client.newCall(me).execute().use {
            assertEquals(200, it.code)
            assertEquals(relay.username, Json.parseToJsonElement(it.body.string()).jsonObject.getValue("username").jsonPrimitive.content)
        }
    }
}
