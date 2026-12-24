package hare.android

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Handler
import android.os.Looper

/**
 * Tells on the main thread when the phone gets another way to the internet.
 *
 * Under a VPN such as Tailscale, the network of this app is the VPN. It stays the same one while the phone below it goes
 * from Wi-Fi to mobile data or has no network at all for an hour, so the physical networks are watched as well then. Those
 * that are already there are reported once at the start.
 */
class NetworkWatch(context: Context, private val changed: (Change) -> Unit) {
    enum class Change {
        /** This app is on another network. Its connections are most likely dead. */
        MOVED,

        /** The VPN has another network below it. Connections through it may well go on, but what failed is worth a try. */
        BELOW_VPN,
    }

    private val connectivity = context.getSystemService(ConnectivityManager::class.java)

    /** The system starts by reporting the network that is already there. */
    private var expected: Network? = connectivity.activeNetwork

    private val own = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            if (network != expected) changed(Change.MOVED)
            expected = null
        }
    }

    private val physical = object : ConnectivityManager.NetworkCallback() {
        private val up = mutableSetOf<Network>()

        override fun onAvailable(network: Network) {
            up += network
            tell()
        }

        /** Mobile data is often up before Wi-Fi goes. */
        override fun onLost(network: Network) {
            up -= network
            if (up.isNotEmpty()) tell()
        }

        private fun tell() {
            // Without a VPN the other callback says it all.
            if (connectivity.getNetworkCapabilities(connectivity.activeNetwork)?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true) changed(Change.BELOW_VPN)
        }
    }

    fun start() {
        val main = Handler(Looper.getMainLooper())
        connectivity.registerDefaultNetworkCallback(own, main)
        val request = NetworkRequest.Builder().addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN).build()
        connectivity.registerNetworkCallback(request, physical, main)
    }

    fun stop() {
        connectivity.unregisterNetworkCallback(own)
        connectivity.unregisterNetworkCallback(physical)
    }
}
