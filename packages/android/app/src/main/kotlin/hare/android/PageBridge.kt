package hare.android

import android.net.Uri
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import kotlinx.serialization.SerializationException
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/**
 * Answers the page's messages (packages/mobile-contract/bridge-v1.json).
 *
 * WebView gives `hareNative` only to frames of the bound origin, so other sites and the sandboxed pages under /preview
 * never see it. An iframe of the same origin does, so the listener also requires the main frame.
 */
class PageBridge(private val origin: ServerOrigin, private val appVersion: String) : WebViewCompat.WebMessageListener {

    fun attach(webView: WebView) {
        WebViewCompat.addWebMessageListener(webView, NAME, setOf(origin.text), this)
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
        answer(message.data.orEmpty())?.let(replyProxy::postMessage)
    }

    /** The reply to one request, both as JSON text. Null when the text is not a request of this version. */
    fun answer(text: String): String? {
        val request = try {
            json.decodeFromString<Request>(text)
        } catch (notARequest: SerializationException) {
            return null
        }
        if (request.v != VERSION) return null
        return buildJsonObject {
            put("v", VERSION)
            put("id", request.id)
            when (request.type) {
                "hello" -> {
                    put("ok", true)
                    putJsonObject("result") {
                        put("api", VERSION)
                        put("platform", "android")
                        put("appVersion", appVersion)
                        putJsonArray("capabilities") {}
                        put("ticket", JsonNull)
                    }
                }
                else -> {
                    put("ok", false)
                    putJsonObject("error") { put("code", "unsupported") }
                }
            }
        }.toString()
    }

    @Serializable
    private data class Request(val v: Int, val id: String, val type: String)

    companion object {
        const val NAME = "hareNative"
        const val VERSION = 1
        private val json = Json { ignoreUnknownKeys = true }
    }
}
