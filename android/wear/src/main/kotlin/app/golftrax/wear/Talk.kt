package app.golftrax.wear

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

/** What is known to have been handed to Play services. */
data class Told(
    /** The [Scores.news] last sent. */
    val news: String? = null,
    /** What the phone lacked when we last answered it; null when it lacked nothing. */
    val answered: String? = null,
)

/**
 * Whether the phone needs a message: there is news, or it lacks something we hold
 * and has not been answered about exactly that. One answer each, because a phone
 * that can't take the scores in would otherwise be answered for ever.
 */
fun mustTell(told: Told, news: String, lacks: String?): Boolean =
    news != told.news || (lacks != null && lacks != told.answered)

/** One short text for a set of op ids; null for none. */
fun signature(ids: Collection<String>): String? =
    if (ids.isEmpty()) null else "${ids.size} ${ids.sorted().joinToString(",").hashCode()}"

/** Long enough for Play services to restart; then the next tap or start tries again. */
private val PAUSES_MS = listOf(2_000L, 10_000L, 60_000L)

/** Do [work], again after a pause each time it fails, a few times. Returns whether it succeeded. */
suspend fun persist(
    pause: suspend (Long) -> Unit = { delay(it) },
    onFailure: (Exception) -> Unit = {},
    work: () -> Unit,
): Boolean {
    for (ms in PAUSES_MS + null) {
        try {
            work()
            return true
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            onFailure(e)
        }
        if (ms != null) pause(ms)
    }
    return false
}
