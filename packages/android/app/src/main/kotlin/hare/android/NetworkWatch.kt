package hare.android

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.os.Handler
import android.os.Looper

/** Calls [changed] on the main thread each time the phone gets another way to the internet: Wi-Fi, mobile data, a VPN. */
class NetworkWatch(context: Context, private val changed: () -> Unit) : ConnectivityManager.NetworkCallback() {
    private val connectivity = context.getSystemService(ConnectivityManager::class.java)

    /** The system starts by reporting the network that is already there. */
    private var expected: Network? = connectivity.activeNetwork

    fun start() = connectivity.registerDefaultNetworkCallback(this, Handler(Looper.getMainLooper()))

    fun stop() = connectivity.unregisterNetworkCallback(this)

    override fun onAvailable(network: Network) {
        if (network != expected) changed()
        expected = null
    }
}
