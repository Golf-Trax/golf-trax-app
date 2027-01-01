package app.golftrax.scorecore

import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** Every case in `conformance/score-vectors.json`, the agreement with TypeScript and Swift. */
class VectorsTest {
    private val vectors = Json.parse(File(System.getProperty("vectors")).readText()) as Map<*, *>
    private val seed = parseSeed(vectors["seed"])!!

    private fun cases(name: String): List<Map<*, *>> =
        (vectors[name] as List<*>).map { it as Map<*, *> }.also { assertTrue(it.isNotEmpty()) }

    /** What the other side would read, with numbers as JSON has them. */
    private fun json(v: Any?): Any? = Json.parse(Json.write(v))

    private fun ops(v: Any?) = (v as List<*>).map { parseOp(it, seed.id, seed.holeNumbers)!! }

    @Test
    fun ops() = cases("ops").forEach {
        assertEquals(it["output"], json(parseOp(it["input"], "r1", seed.holeNumbers)?.toJson()), "${it["input"]}")
    }

    @Test
    fun seeds() = cases("seeds").forEach {
        assertEquals(it["output"], json(parseSeed(it["input"])?.toJson()), "${it["input"]}")
    }

    @Test
    fun messages() = cases("messages").forEach {
        val got = when (val m = parseMessage(it["input"] as String)) {
            null -> null
            NewerMessage -> "newer"
            is PhoneMessage -> m.toJson()
            is WatchMessage -> m.toJson()
        }
        assertEquals(it["output"], json(got), "${it["input"]}")
    }

    @Test
    fun drops() = cases("drops").forEach {
        val rounds = it["phoneOps"]?.let { theirs -> listOf(LinkRound(seed, ops(theirs))) }.orEmpty()
        val phone = PhoneMessage("p-00000001", 0.0, null, rounds, (it["gone"] as List<*>).map { g -> g as String })
        assertEquals(it["output"], watchMayDrop("r1", ops(it["held"]), phone), "$it")
    }

    @Test
    fun times() = cases("times").forEach {
        val held = ScoreOp("00000000000000aa", "r1", 1, ScoreField.SCORE, 4, (it["held"] as Double).toLong(), "p-00000001", emptyList())
        val ctx = OpContext("w-00000002", (it["now"] as Double).toLong()) { "00000000000000bb" }
        assertEquals(it["output"], json(finishRound(listOf(held), "r1", ctx).single().t), "$it")
    }

    @Test
    fun merges() = cases("merges").forEach { case ->
        val name = case["name"] as String
        val logs = linkedMapOf("p-00000001" to emptyList<ScoreOp>(), "w-00000002" to emptyList())
        (case["steps"] as List<*>).forEachIndexed { i, raw ->
            val step = raw as Map<*, *>
            val device = step["device"] as String
            val log = logs.getValue(device)
            if (step.containsKey("hears")) {
                logs[device] = mergeOps(log, logs.getValue(step["hears"] as String))
                return@forEachIndexed
            }
            val ids = (step["ids"] as List<*>).iterator()
            val ctx = OpContext(device, (step["now"] as Double).toLong()) { ids.next() as String }
            val fresh = if (step["finish"] == true) {
                finishRound(log, "r1", ctx)
            } else {
                val entry = (step["entry"] as Map<*, *>).entries
                    .associate { (k, v) -> ScoreField.of(k)!! to (v as Double?)?.toInt() }
                enterScore(log, "r1", (step["hole"] as Double).toInt(), entry, ctx)
            }
            assertEquals(step["ops"], json(fresh.map { it.toJson() }), "$name step $i")
            assertTrue(!ids.hasNext(), "$name step $i left ids unused")
            logs[device] = log + fresh
        }
        val merged = mergeOps(logs.getValue("p-00000001"), logs.getValue("w-00000002"))
        for (raw in case["heads"] as List<*>) {
            val h = raw as Map<*, *>
            val got = headsOf(merged, (h["hole"] as Double).toInt(), ScoreField.of(h["field"])!!)
            assertEquals(h["ids"], got.map { it.id }, "$name $h")
        }
        assertEquals(case["card"], json(card(HeldRound(seed, merged))), name)
    }
}
