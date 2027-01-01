package app.golftrax.watch

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class WatchInboxTest {
    @get:Rule
    val temp = TemporaryFolder()

    private var clock = 1_000L
    private fun inbox() = WatchInbox(temp.root) { clock }

    @Test
    fun `hands messages back oldest first after a restart, even if the clock went back`() {
        inbox().add("first")
        clock = 5
        inbox().add("second")
        clock = 2_000
        inbox().add("third")
        assertEquals(listOf("first", "second", "third"), inbox().pending().map { it.text })
    }

    @Test
    fun `keeps a message until it is done`() {
        val a = inbox().add("a")!!
        val b = inbox().add("b")!!
        assertEquals(listOf(a, b), inbox().pending())
        inbox().done(listOf(a.id, "never existed"))
        assertEquals(listOf(b), inbox().pending())
    }

    @Test
    fun `stores a repeated message once while it waits`() {
        val a = inbox().add("a")!!
        assertNull(inbox().add("a"))
        inbox().done(listOf(a.id))
        val again = inbox().add("a")!!
        assertNotEquals("a late done must not delete a newer message", a.id, again.id)
    }
}
