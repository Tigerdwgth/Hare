package hare.android

import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.descriptors.PrimitiveKind
import kotlinx.serialization.descriptors.PrimitiveSerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** The scheme, host and port of a relay: what the user connects to and what the page bridge is bound to. */
@ConsistentCopyVisibility
@Serializable(with = ServerOriginSerializer::class)
data class ServerOrigin private constructor(private val root: HttpUrl) {
    /** `scheme://host`, with the port when it is not the default one. */
    val text: String = root.toString().removeSuffix("/")

    /** The phone page of this relay. */
    val page: String = "$text/m"

    /** How the server is called in lists: the address without its scheme. */
    val name: String = text.substringAfter("://")

    val secure: Boolean = root.isHttps

    /** Plain http outside a tailnet: others on the way can read the password and the ticket. */
    val readableOnTheWay: Boolean = !secure && !inTailnet(root.host)

    companion object {
        /** Reads an address the user typed. A path is dropped, because people paste the address of an open page. */
        fun parse(address: String): ServerOrigin? = address.trim().toHttpUrlOrNull()?.let(::of)

        /** Null for an address that carries a user name or a password. */
        fun of(url: HttpUrl): ServerOrigin? {
            if (url.username.isNotEmpty() || url.password.isNotEmpty()) return null
            return ServerOrigin(HttpUrl.Builder().scheme(url.scheme).host(url.host).port(url.port).build())
        }

        // No leading zeros: WebView reads 100.064.0.1 as octal and connects to a host outside the range.
        private val IPV4 = Regex("""(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})""")

        /** The addresses Tailscale hands out (100.64.0.0/10, fd7a:115c:a1e0::/48) and its DNS names: the tunnel encrypts them. */
        private fun inTailnet(host: String): Boolean {
            val parts = IPV4.matchEntire(host)?.destructured?.toList()?.map(String::toInt)
            if (parts != null) return parts.all { it <= 255 } && parts[0] == 100 && parts[1] in 64..127
            return host.startsWith("fd7a:115c:a1e0:") || host.endsWith(".ts.net")
        }
    }
}

object ServerOriginSerializer : KSerializer<ServerOrigin> {
    override val descriptor = PrimitiveSerialDescriptor("hare.android.ServerOrigin", PrimitiveKind.STRING)

    override fun serialize(encoder: Encoder, value: ServerOrigin) = encoder.encodeString(value.text)

    override fun deserialize(decoder: Decoder): ServerOrigin =
        ServerOrigin.parse(decoder.decodeString()) ?: throw SerializationException("not a server address")
}
