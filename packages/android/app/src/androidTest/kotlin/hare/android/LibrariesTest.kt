package hare.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import com.journeyapps.barcodescanner.BarcodeEncoder
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

/** Pinned libraries that no other test reaches, called on a device so that a version that does not fit shows up here. */
@RunWith(AndroidJUnit4::class)
class LibrariesTest {
    @Test
    fun aServerAddressSurvivesAQrCode() {
        val image = BarcodeEncoder().encodeBitmap(ADDRESS, BarcodeFormat.QR_CODE, 300, 300)
        val pixels = IntArray(image.width * image.height).also { image.getPixels(it, 0, image.width, 0, 0, image.width, image.height) }
        val source = RGBLuminanceSource(image.width, image.height, pixels)
        assertEquals(ADDRESS, QRCodeReader().decode(BinaryBitmap(HybridBinarizer(source))).text)
    }

    private companion object {
        const val ADDRESS = "https://hare.example.com/m"
    }
}
