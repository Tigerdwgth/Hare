package hare.android

import android.net.ConnectivityManager
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import java.net.HttpURLConnection
import java.net.URL

/** Temporary: does the emulator's Wi-Fi or mobile network lose answers from the host? Always fails, to show its numbers. */
@RunWith(AndroidJUnit4::class)
@SdkSuppress(minSdkVersion = 33)
class NetworkProbeTest {
    private val relay = LiveRelay.fromArguments()

    @Test
    fun measure() {
        val page = String(URL("${relay.origin}/m").openStream().use { it.readBytes() })
        val script = checkNotNull(Regex("/assets/mobile-[^\"]*\\.js").find(page)).value
        val report = StringBuilder()
        try {
            report.append(probe("wifi", script))
            device.executeShellCommand("svc wifi disable")
            Thread.sleep(10_000)
            report.append(probe("mobile", script))
        } finally {
            device.executeShellCommand("svc wifi enable")
        }
        fail(report.toString())
    }

    private fun probe(name: String, script: String): String {
        val connectivity = app.getSystemService(ConnectivityManager::class.java)
        val route = connectivity.getLinkProperties(connectivity.activeNetwork)?.interfaceName
        val lost = mutableListOf<String>()
        var worst = 0L
        repeat(3000) { round ->
            val path = if (round % 2 == 0) "/m" else script
            val started = System.nanoTime()
            try {
                val connection = URL(relay.origin + path).openConnection() as HttpURLConnection
                connection.setRequestProperty("Connection", "close")
                connection.connectTimeout = 8000
                connection.readTimeout = 8000
                connection.inputStream.use { it.readBytes() }
                worst = maxOf(worst, (System.nanoTime() - started) / 1_000_000)
            } catch (error: java.io.IOException) {
                lost += "$round ${java.time.LocalTime.now(java.time.ZoneOffset.UTC)} $path $error"
            }
        }
        return "$name over $route: 3000 requests, ${lost.size} without an answer, slowest answer $worst ms ${lost.take(10)}\n"
    }
}
