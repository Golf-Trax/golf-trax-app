package app.golftrax.watch

import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.api.CommonStatusCodes
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class RetryTest {
    private val queue = ArrayDeque<Pair<Long, () -> Unit>>()
    private val later = { ms: Long, task: () -> Unit -> queue.addLast(ms to task) }

    /** Runs everything queued and returns the pauses asked for. */
    private fun run(): List<Long> = buildList {
        while (queue.isNotEmpty()) queue.removeFirst().let { (ms, task) -> add(ms); task() }
    }

    @Test
    fun `a failing read is repeated a few times and then left for the next resume`() {
        var tries = 0
        val reader = Persistent(later) { tries++; error("no") }
        reader.start()
        assertEquals(listOf(0L, 2_000L, 10_000L, 60_000L), run())
        assertEquals(4, tries)
        reader.start()
        run()
        assertEquals(8, tries)
    }

    @Test
    fun `it stops at the first success`() {
        var tries = 0
        Persistent(later) { if (++tries < 3) error("no") }.start()
        assertEquals(listOf(0L, 2_000L, 10_000L), run())
    }

    @Test
    fun `asking again replaces a waiting retry rather than adding one`() {
        var tries = 0
        val reader = Persistent(later) { tries++; error("no") }
        reader.start()
        queue.removeFirst().second()
        reader.start()
        run()
        assertEquals(1 + 4, tries)
    }

    @Test
    fun `a message does not count as sent while Play services is updating`() {
        assertTrue(canHaveWatch(ConnectionResult.SUCCESS))
        assertFalse(canHaveWatch(ConnectionResult.SERVICE_MISSING))
        assertThrows(TemporarilyUnavailable::class.java) { canHaveWatch(ConnectionResult.SERVICE_UPDATING) }
    }

    @Test
    fun `a dropped connection is not mistaken for a tablet without watch support`() {
        assertTrue(hasNoWatchSupport(CommonStatusCodes.API_NOT_CONNECTED, ConnectionResult.API_UNAVAILABLE))
        assertFalse(hasNoWatchSupport(CommonStatusCodes.API_NOT_CONNECTED, ConnectionResult.SERVICE_UPDATING))
        assertFalse(hasNoWatchSupport(CommonStatusCodes.API_NOT_CONNECTED, null))
        assertFalse(hasNoWatchSupport(CommonStatusCodes.TIMEOUT, null))
    }
}
