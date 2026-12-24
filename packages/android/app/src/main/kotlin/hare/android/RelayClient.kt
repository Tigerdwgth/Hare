package hare.android

import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.time.Duration

/** The app's own requests to a relay. They carry the ticket, so a redirect to another address is never followed. */
class RelayClient {
    /** What happens on a notification connection, in this order. */
    sealed interface StreamEvent {
        data class Text(val text: String) : StreamEvent
        data class Closed(val code: Int) : StreamEvent

        /** [status] is the HTTP answer when the relay did not open the connection. */
        data class Failed(val status: Int?) : StreamEvent
    }

    enum class TestResult { SENT, NOT_CONNECTED, SIGNED_OUT, FAILED }

    private val http = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(Duration.ofSeconds(10))
        .readTimeout(Duration.ofSeconds(20))
        .build()

    /** The HTTP status that says whether the relay still takes the ticket: 200 or 401. */
    suspend fun checkTicket(origin: ServerOrigin, ticket: Ticket): Int = http.newCall(request(origin, "/api/me", ticket).build()).answer { it.code }

    /** A new ticket for a good one; null when the relay gives none. */
    suspend fun renewTicket(origin: ServerOrigin, ticket: Ticket): Ticket? =
        http.newCall(request(origin, "/api/session/refresh", ticket).post(NOTHING).build()).answer { response ->
            if (response.isSuccessful) parseTicket(response.body.string()) else null
        }

    private fun parseTicket(text: String): Ticket? = try {
        json.decodeFromString<Ticket>(text)
    } catch (notFromARelay: SerializationException) {
        null
    }

    /** Asks the relay to send this account's apps a test notification. */
    suspend fun sendTest(origin: ServerOrigin, ticket: Ticket): TestResult =
        http.newCall(request(origin, "/api/notify/test", ticket).post("""{"channel":"app"}""".toRequestBody(JSON_TYPE)).build()).answer {
            when (it.code) {
                200 -> TestResult.SENT
                401 -> TestResult.SIGNED_OUT
                404 -> TestResult.NOT_CONNECTED
                else -> TestResult.FAILED
            }
        }

    /** Opens the notification connection. [heard] runs on a thread of the client; after `Closed` or `Failed` nothing follows. */
    fun openStream(origin: ServerOrigin, ticket: Ticket, heard: (StreamEvent) -> Unit): WebSocket =
        http.newWebSocket(
            request(origin, "/api/notify/ws", ticket).build(),
            object : WebSocketListener() {
                override fun onMessage(webSocket: WebSocket, text: String) = heard(StreamEvent.Text(text))

                // OkHttp says "closed" only after this side has closed too, and the reason is known now.
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) = heard(StreamEvent.Closed(code))

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = heard(StreamEvent.Failed(response?.code))
            },
        )

    private fun request(origin: ServerOrigin, path: String, ticket: Ticket) =
        Request.Builder().url(origin.text + path).header("Authorization", "Bearer ${ticket.token}")

    private companion object {
        val json = Json { ignoreUnknownKeys = true }
        val JSON_TYPE = "application/json".toMediaType()
        val NOTHING: RequestBody = ByteArray(0).toRequestBody()
    }
}
