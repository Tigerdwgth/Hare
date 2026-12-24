package hare.android

import android.text.format.DateUtils
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay

/** Which servers may notify, whether that works, and what the phone has to allow for it. */
@Composable
fun NotificationsScreen(book: ServerBook, links: Map<String, Link>, records: Map<String, AlertRecord>, settings: NotificationSettings) {
    MessageScreen(stringResource(R.string.notifications_title)) {
        Text(stringResource(R.string.notifications_hint))
        if (!settings.allowed) {
            Check(R.string.notifications_blocked, R.string.notifications_open_settings, "notification-settings", warning = true, settings::openNotificationSettings)
        }
        for (server in book.servers) ServerSwitch(server, links[server.id]?.state, records[server.id]?.heardAt, settings)

        if (book.servers.any { it.watched }) {
            Text(stringResource(R.string.background_title), style = MaterialTheme.typography.titleMedium)
            if (settings.unrestricted) {
                Text(stringResource(R.string.battery_unrestricted))
            } else {
                Check(R.string.battery_restricted, R.string.battery_allow, "battery", warning = false, settings::askForNoRestriction)
            }
            settings.vendor?.let { Check(it.hint, R.string.vendor_open_app_info, "app-info", warning = false, settings::openAppInfo) }
            if (settings.allowed) Check(R.string.sounds_hint, R.string.notifications_open_settings, "notification-settings", warning = false, settings::openNotificationSettings)
        }
    }
}

@Composable
private fun Check(text: Int, action: Int, tag: String, warning: Boolean, onClick: () -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(stringResource(text), color = if (warning) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface)
        OutlinedButton(onClick = onClick, modifier = Modifier.testTag(tag)) { Text(stringResource(action)) }
    }
}

@Composable
private fun ServerSwitch(server: Server, link: LinkState?, heardAt: Long?, settings: NotificationSettings) {
    OutlinedCard(Modifier.fillMaxWidth()) {
        Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(server.name, style = MaterialTheme.typography.titleMedium)
                    server.username?.let { Text(it) }
                }
                Switch(checked = server.watched, onCheckedChange = { settings.turn(server, it) }, enabled = server.streams, modifier = Modifier.testTag("notify"))
            }
            if (!server.streams) Text(stringResource(R.string.notifications_unavailable), color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (server.watched) {
                link?.let { Text(stringResource(it.label)) }
                heardAt?.let { Text(stringResource(R.string.last_contact, ago(it)), color = MaterialTheme.colorScheme.onSurfaceVariant) }
                OutlinedButton(onClick = { settings.test(server) }, enabled = link == LinkState.CONNECTED, modifier = Modifier.testTag("notify-test")) {
                    Text(stringResource(R.string.test_send))
                }
                settings.tests[server.id]?.let { Text(stringResource(it.text)) }
            }
        }
    }
}

/** "5 minutes ago", kept up to date while it is on screen. */
@Composable
private fun ago(time: Long): String {
    val now by produceState(System.currentTimeMillis(), time) {
        while (true) {
            value = System.currentTimeMillis()
            delay(DateUtils.MINUTE_IN_MILLIS / 2)
        }
    }
    return DateUtils.getRelativeTimeSpanString(time, maxOf(now, time), DateUtils.MINUTE_IN_MILLIS).toString()
}

private val RelayClient.TestResult.text: Int
    get() = when (this) {
        RelayClient.TestResult.SENT -> R.string.test_sent
        RelayClient.TestResult.NOT_CONNECTED -> R.string.test_not_connected
        RelayClient.TestResult.SIGNED_OUT -> R.string.link_signed_out
        RelayClient.TestResult.FAILED -> R.string.test_failed
    }
