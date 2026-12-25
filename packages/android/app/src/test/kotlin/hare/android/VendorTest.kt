package hare.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class VendorTest {
    @Test
    fun theMakerDecidesWhichHintIsShown() {
        assertEquals(Vendor.XIAOMI, Vendor.of("Xiaomi"))
        assertEquals(Vendor.HUAWEI, Vendor.of("HONOR"))
        assertEquals(Vendor.OPPO, Vendor.of("OnePlus"))
        assertEquals(Vendor.VIVO, Vendor.of("vivo"))
        assertEquals(Vendor.SAMSUNG, Vendor.of("samsung"))
        assertNull(Vendor.of("Google"))
    }
}
