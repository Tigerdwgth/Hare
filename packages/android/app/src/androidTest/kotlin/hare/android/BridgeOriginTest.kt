package hare.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Who can use the bridge: the main frame of the bound origin and nobody else. */
@RunWith(AndroidJUnit4::class)
@SdkSuppress(minSdkVersion = 30)
class BridgeOriginTest {
    private val relay = LiveRelay.fromArguments()

    @Serializable
    private data class Probe(val origin: String, val present: Boolean, val reply: String?, val error: String?)

    @Test
    fun onlyTheMainFrameOfTheBoundOriginIsAnswered() = LivePage.open(relay) { live ->
        live.signIn(relay)
        live.addDocumentStartScript("bridge-probe")
        live.reopen()
        assertAnswered(live, "before")

        val inject = LivePage.script("bridge-probe") + LivePage.script("report-probe")
        // The object is not even there for another origin; a frame of the same origin has it but gets no reply.
        val frames = listOf(
            Case("other origin in an iframe", relay.otherOrigin, present = false, frame("src" to relay.otherOrigin)),
            Case("/preview in an iframe", "null", present = false, frame("src" to relay.previewUrl)),
            Case("same origin in an iframe", relay.origin, present = true, frame("src" to "/api/build", "inject" to inject)),
            Case("srcdoc iframe", relay.origin, present = true, frame("srcdoc" to "<script>$inject</script>")),
        )
        for (case in frames) assertRefused(case, live.run("return hareProbeInFrame(${case.options})").let { Json.decodeFromJsonElement(it) })
        assertAnswered(live, "with the refused iframes gone")

        for ((address, case) in listOf(
            relay.otherOrigin to Case("other origin", relay.otherOrigin, present = false),
            relay.previewUrl to Case("/preview", "null", present = false),
        )) {
            live.open(address)
            assertRefused(case, probe(live))
        }

        live.reopen()
        assertAnswered(live, "after coming back")
    }

    private data class Case(val name: String, val origin: String, val present: Boolean, val options: JsonObject = JsonObject(emptyMap()))

    private fun frame(vararg options: Pair<String, String>) = buildJsonObject { for ((name, value) in options) put(name, JsonPrimitive(value)) }

    private fun probe(live: LivePage): Probe = Json.decodeFromJsonElement(live.run("return hareBridgeProbe()"))

    // The reply holds the ticket once someone is signed in, so failures do not print it.
    private fun assertAnswered(live: LivePage, moment: String) {
        // Answered as soon as the app gets to it, which on a busy emulator takes longer than a refusal has to wait.
        val probe: Probe = Json.decodeFromJsonElement(live.run("return hareBridgeProbe(20000)"))
        assertTrue("$moment: present ${probe.present}, error ${probe.error}", probe.reply.orEmpty().contains("\"platform\":\"android\""))
        assertTrue("$moment: the ticket", probe.reply.orEmpty().contains("\"username\":\"${relay.username}\""))
    }

    /** The page's messages are handled in the order they were sent, also while a write is still on its way. */
    @Test
    fun messagesAreHandledInOrder() = LivePage.open(relay) { live ->
        val replies = live.run(
            """
            const page = hareNative.onmessage;
            const replies = [];
            hareNative.onmessage = (event) => { const reply = JSON.parse(event.data); if (/^order-/.test(reply.id)) replies.push(`${'$'}{reply.id} ${'$'}{reply.ok}`); else page(event); };
            const messages = [['ticket.set', { token: 'first', username: 'alice' }], ['ticket.clear', { token: 'first' }],
              ['ticket.set', { token: 'second', username: 'alice' }], ['ticket.clear', { token: 'first' }], ['share.read', { id: 'x', index: 0, offset: 0 }]];
            messages.forEach(([type, payload], i) => hareNative.postMessage(JSON.stringify({ v: 1, id: `order-${'$'}{i}`, type, payload })));
            for (let i = 0; i < 100 && replies.length < messages.length; i += 1) await new Promise((r) => setTimeout(r, 100));
            hareNative.onmessage = page;
            return replies;
            """,
        ).let { Json.decodeFromJsonElement<List<String>>(it) }
        assertEquals(listOf("order-0 true", "order-1 true", "order-2 true", "order-3 true", "order-4 false"), replies)
        assertEquals("second", savedTicket(savedServers().single())?.token)
    }

    private fun assertRefused(case: Case, probe: Probe) {
        assertEquals(case.name, case.origin, probe.origin)
        assertTrue("${case.name} gets no reply", probe.reply == null)
        assertEquals(case.name, case.present, probe.present)
    }
}
