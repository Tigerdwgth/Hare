package hare.android

/**
 * When Android takes a change of a notification that is up. It drops the change, and does not say so, while it reckons
 * that the app posts more than five notifications in a second. New ones it always takes, but it counts them too.
 *
 * It reckons with `weight * gap + (1 - weight) * time since the last one`, where `gap` is what came out last time and the
 * weight is 0.8 up to Android 13 and 0.7 later (RateEstimator in Android's source). The gap is never less than zero, so a
 * second after the last one it is 0.2 seconds or more, whatever came before. Times are milliseconds that go on while the
 * phone sleeps.
 */
class PostPace(start: Long) {
    /** The app may have posted some before its process ended and it was started again. */
    private var last = start

    /** Something was posted, or has just turned up in the shade. */
    fun posted(now: Long) {
        last = maxOf(last, now)
    }

    /** How long to wait before a change. */
    fun pause(now: Long): Long = (last + GAP - now).coerceAtLeast(0)

    companion object {
        /** Up to Android 13 a notification counts only up to this long after it can be seen in the shade. */
        const val COUNTS_WITHIN = 200L

        /** The second, and some more because a phone is not that exact. */
        const val GAP = 1_000L + COUNTS_WITHIN + 300L
    }
}
