package hare.android

import android.net.Uri
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.serialization.SerializationException
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import java.io.IOException

/**
 * Answers the page's messages (packages/mobile-contract/bridge-v1.json) and sends it events.
 *
 * WebView gives `hareNative` only to frames of the bound origin, so other sites and the sandboxed pages under /preview
 * never see it. An iframe of the same origin does, so the listener also requires the main frame.
 *
 * Messages are handled one after the other, because the page may send `ticket.clear` while an earlier `ticket.set` is
 * still being written.
 */
class PageBridge(
    private val origin: ServerOrigin,
    private val appVersion: String,
    private val page: PageRequests,
    scope: CoroutineScope,
) : WebViewCompat.WebMessageListener {
    @Serializable
    class Request(val v: Int, val id: String, val type: String, val payload: JsonElement = JsonNull)

    private class Incoming(val request: Request, val reply: JavaScriptReplyProxy)

    private val incoming = Channel<Incoming>(Channel.UNLIMITED)

    /** The document that said hello last. Events before that would get lost. */
    private var listening: JavaScriptReplyProxy? = null

    private val handlers: Map<String, suspend (JsonElement) -> JsonElement> = mapOf(
        HELLO to { hello(page.hello(json.decodeFromJsonElement<Greeting>(it).capabilities)) },
        "ticket.set" to done { page.saveTicket(json.decodeFromJsonElement(it)) },
        "ticket.clear" to done { page.clearTicket(json.decodeFromJsonElement<Token>(it).token) },
        "server.info" to done { page.identify(json.decodeFromJsonElement(it)) },
        "appearance" to done { page.show(json.decodeFromJsonElement(it)) },
        "clipboard.write" to done { page.copy(json.decodeFromJsonElement<Text>(it).text) },
        "clipboard.read" to { json.encodeToJsonElement(Text(page.paste())) },
        "back.state" to done { page.backDepth(json.decodeFromJsonElement<Depth>(it).depth) },
        "session.visible" to done { page.visibleSession(json.decodeFromJsonElement(it)) },
        "servers.open" to done { page.openServers() },
        "notifications.open" to done { page.openNotifications() },
        "share.read" to { payload -> json.decodeFromJsonElement<SharePart>(payload).let { json.encodeToJsonElement(page.readShare(it.id, it.index, it.offset)) } },
        "share.done" to done { page.finishShare(json.decodeFromJsonElement<ShareId>(it).id) },
    )

    /** The page uses what the app does not list in its own way, or not at all. */
    private val capabilities = handlers.keys - HELLO

    private val work: Job = scope.launch {
        for (message in incoming) {
            message.reply.postMessage(answer(message.request))
            if (message.request.type != HELLO) continue
            listening = message.reply
            page.listening()
        }
    }

    fun attach(webView: WebView) {
        WebViewCompat.addWebMessageListener(webView, NAME, setOf(origin.text), this)
    }

    /** Takes no more messages. The job ends when those already here are handled. */
    fun close(): Job {
        incoming.close()
        return work
    }

    override fun onPostMessage(
        view: WebView,
        message: WebMessageCompat,
        sourceOrigin: Uri,
        isMainFrame: Boolean,
        replyProxy: JavaScriptReplyProxy,
    ) {
        if (!isMainFrame || ServerOrigin.parse(sourceOrigin.toString()) != origin) return
        if (message.type != WebMessageCompat.TYPE_STRING) return
        parse(message.data.orEmpty())?.let { incoming.trySend(Incoming(it, replyProxy)) }
    }

    /** Null when the text is not a request of this version. */
    fun parse(text: String): Request? = try {
        json.decodeFromString<Request>(text).takeIf { it.v == VERSION }
    } catch (notARequest: SerializationException) {
        null
    }

    /** The reply as JSON text. */
    suspend fun answer(request: Request): String {
        val handler = handlers[request.type]
        val outcome = if (handler == null) failure("unsupported") else try {
            buildJsonObject {
                put("ok", true)
                put("result", handler(request.payload))
            }
        } catch (malformed: IllegalArgumentException) {
            failure("invalid")
        } catch (notStored: IOException) {
            failure("invalid")
        }
        return buildJsonObject {
            put("v", VERSION)
            put("id", request.id)
            outcome.forEach { (name, value) -> put(name, value) }
        }.toString()
    }

    /** Sends an event. Nobody hears it before the page has said hello. */
    fun emit(event: String, payload: JsonObject = JsonObject(emptyMap())) {
        listening?.postMessage(
            buildJsonObject {
                put("v", VERSION)
                put("type", event)
                put("payload", payload)
            }.toString(),
        )
    }

    /** Offers the page something another app shared. The same one again is fine. */
    fun offer(share: Share) = emit("share", json.encodeToJsonElement(share).jsonObject)

    /** Tells a page that fills the screen what to keep clear of. */
    fun edges(edges: Edges) = emit(EDGES, json.encodeToJsonElement(edges).jsonObject)

    private fun hello(ticket: Ticket?) = buildJsonObject {
        put("api", VERSION)
        put("platform", "android")
        put("appVersion", appVersion)
        putJsonArray("capabilities") { capabilities.forEach { add(it) } }
        put("ticket", json.encodeToJsonElement(ticket))
    }

    private fun failure(code: String): JsonObject = buildJsonObject {
        put("ok", false)
        putJsonObject("error") { put("code", code) }
    }

    private fun done(handle: suspend (JsonElement) -> Unit): suspend (JsonElement) -> JsonElement = {
        handle(it)
        JsonNull
    }

    @Serializable
    private class Greeting(val capabilities: Set<String>)

    @Serializable
    private class Token(val token: String)

    @Serializable
    private class Text(val text: String)

    @Serializable
    private class Depth(val depth: Int)

    @Serializable
    private class SharePart(val id: String, val index: Int, val offset: Long)

    @Serializable
    private class ShareId(val id: String)

    companion object {
        const val NAME = "hareNative"
        const val VERSION = 1

        /** The page that hears this event lays itself out up to the edges of the screen. */
        const val EDGES = "edges"
        private const val HELLO = "hello"
        private val json = Json { ignoreUnknownKeys = true }
    }
}
