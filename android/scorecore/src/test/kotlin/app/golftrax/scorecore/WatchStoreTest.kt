package app.golftrax.scorecore

import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlin.random.Random
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

private const val HOUR = 3_600_000L
private const val DAY = 24 * HOUR

private class Crash : Error("simulated crash")

class WatchStoreTest {
    private val base = Files.createTempDirectory("store").toFile()
    private val dir = File(base, "a")
    private val journal = File(dir, "journal")

    @AfterTest
    fun clean() {
        base.deleteRecursively()
    }

    private fun seed(id: String) = RoundSeed(
        id, "c1", "Vector “Links” Ⅱ", "Vector", "female", "White", "18", "2026-06-01T12:00:00.000Z",
        (1..18).map { SeedHole(it, 4.0, it.toDouble(), 400.0) },
    )

    private fun phone(
        vararg rounds: LinkRound,
        active: String? = rounds.firstOrNull()?.seed?.id,
        gone: List<String> = emptyList(),
        sentAt: Double = 5.0,
    ) = Json.write(PhoneMessage("p-00000001", sentAt, active, rounds.toList(), gone).toJson())

    private fun tap(score: Int?, putts: Int?) = mapOf(ScoreField.SCORE to score, ScoreField.PUTTS to putts)

    private fun open(
        compactAbove: Long = 1 shl 20,
        syncDir: (File) -> Unit = Journal::syncDirectory,
        step: (String) -> Unit = {},
    ) = WatchStore(dir, syncDir, compactAbove, step)

    private fun ops(s: WatchStore, round: String = "r1") = s.round(round)?.ops.orEmpty()

    /** Exactly what a phone publishes once it has stored everything in `s`. */
    private fun heardBy(s: WatchStore) =
        phone(*(parseMessage(s.publish(9)) as WatchMessage).rounds.toTypedArray())

    /** A few taps, with the journal length at which each was acknowledged. */
    private fun played(taps: Int = 12): List<Pair<Int, List<ScoreOp>>> {
        val acked = ArrayList<Pair<Int, List<ScoreOp>>>()
        open().use { s ->
            s.receive(phone(LinkRound(seed("r1"), emptyList())))
            acked += journal.length().toInt() to emptyList()
            for (i in 1..taps) {
                s.enter("r1", 1 + i % 5, tap(3 + i % 4, i % 3), 1000L * i)
                acked += journal.length().toInt() to ops(s)
            }
        }
        return acked
    }

    @Test
    fun everyAcknowledgedTapSurvivesACutAtEveryByte() {
        val acked = played()
        val whole = journal.readBytes()
        for (cut in 0..whole.size) {
            journal.writeBytes(whole.copyOf(cut))
            val want = acked.lastOrNull { it.first <= cut }?.second
            open().use { s ->
                val got = ops(s)
                if (want != null) {
                    // Nothing acknowledged is missing; at most the tap being written is extra, whole.
                    assertEquals(want, got.take(want.size), "cut at $cut")
                    assertTrue(acked.any { it.second == got }, "part of a tap at $cut")
                    // And the next tap is not spoiled by what the cut left behind.
                    s.enter("r1", 18, tap(7, 2), 99_000)
                }
            }
            if (want != null) {
                open().use { assertEquals(7, winnerOf(ops(it), 18, ScoreField.SCORE), "after cut at $cut") }
            }
        }
    }

    @Test
    fun aTailOfGarbageIsCutOffBeforeTheNextTap() {
        val last = played().last().second
        val good = journal.readBytes()
        for (tail in listOf(ByteArray(5000), "\n[{\"k\":\"ops\"".toByteArray(), Random(1).nextBytes(300))) {
            journal.writeBytes(good + tail)
            open().use {
                assertEquals(last, ops(it))
                it.enter("r1", 18, tap(7, 2), 99_000)
            }
            open().use { assertEquals(last.size + 2, ops(it).size) }
        }
    }

    @Test
    fun aDamagedByteCostsAtMostItsOwnTap() {
        val all = played().last().second
        val good = journal.readBytes()
        val message = phone(LinkRound(seed("r1"), emptyList()))
        for (at in good.indices) {
            val bad = good.copyOf()
            bad[at] = if (bad[at] == '\n'.code.toByte()) 'x'.code.toByte() else '\n'.code.toByte()
            journal.writeBytes(bad)
            open().use { s ->
                // If it was the seed that was lost, the phone brings it again and the scores are there.
                if (s.round("r1") == null) s.receive(message)
                assertTrue(all.size - ops(s).size in 0..2, "byte $at lost ${all.size - ops(s).size} ops")
                s.enter("r1", 18, tap(7, 2), 99_000)
                assertEquals(7, winnerOf(ops(s), 18, ScoreField.SCORE))
            }
        }
    }

    @Test
    fun aCrashAtAnyStepOfAnythingLosesNoAcknowledgedTap() {
        // Compacts about every other tap, so all of those steps are hit too.
        val seen = HashSet<String>()
        for (crashAt in 1..400) {
            dir.deleteRecursively()
            var steps = 0
            var acked = emptyList<ScoreOp>()
            var store: WatchStore? = null
            try {
                store = open(compactAbove = 1500, step = {
                    if (++steps == crashAt) {
                        seen += it
                        throw Crash()
                    }
                })
                store.receive(phone(LinkRound(seed("r1"), emptyList())))
                for (i in 1..12) {
                    store.enter("r1", i, tap(4, 2), 1000L * i)
                    acked = ops(store)
                }
            } catch (_: Crash) {
            }
            store?.close()
            open(compactAbove = 1500).use { s ->
                assertEquals(acked, ops(s).take(acked.size), "crash at step $crashAt")
                assertTrue(ops(s).size - acked.size in listOf(0, 2), "part of a tap at step $crashAt")
            }
            assertFalse(File(dir, "journal.tmp").exists())
        }
        assertEquals(
            setOf("sync-dir", "append", "force", "rewrite", "rewrite-force", "rename", "rename-sync"),
            seen,
        )
    }

    @Test
    fun aFailedWriteIsNotConfirmedAndDoesNotPoisonTheNext() {
        for (failing in listOf("append", "force")) {
            dir.deleteRecursively()
            var fail = false
            open(step = { if (fail && it == failing) throw IOException("disk full") }).use { s ->
                s.receive(phone(LinkRound(seed("r1"), emptyList())))
                s.enter("r1", 1, tap(4, 2), 1)
                fail = true
                assertFailsWith<IOException> { s.enter("r1", 2, tap(5, 2), 2) }
                assertEquals(2, ops(s).size)
                fail = false
                s.enter("r1", 2, tap(6, 2), 3)
            }
            open().use {
                assertEquals(4, ops(it).size)
                assertEquals(6, winnerOf(ops(it), 2, ScoreField.SCORE))
            }
        }
    }

    @Test
    fun noTapIsConfirmedWhileARenameMightStillBeUndone() {
        var fail = false
        val sync = { d: File -> if (fail) throw IOException("io") else Journal.syncDirectory(d) }
        open(compactAbove = 1, syncDir = sync).use { s ->
            s.receive(phone(LinkRound(seed("r1"), emptyList())))
            fail = true
            // Compaction's own sync fails after the tap is safe in the old file...
            repeat(40) {
                try {
                    s.enter("r1", 1 + it % 18, tap(3 + it % 7, 2), 1000L + it)
                } catch (_: IOException) {
                }
            }
            assertFailsWith<IOException> { s.enter("r1", 3, tap(20, 2), 9_999) }
            fail = false
            s.enter("r1", 3, tap(20, 2), 10_000)
        }
        open().use { assertEquals(20, winnerOf(ops(it), 3, ScoreField.SCORE)) }
    }

    @Test
    fun compactionKeepsEverythingAndShrinks() {
        val (before, device) = open().use { s ->
            s.receive(phone(LinkRound(seed("r0"), emptyList()), LinkRound(seed("r1"), emptyList())))
            s.enter("r0", 1, tap(4, 2), 1)
            repeat(30) { s.enter("r1", 1 + it % 18, tap(3 + it % 5, 1), 2L + it) }
            s.receive(phone(LinkRound(seed("r1"), emptyList()), gone = listOf("r0")))
            s.receive("""{"v":2,"kind":"phone"}""")
            s.rounds to s.device
        }
        val size = journal.length()
        open(compactAbove = 1).use { s ->
            s.enter("r1", 18, tap(9, 3), 5000)
            assertTrue(journal.length() < size)
            assertEquals(device, s.device)
        }
        open().use { s ->
            assertEquals(device, s.device)
            assertEquals("r1", s.phone?.active)
            assertEquals(before.single().ops, ops(s).dropLast(2))
            assertEquals(listOf("r1"), s.rounds.map { it.seed.id })
            assertTrue("\"v\\\":2" in journal.readText())
        }
    }

    @Test
    fun letsGoOfARoundOnlyWhenThePhoneHasItAllOrDeletedIt() = open().use { s ->
        s.receive(phone(LinkRound(seed("r1"), emptyList()), LinkRound(seed("r2"), emptyList())))
        s.enter("r1", 1, tap(4, 2), 1)
        val early = s.rounds.map { LinkRound(it.seed, it.ops) }.toTypedArray()
        s.finish("r1", 2)
        s.receive(phone(*early, active = "r2"))
        assertNotNull(s.round("r1"), "the phone lacks the finish")
        s.receive(phone(active = "r2"))
        assertNotNull(s.round("r1"), "the phone does not mention it")
        s.enter("r1", 2, tap(5, 2), 3)
        s.receive(phone(*s.rounds.map { LinkRound(it.seed, it.ops) }.toTypedArray(), active = "r2"))
        assertNull(s.round("r1"))
        s.receive(heardBy(s))
        assertNotNull(s.round("r2"), "unfinished rounds stay")
        s.receive(phone(gone = listOf("r2")))
        assertEquals(emptyList(), s.rounds)
    }

    @Test
    fun aFinishedRoundStaysToBeSeenUntilAnotherIsActive() {
        fun full(s: WatchStore, active: String?) = phone(*s.rounds.map { LinkRound(it.seed, it.ops) }.toTypedArray(), active = active)
        open(compactAbove = 1).use { s ->
            s.receive(phone(LinkRound(seed("r1"), emptyList())))
            s.enter("r1", 1, tap(4, 2), 1)
            // The phone finishes it: the watch hears `done` and sees that the phone has it all.
            val done = ScoreOp("00000000000000dd", "r1", 0, ScoreField.DONE, 1, 9, "p-00000001", emptyList())
            s.receive(phone(LinkRound(seed("r1"), ops(s) + done), active = null))
            assertTrue(isDone(ops(s)))
            assertEquals(true, s.round("r1")?.onPhone)
        }
        open().use { s ->
            assertEquals(true, s.round("r1")?.onPhone, "after a restart")
            assertFalse(s.receive(full(s, null)), "a repeat writes nothing")
            // A late correction is news to the phone, so the round may not go yet.
            s.enter("r1", 1, tap(5, 2), 20)
            assertEquals(false, s.round("r1")?.onPhone)
            s.receive(phone(LinkRound(seed("r2"), emptyList())))
            assertNotNull(s.round("r1"))
            s.receive(full(s, null))
            assertEquals(true, s.round("r1")?.onPhone)
            // Days later the phone no longer lists it, and starts another.
            val later = 8.0 * DAY
            s.receive(phone(active = null, sentAt = later))
            assertNotNull(s.round("r1"))
            s.receive(phone(LinkRound(seed("r3"), emptyList()), sentAt = later))
            assertNull(s.round("r1"))
        }
    }

    @Test
    fun aNewPhoneHasToShowItHasTheRoundToo() = open().use { s ->
        s.receive(phone(LinkRound(seed("r1"), emptyList())))
        s.finish("r1", 1)
        s.receive(heardBy(s))
        assertEquals(true, s.round("r1")?.onPhone)
        s.receive("""{"v":1,"kind":"phone","device":"p-00000002","active":"r5","rounds":[]}""")
        assertEquals(false, s.round("r1")?.onPhone)
    }

    @Test
    fun silenceWithinAWeekOfFinishingMeansThePhoneLostTheRound() {
        for ((age, kept) in listOf(1L to false, 7 * DAY to false, 7 * DAY + 1 to true)) {
            dir.deleteRecursively()
            open().use { s ->
                s.receive(phone(LinkRound(seed("r1"), emptyList())))
                s.finish("r1", 1000)
                s.receive(heardBy(s))
                assertEquals(true, s.round("r1")?.onPhone)
                s.receive(phone(active = null, sentAt = 1000.0 + age))
                assertEquals(kept, s.round("r1")?.onPhone, "silent after $age ms")
                // And so another round starting may take it away only if the phone has it.
                s.receive(phone(LinkRound(seed("r2"), emptyList()), sentAt = 1000.0 + age))
                assertEquals(kept, s.round("r1") == null)
            }
        }
    }

    @Test
    fun knowsWhatThePhoneLacks() = open().use { s ->
        assertNull(s.lacking)
        val empty = LinkRound(seed("r1"), emptyList())
        s.receive(phone(empty))
        assertEquals(emptySet(), s.lacking)
        val tap = s.enter("r1", 1, tap(4, 2), 1).map { it.id }.toSet()
        assertFalse(s.receive(phone(empty)), "nothing to store, but still something to answer")
        assertEquals(tap, s.lacking)
        s.receive(heardBy(s))
        assertEquals(emptySet(), s.lacking)
        // Old drafts leave the phone's list too, so not being listed says nothing...
        s.receive(phone(active = "r1"))
        assertEquals(emptySet(), s.lacking)
        // ...but a round finished this week should be there.
        val done = s.finish("r1", 2).map { it.id }.toSet()
        s.receive(phone(active = "r1"))
        assertEquals(tap + done, s.lacking)
        s.receive(phone(active = "r1", sentAt = 8.0 * DAY))
        assertEquals(emptySet(), s.lacking)
    }

    @Test
    fun anOlderMessageArrivingLateDoesNotBringBackItsRound() = open().use { s ->
        val both = arrayOf(LinkRound(seed("r1"), emptyList()), LinkRound(seed("r2"), emptyList()))
        s.receive(phone(*both, active = "r1", sentAt = 10.0 * HOUR))
        s.receive(phone(*both, active = "r2", sentAt = 11.0 * HOUR))
        s.receive(phone(*both, active = "r1", sentAt = 10.5 * HOUR))
        assertEquals("r2", s.phone?.active)
        s.receive(phone(*both, active = null, sentAt = 10.0 * HOUR))
        assertEquals("r2", s.phone?.active, "nor its having none")
        s.receive(phone(*both, active = "r1", sentAt = 11.0 * HOUR))
        assertEquals("r1", s.phone?.active, "the same time is not older")
        // More than an hour back is the phone's clock put right, not a late message.
        s.receive(phone(*both, active = "r2", sentAt = 10.0 * HOUR - 1))
        assertEquals("r2", s.phone?.active)
        s.receive(phone(*both, active = "r1", sentAt = 10.0 * HOUR - 1))
        assertEquals("r1", s.phone?.active, "and that time is the one to compare with now")
    }

    @Test
    fun aRoundNotSeenBeforeIsActiveWhateverTheClockSays() {
        open().use { s ->
            s.receive(phone(LinkRound(seed("r1"), emptyList()), sentAt = 10.0 * HOUR))
            s.receive(phone(LinkRound(seed("r2"), emptyList()), sentAt = 10.0 * HOUR - 5))
            assertEquals("r2", s.phone?.active)
        }
        open().use { s ->
            assertEquals("r2", s.phone?.active)
            s.receive(phone(LinkRound(seed("r1"), emptyList()), sentAt = 10.0 * HOUR - 6))
            assertEquals("r2", s.phone?.active, "the time survives a restart")
        }
    }

    @Test
    fun aFinishedRoundTheWatchNeverHeldIsNotTakenUp() = open().use { s ->
        val done = ScoreOp("00000000000000dd", "r1", 0, ScoreField.DONE, 1, 9, "p-00000001", emptyList())
        s.receive(phone(LinkRound(seed("r1"), listOf(done)), active = null))
        assertNull(s.round("r1"))
    }

    @Test
    fun repeatsWriteNothing() = open().use { s ->
        val m = phone(LinkRound(seed("r1"), emptyList()))
        assertTrue(s.receive(m))
        s.enter("r1", 1, tap(4, 2), 1)
        val size = journal.length()
        assertFalse(s.receive(m))
        assertFalse(s.receive("junk"))
        assertEquals(emptyList(), s.enter("r1", 1, tap(4, 2), 2))
        assertEquals(size, journal.length())
    }

    @Test
    fun refusesAnEntryThatCouldNotBeSentAndWritesNoneOfIt() = open().use { s ->
        s.receive(phone(LinkRound(seed("r1"), emptyList())))
        for (bad in listOf(tap(0, 2), tap(31, 2), tap(4, 21))) {
            assertFailsWith<IllegalArgumentException> { s.enter("r1", 1, bad, 1) }
        }
        assertFailsWith<IllegalArgumentException> { s.enter("r1", 19, tap(4, 2), 1) }
        assertFailsWith<IllegalArgumentException> { s.enter("nope", 1, tap(4, 2), 1) }
        assertEquals(emptyList(), ops(s))
    }

    @Test
    fun hasOneOwnerAndTakesManyThreads() {
        open().use { s ->
            assertFailsWith<IOException> { open() }
            s.receive(phone(LinkRound(seed("r1"), emptyList())))
            (1..18).map { h -> thread { repeat(5) { s.enter("r1", h, tap(3 + it, 1), 1L) } } }.forEach { it.join() }
        }
        open().use { s ->
            assertEquals(18 * 6, ops(s).size)
            assertEquals(18 * 6, ops(s).map { it.id }.toSet().size)
            for (h in 1..18) assertEquals(7, winnerOf(ops(s), h, ScoreField.SCORE))
        }
    }

    @Test
    fun installsDoNotShareADeviceId() {
        val one = open().use { it.device }
        val two = WatchStore(File(base, "b")).use { it.device }
        assertTrue(Regex("w-[0-9a-f]{8}").matches(one))
        assertNotEquals(one, two)
    }

    /** The CLI in docs/MOBILE.md §8, killed with SIGKILL again and again. */
    @Test
    fun killingTheProcessLosesNothingItRepliedTo() {
        var score = 0
        var sent = 0
        var acked = 0
        val random = Random(7)
        for (life in 0..8) {
            val process = ProcessBuilder(
                File(System.getProperty("java.home"), "bin/java").path,
                "-cp", System.getProperty("java.class.path"),
                "app.golftrax.scorecore.CliKt", "--dir", dir.path,
            ).redirectError(ProcessBuilder.Redirect.DISCARD).start()
            val replies = process.inputStream.bufferedReader()
            val commands = process.outputStream.bufferedWriter()
            fun send(vararg c: Pair<String, Any?>) {
                commands.write(Json.write(mapOf(*c)) + "\n")
                commands.flush()
            }
            fun ask(vararg c: Pair<String, Any?>): Map<*, *> {
                send(*c)
                return Json.parse(assertNotNull(replies.readLine())) as Map<*, *>
            }
            if (life == 0) {
                assertEquals(true, ask("cmd" to "receive", "message" to phone(LinkRound(seed("r1"), emptyList())))["ok"])
            } else {
                val holes = ask("cmd" to "card", "round" to "r1")["holes"] as List<*>
                score = ((holes[0] as Map<*, *>)["score"] as Double).toInt()
                assertTrue(score == acked || score == sent, "had $acked, asked for $sent, found $score")
            }
            repeat(random.nextInt(1, 6)) {
                acked = score % 30 + 1
                assertEquals(mapOf("ok" to true), ask("cmd" to "enter", "round" to "r1", "hole" to 1, "score" to acked, "now" to 5))
                score = acked
            }
            sent = score % 30 + 1
            send("cmd" to "enter", "round" to "r1", "hole" to 1, "score" to sent, "now" to 5)
            process.destroyForcibly()
            assertTrue(process.waitFor(10, TimeUnit.SECONDS))
        }
    }
}
