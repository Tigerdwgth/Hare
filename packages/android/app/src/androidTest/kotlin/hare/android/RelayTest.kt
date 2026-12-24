package hare.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.decodeFromJsonElement
import org.junit.Assert.assertEquals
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
    fun signInAndTheWebSocketReceivesWhoami() = LivePage.open(relay) { live ->
        live.addDocumentStartScript("record-websocket")
        live.reopen()
        assertEquals("${relay.origin}/m", live.onPage { it.webView.url })

        live.signIn(relay)
        val sockets = live.run(
            "for (let i = 0; i < 100 && !hareSockets.some((s) => s.whoami); i += 1) await new Promise((r) => setTimeout(r, 100)); return hareSockets",
        ).let { Json.decodeFromJsonElement<List<Socket>>(it) }
        val connected = checkNotNull(sockets.find { it.whoami != null }) { "no socket received whoami: $sockets" }
        assertEquals("${relay.origin.replace("http://", "ws://")}/ws", connected.url)
        assertEquals(relay.username, connected.whoami)
        assertNull(connected.closed)
    }
}
