package hare.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.IOException
import java.net.ConnectException
import java.security.cert.CertPath
import java.security.cert.CertPathValidatorException
import java.security.cert.CertPathValidatorException.BasicReason
import java.security.cert.CertificateException
import java.security.cert.CertificateExpiredException
import java.security.cert.CertificateFactory
import java.security.cert.CertificateNotYetValidException
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException

/** The errors are built the way Android's TrustManagerImpl and OkHttp build them. */
class CertificateProblemTest {
    private fun handshake(cause: Throwable): IOException = SSLHandshakeException(cause.message).initCause(cause) as IOException

    private fun chain(cause: Throwable?, index: Int, reason: BasicReason) =
        handshake(CertificateException("Chain validation failed", CertPathValidatorException("check failed", cause, PATH, index, reason)))

    @Test
    fun theReasonIsFoundInWhatTheRequestFailedOn() {
        val noAnchor = CertPathValidatorException("Trust anchor for certification path not found.", null, PATH, -1)
        assertEquals(CertificateProblem.UNTRUSTED, CertificateProblem.of(handshake(CertificateException(noAnchor))))
        assertEquals(CertificateProblem.OTHER_NAME, CertificateProblem.of(SSLPeerUnverifiedException("Hostname hare.example.com not verified")))
        assertEquals(CertificateProblem.DATE, CertificateProblem.of(chain(CertificateExpiredException(), 0, BasicReason.EXPIRED)))
        assertEquals(CertificateProblem.DATE, CertificateProblem.of(chain(CertificateNotYetValidException(), 0, BasicReason.NOT_YET_VALID)))
        assertEquals(CertificateProblem.INVALID, CertificateProblem.of(chain(null, 0, BasicReason.INVALID_SIGNATURE)))
    }

    @Test
    fun otherFailuresAreNotAboutTheCertificate() {
        assertNull(CertificateProblem.of(ConnectException("Connection refused")))
        assertNull(CertificateProblem.of(SSLHandshakeException("Unable to parse TLS packet header")))
    }

    private companion object {
        /** Its content does not matter: an error about one certificate of a chain must have a chain. */
        val PATH: CertPath = """
            -----BEGIN CERTIFICATE-----
            MIIBFDCBugIJAIYQeJKPJOxKMAoGCCqGSM49BAMCMBIxEDAOBgNVBAMMB3dvcmti
            b3gwHhcNMjYxMjI0MDUxNTQ2WhcNMzYxMjIxMDUxNTQ2WjASMRAwDgYDVQQDDAd3
            b3JrYm94MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEuwm+6baHE81oBE/NthNO
            VgWghkGqFWui4didGOmEW/GGsNvCTcKkuUkDPyDfenwecgxV3RiIHo2qcPojK2AZ
            IDAKBggqhkjOPQQDAgNJADBGAiEAl11rTF+RqsI8MliRWq5ixAHfLsbuByAf+Ew7
            Tk793N8CIQD8Ig6yfFKOJlO80cdEkSrloNTUdU9w4lpp9oMeGEKkNQ==
            -----END CERTIFICATE-----
            """.trimIndent().byteInputStream().let { pem ->
            val factory = CertificateFactory.getInstance("X.509")
            factory.generateCertPath(listOf(factory.generateCertificate(pem)))
        }
    }
}
