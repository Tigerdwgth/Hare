package hare.android

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.widget.Toast
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.net.toUri

/** Opens a link in a browser tab over the app, or in the mail or phone app. */
fun Activity.openLink(address: String) {
    val uri = address.toUri()
    try {
        if (uri.scheme == "http" || uri.scheme == "https") {
            CustomTabsIntent.Builder().build().launchUrl(this, uri)
        } else {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
        }
    } catch (nothingOpensIt: ActivityNotFoundException) {
        Toast.makeText(this, R.string.nothing_opens_link, Toast.LENGTH_LONG).show()
    }
}
