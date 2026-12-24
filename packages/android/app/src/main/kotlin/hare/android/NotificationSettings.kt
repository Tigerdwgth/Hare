package hare.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationManager
import android.content.ActivityNotFoundException
import android.content.Intent
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts.RequestPermission
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.net.toUri
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.launch
import java.io.IOException

/** What the notification screen shows of the phone's own settings, and what its buttons do. */
class NotificationSettings(private val activity: ComponentActivity) {
    private val app get() = activity.application as HareApp

    /** The phone lets Hare show notifications. */
    var allowed: Boolean by mutableStateOf(true)
        private set

    /** The phone does not cut Hare off to save power. */
    var unrestricted: Boolean by mutableStateOf(true)
        private set

    val vendor: Vendor? = Vendor.of(Build.MANUFACTURER)

    /** How the last test of each server went. */
    val tests = mutableStateMapOf<String, RelayClient.TestResult>()

    private var asking: Server? = null
    private val permission = activity.registerForActivityResult(RequestPermission()) { granted ->
        refresh()
        if (granted) asking?.let { store(it, on = true) }
        asking = null
    }

    /** The user changes these outside the app, so they are read again whenever the app comes back. */
    fun refresh() {
        allowed = activity.getSystemService(NotificationManager::class.java).areNotificationsEnabled()
        unrestricted = activity.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(activity.packageName)
    }

    fun turn(server: Server, on: Boolean) {
        if (on && !allowed && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            asking = server
            permission.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else {
            store(server, on)
        }
    }

    /** The service follows the stored setting; [MainActivity] starts it when it is the first server. */
    private fun store(server: Server, on: Boolean) {
        tests -= server.id
        app.scope.launch { app.servers.notify(server.id, on) }
    }

    fun test(server: Server) {
        tests -= server.id
        activity.lifecycleScope.launch {
            val ticket = app.tickets.read(server.id)
            tests[server.id] = if (ticket == null) RelayClient.TestResult.SIGNED_OUT else try {
                app.relay.sendTest(server.current, ticket)
            } catch (noAnswer: IOException) {
                RelayClient.TestResult.FAILED
            }
        }
    }

    fun openNotificationSettings() = openSystem(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName))

    fun openAppInfo() = openSystem(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, "package:${activity.packageName}".toUri()))

    // Google Play restricts this request to apps that cannot work without it. This one is not on Play, and it is such an app.
    @SuppressLint("BatteryLife")
    fun askForNoRestriction() = openSystem(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, "package:${activity.packageName}".toUri()))

    private fun openSystem(settings: Intent) = try {
        activity.startActivity(settings)
    } catch (missing: ActivityNotFoundException) {
        Toast.makeText(activity, R.string.no_such_settings, Toast.LENGTH_LONG).show()
    }
}
