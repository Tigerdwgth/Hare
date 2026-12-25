package hare.android

import androidx.annotation.StringRes

/** Phones whose system stops apps in the background by rules of its own, each with its own setting against that. */
enum class Vendor(@param:StringRes val hint: Int, private vararg val makers: String) {
    XIAOMI(R.string.vendor_xiaomi, "xiaomi", "redmi", "poco", "blackshark"),
    HUAWEI(R.string.vendor_huawei, "huawei", "honor"),
    OPPO(R.string.vendor_oppo, "oppo", "realme", "oneplus"),
    VIVO(R.string.vendor_vivo, "vivo", "iqoo"),
    SAMSUNG(R.string.vendor_samsung, "samsung"),
    MEIZU(R.string.vendor_meizu, "meizu");

    companion object {
        /** @param maker `Build.MANUFACTURER` */
        fun of(maker: String): Vendor? = entries.find { vendor -> vendor.makers.any { it.equals(maker, ignoreCase = true) } }
    }
}
