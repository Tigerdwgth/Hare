package hare.android

import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.IOException
import java.security.cert.CertificateException
import java.time.Duration
import javax.net.ssl.SSLPeerUnverifiedException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** Finds out which address answers and where it leads, before a page is opened there. Sends nothing but the request. */
class RelayProbe {
    sealed interface Outcome {
        /** [origin] is where the redirects ended. */
        data class Found(val origin: ServerOrigin) : Outcome

        data class Unreachable(val reason: String) : Outcome

        data class BadCertificate(val origin: ServerOrigin) : Outcome
    }

    private val client = OkHttpClient.Builder()
        .connectTimeout(Duration.ofSeconds(10))
        .callTimeout(Duration.ofSeconds(20))
        .build()

    /** Tries [candidates] in order. A server with a bad certificate ends the search: plain http must not follow by itself. */
    suspend fun find(candidates: List<ServerOrigin>): Outcome {
        var outcome: Outcome = Outcome.Unreachable("")
        for (candidate in candidates) {
            outcome = ask(candidate)
            if (outcome !is Outcome.Unreachable) break
        }
        return outcome
    }

    private suspend fun ask(origin: ServerOrigin): Outcome = try {
        // The relay sends only requests that want a page on to its https address.
        client.newCall(Request.Builder().url(origin.page).header("Accept", "text/html").build()).outcome()
    } catch (error: IOException) {
        if (error.isAboutTheCertificate()) Outcome.BadCertificate(origin) else Outcome.Unreachable(error.message ?: error.javaClass.simpleName)
    }

    private suspend fun Call.outcome(): Outcome = suspendCancellableCoroutine { waiting ->
        waiting.invokeOnCancellation { cancel() }
        enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) = waiting.resumeWithException(e)

            override fun onResponse(call: Call, response: Response) = response.use {
                val end = ServerOrigin.of(it.request.url)
                waiting.resume(if (it.isSuccessful && end != null) Outcome.Found(end) else Outcome.Unreachable("HTTP ${it.code}"))
            }
        })
    }

    private fun IOException.isAboutTheCertificate() =
        this is SSLPeerUnverifiedException || generateSequence<Throwable>(this) { it.cause }.any { it is CertificateException }
}
