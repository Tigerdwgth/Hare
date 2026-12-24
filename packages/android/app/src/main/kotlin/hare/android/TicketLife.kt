package hare.android

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.util.Base64
import kotlin.time.Duration.Companion.days

/** How long a ticket is still good. It is a JWT, and its second part holds the date. */
object TicketLife {
    private val json = Json { ignoreUnknownKeys = true }

    /** Tickets last 30 days. The page renews its own whenever it is open; the notification service does it when nobody opens the app. */
    private val RENEW_BELOW = 20.days

    /** @param now milliseconds since 1970 */
    fun needsRenewal(token: String, now: Long): Boolean {
        val end = expiresAt(token) ?: return false
        return end - now < RENEW_BELOW.inWholeMilliseconds
    }

    /** Milliseconds since 1970; null when the text is not a ticket with an end. */
    fun expiresAt(token: String): Long? = try {
        val payload = Base64.getUrlDecoder().decode(token.split('.')[1]).decodeToString()
        json.decodeFromString<Payload>(payload).exp * 1000
    } catch (notATicket: IndexOutOfBoundsException) {
        null
    } catch (malformed: IllegalArgumentException) {
        null
    }

    @Serializable
    private class Payload(val exp: Long)
}
