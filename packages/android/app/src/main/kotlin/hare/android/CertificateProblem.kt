package hare.android

import android.net.http.SslError
import androidx.annotation.StringRes
import java.io.IOException
import java.security.cert.CertPathValidatorException
import java.security.cert.CertificateException
import java.security.cert.CertificateExpiredException
import java.security.cert.CertificateNotYetValidException
import javax.net.ssl.SSLPeerUnverifiedException

/** Why the app does not connect to a server with this certificate. The user is told, but there is no way past it. */
enum class CertificateProblem(@param:StringRes val explanation: Int) {
    /** Nobody this phone trusts has signed it. */
    UNTRUSTED(R.string.certificate_untrusted),
    OTHER_NAME(R.string.certificate_other_name),
    DATE(R.string.certificate_date),
    INVALID(R.string.certificate_invalid),
    ;

    companion object {
        /** What the web view found. */
        fun of(error: SslError): CertificateProblem = when (error.primaryError) {
            SslError.SSL_UNTRUSTED -> UNTRUSTED
            SslError.SSL_IDMISMATCH -> OTHER_NAME
            SslError.SSL_DATE_INVALID, SslError.SSL_EXPIRED, SslError.SSL_NOTYETVALID -> DATE
            else -> INVALID
        }

        /** What a request of the app itself failed on; null when that was not the certificate. */
        fun of(error: IOException): CertificateProblem? {
            val causes = generateSequence<Throwable>(error) { it.cause }.toList()
            return when {
                error is SSLPeerUnverifiedException -> OTHER_NAME
                causes.any { it is CertificateExpiredException || it is CertificateNotYetValidException } -> DATE
                // Android has no reason code for "no trust anchor". Other failures name a certificate of the chain.
                causes.any { it is CertPathValidatorException && it.index == -1 } -> UNTRUSTED
                causes.any { it is CertificateException } -> INVALID
                else -> null
            }
        }
    }
}
