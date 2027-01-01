package app.golftrax.wear

import java.io.IOException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TalkTest {
    @Test
    fun aFailedSendIsRepeatedAFewTimesAndNoMore() = runBlocking {
        val pauses = ArrayList<Long>()
        var tries = 0
        assertFalse(persist({ pauses += it }) { tries++; throw IOException("no") })
        assertEquals(listOf(2_000L, 10_000L, 60_000L), pauses)
        assertEquals(4, tries)
        pauses.clear()
        tries = 0
        assertTrue(persist({ pauses += it }) { if (++tries < 2) throw IOException("no") })
        assertEquals(listOf(2_000L), pauses)
    }

    @Test
    fun aPhoneThatLacksSomethingIsAnsweredOnceForIt() {
        val told = Told(news = "n")
        assertFalse(mustTell(told, "n", null))
        assertTrue(mustTell(told, "m", null))
        val lacks = signature(listOf("b", "a"))
        assertTrue(mustTell(told, "n", lacks))
        // The same again means it could not take them in: answering would never end.
        assertFalse(mustTell(told.copy(answered = lacks), "n", signature(listOf("a", "b"))))
        assertTrue(mustTell(told.copy(answered = lacks), "n", signature(listOf("a", "c"))))
        assertNull(signature(emptyList()))
    }
}
