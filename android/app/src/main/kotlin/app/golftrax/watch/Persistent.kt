package app.golftrax.watch

/**
 * Does [work] when asked, and again after each pause while it keeps failing. Asking
 * again starts afresh. [later] must run everything on one thread, in order.
 */
internal class Persistent(
    private val later: (delayMs: Long, () -> Unit) -> Unit,
    private val pausesMs: List<Long> = listOf(2_000, 10_000, 60_000),
    private val work: () -> Unit,
) {
    /** Counts requests, so that a retry left over from an earlier one does nothing. */
    private var request = 0

    @Synchronized
    fun start() {
        request++
        attempt(request, 0, 0)
    }

    @Synchronized
    private fun isCurrent(of: Int) = of == request

    private fun attempt(of: Int, failures: Int, delayMs: Long) {
        later(delayMs) {
            if (isCurrent(of)) {
                try {
                    work()
                } catch (_: Exception) {
                    pausesMs.getOrNull(failures)?.let { attempt(of, failures + 1, it) }
                }
            }
        }
    }
}
