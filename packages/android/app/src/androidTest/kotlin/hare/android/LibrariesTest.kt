package hare.android

import android.content.Intent
import androidx.browser.customtabs.CustomTabsIntent
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleService
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import com.journeyapps.barcodescanner.BarcodeEncoder
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

/** The pinned libraries that no screen uses yet, called on a device so that a version that does not fit shows up here. */
@RunWith(AndroidJUnit4::class)
class LibrariesTest {
    @Test
    fun aServerAddressSurvivesAQrCode() {
        val image = BarcodeEncoder().encodeBitmap(ADDRESS, BarcodeFormat.QR_CODE, 300, 300)
        val pixels = IntArray(image.width * image.height).also { image.getPixels(it, 0, image.width, 0, 0, image.width, image.height) }
        val source = RGBLuminanceSource(image.width, image.height, pixels)
        assertEquals(ADDRESS, QRCodeReader().decode(BinaryBitmap(HybridBinarizer(source))).text)
    }

    @Test
    fun customTabsAndLifecycleServiceFitThisBuild() {
        assertEquals(Intent.ACTION_VIEW, CustomTabsIntent.Builder().build().intent.action)
        var state: Lifecycle.State? = null
        InstrumentationRegistry.getInstrumentation().runOnMainSync { state = LifecycleService().lifecycle.currentState }
        assertEquals(Lifecycle.State.INITIALIZED, state)
    }

    private companion object {
        const val ADDRESS = "https://hare.example.com/m"
    }
}
