package app.golftrax.wear

import app.golftrax.scorecore.HeldRound
import app.golftrax.scorecore.OpContext
import app.golftrax.scorecore.RoundSeed
import app.golftrax.scorecore.ScoreEntry
import app.golftrax.scorecore.ScoreField.FAIRWAY
import app.golftrax.scorecore.ScoreField.PUTTS
import app.golftrax.scorecore.ScoreField.SCORE
import app.golftrax.scorecore.ScoreOp
import app.golftrax.scorecore.SeedHole
import app.golftrax.scorecore.enterScore
import app.golftrax.scorecore.finishRound
import app.golftrax.scorecore.mergeOps
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HoleLogicTest {
    private val pars = listOf(4, 3, 5, 4, 4, 3, 5, 4, 4)
    private val seed = RoundSeed(
        "r1", "c1", "Links", "Club", "male", "White", "front9", "2026-06-01",
        pars.mapIndexed { i, par -> SeedHole(i + 1, par.toDouble(), i + 1.0, par * 100.0) },
    )
    private var ids = 0

    private fun ctx(device: String, now: Long) =
        OpContext(device, now) { (++ids).toString(16).padStart(16, '0') }

    private fun List<ScoreOp>.enter(hole: Int, entry: ScoreEntry, now: Long = 1, device: String = "w-00000001") =
        this + enterScore(this, "r1", hole, entry, ctx(device, now))

    private fun card(ops: List<ScoreOp>) = cardOf(HeldRound(seed, ops))

    private fun now(ops: List<ScoreOp>, active: String? = "r1") = Snapshot(active, listOf(card(ops)))

    @Test
    fun gridStartsAtParAndReachesBirdieWithOneStep() {
        assertEquals(4, firstTop(4, null))
        assertEquals(3, moveTop(4, 4, -1))
        assertEquals(2, moveTop(4, 4, -9))
        assertEquals(6, moveTop(4, 4, 9))
        assertEquals(2..8, gridScores(4))
        assertEquals(1..7, gridScores(3))
        // A hole already scored opens on its score.
        assertEquals(2, firstTop(4, 3))
        assertEquals(6, firstTop(4, 8))
        assertEquals(4, firstTop(4, 6))
        for (par in 3..5) for (score in gridScores(par)) {
            assertTrue(score in firstTop(par, score) until firstTop(par, score) + VISIBLE_SCORES)
        }
    }

    @Test
    fun aTouchIsATapAFlickAScrollOrNothing() {
        fun touch(dx: Float, dy: Float) = touchOf(dx, dy, still = 10f, flick = 20f, row = 48f)
        assertEquals(Touch.Tap, touch(3f, -6f))
        assertEquals(Touch.Flick(right = true), touch(40f, 10f))
        assertEquals(Touch.Flick(right = false), touch(-25f, 0f))
        assertEquals(Touch.Scroll(1), touch(5f, -30f))
        assertEquals(Touch.Scroll(-3), touch(5f, 140f))
        assertEquals(Touch.Nothing, touch(15f, 0f))
        assertEquals(Touch.Nothing, touch(30f, 30f))
    }

    @Test
    fun eachTouchRecordsExactlyWhatItSays() {
        assertEquals(mapOf(SCORE to 5, PUTTS to 2), entryFor(4, 5, 2, Touch.Tap))
        assertEquals(mapOf(SCORE to 5, PUTTS to 2, FAIRWAY to 1), entryFor(4, 5, 2, Touch.Flick(true)))
        assertEquals(mapOf(SCORE to 5, PUTTS to 2, FAIRWAY to 0), entryFor(5, 5, 2, Touch.Flick(false)))
        assertNull("no fairway on a par 3", entryFor(3, 3, 2, Touch.Flick(true)))
        assertNull("2 putts cannot make a 2", entryFor(3, 2, 2, Touch.Tap))
        assertNull(entryFor(4, 5, 2, Touch.Scroll(1)))
        assertNull(entryFor(4, 5, 2, Touch.Nothing))
    }

    @Test
    fun crownMovesARowPerClickAndForgetsWhenReversed() {
        val crown = CrownRows(100f)
        assertEquals(listOf(0, 0, 1), listOf(40f, 40f, 40f).map(crown::turn))
        assertEquals(1, crown.turn(130f))
        assertEquals(listOf(0, 0, -1), listOf(90f, -60f, -60f).map(crown::turn))
    }

    @Test
    fun wordsMatchTheHarness() {
        assertEquals("5, 2 putts, fairway missed", describe(5, 2, 0))
        assertEquals("4, 1 putt, fairway hit", describe(4, 1, 1))
        assertEquals("3, 2 putts", describe(3, 2, null))
        assertEquals("no score", describe(null, null, null))
        assertEquals("7 P5 500y", holeLine(card(emptyList()).hole(7)))
        assertEquals("Hole 7, par 5, 500 yards, total 3 over", holeSpoken(card(emptyList()).hole(7), 3))
        assertEquals(listOf("E", "+2", "-1"), listOf(0, 2, -1).map(::toParText))
    }

    @Test
    fun aConflictNamesBothDevicesAndChoosingSettlesIt() {
        val watch = emptyList<ScoreOp>().enter(7, mapOf(SCORE to 5), now = 2)
        val phone = emptyList<ScoreOp>().enter(7, mapOf(SCORE to 4), now = 1, device = "p-00000001")
        val both = mergeOps(watch, phone)
        val conflict = card(both).hole(7).conflicts.single()
        assertEquals("Watch 5 / Phone 4", conflictText(conflict))
        assertEquals(listOf("Watch 5" to 5, "Phone 4" to 4), choices(conflict))
        assertEquals(emptyList<Any>(), card(both.enter(7, mapOf(SCORE to 4), 3)).hole(7).conflicts)
    }

    @Test
    fun aWholeRoundIsOneTouchPerHoleAndOneToFinish() {
        var ops = emptyList<ScoreOp>()
        var ui = reduce(UiState(), now(ops))
        var touches = 0
        while (ui.screen == Screen.HOLE) {
            val hole = ui.card!!.hole(ui.hole)
            val touch = if (fairwayApplies(hole.par)) Touch.Flick(true) else Touch.Tap
            ops = ops.enter(hole.number, entryFor(hole.par, firstTop(hole.par, null) + 1, 2, touch)!!, 10L + touches++)
            ui = moveOn(reduce(ui, now(ops)), hole.number)
        }
        assertEquals(Screen.HOLES, ui.screen)
        assertEquals(emptyList<Int>(), ui.card!!.missing)
        assertEquals(9, ui.card!!.toPar)
        ops = ops + finishRound(ops, "r1", ctx("w-00000001", 99))
        ui = reduce(ui, now(ops))
        assertEquals(Screen.FINISHED, ui.screen)
        assertEquals(9, touches)
    }

    @Test
    fun goesOnFromTheNewestEntryThenBackToSkippedHoles() {
        val some = emptyList<ScoreOp>().enter(4, mapOf(SCORE to 4), 5).enter(8, mapOf(SCORE to 4), 6)
        assertEquals(9, startHole(card(some)))
        assertEquals(1, nextHole(card(some), 9))
        assertEquals(5, nextHole(card(some), 4))
        // Putts only: that hole is not finished with.
        assertEquals(2, startHole(card(emptyList<ScoreOp>().enter(2, mapOf(PUTTS to 1)))))
    }

    @Test
    fun undoPutsBackWhatWasThere() {
        val before = emptyList<ScoreOp>().enter(1, mapOf(SCORE to 6, PUTTS to 3), 1)
        val entry = mapOf(SCORE to 5, PUTTS to 2, FAIRWAY to 1)
        val after = before.enter(1, entry, 2)
        val undone = after.enter(1, undoOf(card(before).hole(1), entry), 3)
        assertEquals(card(before).hole(1), card(undone).hole(1))
    }

    @Test
    fun followsThePhoneOnlyWhileWaitingOnTheSameHole() {
        val ui = reduce(UiState(), now(emptyList()))
        val scored = emptyList<ScoreOp>().enter(1, mapOf(SCORE to 4), 1, "p-00000001")
        assertEquals(2, reduce(ui, now(scored)).hole)
        assertEquals(1, reduce(ui.copy(screen = Screen.OTHER), now(scored)).hole)
        // Also behind the "saved" message, or it would clear to show a scored hole.
        assertEquals(2, reduce(ui.copy(saved = Saved(9, "", emptyMap())), now(scored)).hole)
    }

    @Test
    fun theResultStaysUntilAnotherRoundIsActiveOrItIsDeleted() {
        val ops = finishRound(emptyList(), "r1", ctx("p-00000001", 1))
        val playing = reduce(UiState(), now(emptyList()))
        // The phone finishes the round and has none active.
        val finished = reduce(playing, now(ops, active = null))
        assertEquals(Screen.FINISHED, finished.screen)
        assertEquals("after a restart", Screen.FINISHED, reduce(UiState(), now(ops, active = null)).screen)
        val other = card(emptyList()).copy(id = "r2")
        val started = reduce(finished, Snapshot("r2", listOf(card(ops), other)))
        assertEquals("r2" to Screen.HOLE, started.card?.id to started.screen)
        assertEquals(Screen.WAITING, reduce(finished, Snapshot(null, emptyList())).screen)
    }

    @Test
    fun resumesWhereItWasAndKeepsAPickedRoundUntilThePhoneMovesOn() {
        assertEquals(6, reduce(UiState(resume = "r1" to 6), now(emptyList())).hole)
        assertEquals(1, reduce(UiState(resume = "r2" to 6), now(emptyList())).hole)
        val waiting = reduce(UiState(), now(emptyList(), active = null))
        assertEquals(Screen.WAITING, waiting.screen)
        assertEquals(listOf("r1"), waiting.unfinished.map { it.id })
        val picked = reduce(waiting.copy(picked = "r1"), now(emptyList(), active = null))
        assertEquals(Screen.HOLE, picked.screen)
        assertEquals(Screen.WAITING, reduce(picked, now(emptyList(), active = "r9")).screen)
    }

    @Test
    fun neverOpensOnAHoleScoredWhileTheAppWasClosed() {
        val phone = emptyList<ScoreOp>().enter(7, mapOf(SCORE to 4, PUTTS to 2), 1, "p-00000001")
        assertEquals(8, reduce(UiState(resume = "r1" to 7), now(phone)).hole)
        // Nothing left to score: the list, from which finishing is one touch.
        val all = (1..9).fold(emptyList<ScoreOp>()) { ops, h -> ops.enter(h, mapOf(SCORE to 4), h.toLong()) }
        assertEquals(Screen.HOLES, reduce(UiState(), now(all)).screen)
        assertEquals(Screen.HOLES, reduce(UiState(resume = "r1" to 9), now(all)).screen)
    }

    @Test
    fun everyScreenHasAWayBack() {
        val ui = reduce(UiState(), now(emptyList()))
        for (screen in listOf(Screen.MENU, Screen.OTHER, Screen.HOLES, Screen.CONFLICT, Screen.CONFIRM_FINISH)) {
            var at: UiState? = ui.copy(screen = screen)
            var steps = 0
            while (at != null && at.screen != Screen.HOLE && steps < 5) {
                at = backFrom(at)
                steps++
            }
            assertEquals(Screen.HOLE, at?.screen)
        }
    }
}
