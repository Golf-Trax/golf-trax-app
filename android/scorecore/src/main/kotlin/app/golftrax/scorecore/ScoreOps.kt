package app.golftrax.scorecore

/**
 * Port of `src/domain/scoreOps.ts`, the reference implementation
 * (docs/MOBILE.md §2–§3). Change the rules there first, regenerate
 * `conformance/score-vectors.json`, then change them here.
 *
 * `explainRound` and `applyOps` are not ported: they reconcile ops with the
 * phone's IndexedDB rounds, and the watch has none.
 */
enum class ScoreField(val key: String, val range: IntRange) {
    SCORE("score", 1..30),
    PUTTS("putts", 0..20),
    FAIRWAY("fairway", 0..1),
    DONE("done", 1..1);

    companion object {
        /** What can be entered on a hole. */
        val ENTERED = listOf(SCORE, PUTTS, FAIRWAY)

        fun of(key: Any?): ScoreField? = entries.find { it.key == key }
    }
}

data class ScoreOp(
    val id: String,
    val round: String,
    /** Absolute hole number; 0 only for `done`. */
    val hole: Int,
    val field: ScoreField,
    val value: Int?,
    val t: Long,
    val device: String,
    /** Ids of every head for this hole+field when the op was written. */
    val over: List<String>,
)

/** What one tap records. A field that is absent is untouched; null clears it. */
typealias ScoreEntry = Map<ScoreField, Int?>

data class ScoreConflict(
    val hole: Int,
    val field: ScoreField,
    /** Distinct head values, the one the card shows first. */
    val values: List<Int?>,
    /** Device that wrote each of `values`. */
    val devices: List<String>,
)

class OpContext(val device: String, val now: Long, val newId: () -> String)

/** 2100-01-01. Bounds `t` so one corrupt op can't leave no valid time after it. */
const val MAX_T = 4_102_444_800_000L

private val ID = Regex("[0-9a-f]{16}|base-[0-9]{1,2}-(?:score|putts|fairway)")
private val DEVICE = Regex("[pw]-[0-9a-f]{8}|base")

/** A clean op from outside data, or null if it breaks any rule. */
fun parseOp(v: Any?, roundId: String, holeNumbers: Collection<Int>): ScoreOp? {
    if (v !is Map<*, *>) return null
    val id = v["id"] as? String ?: return null
    if (!ID.matches(id)) return null
    if (v["round"] != roundId) return null
    val device = v["device"] as? String ?: return null
    if (!DEVICE.matches(device)) return null
    val t = safeInteger(v["t"]) ?: return null
    if (t !in 0..MAX_T) return null
    val field = ScoreField.of(v["field"]) ?: return null
    val hole = safeInteger(v["hole"]) ?: return null
    if (if (field == ScoreField.DONE) hole != 0L else holeNumbers.none { it.toLong() == hole }) return null
    val value: Int?
    if (v["value"] == null) {
        // JavaScript tells an absent value (bad) from a null one (clear).
        if (field == ScoreField.DONE || !v.containsKey("value")) return null
        value = null
    } else {
        val n = safeInteger(v["value"]) ?: return null
        if (n < field.range.first || n > field.range.last) return null
        value = n.toInt()
    }
    val over = (v["over"] as? List<*> ?: return null).map { x ->
        if (x is String && ID.matches(x)) x else return null
    }
    return ScoreOp(id, roundId, hole.toInt(), field, value, t, device, over)
}

fun ScoreOp.toJson(): Map<String, Any?> = linkedMapOf(
    "id" to id,
    "round" to round,
    "hole" to hole,
    "field" to field.key,
    "value" to value,
    "t" to t,
    "device" to device,
    "over" to over,
)

/** Union by id; the copy already held wins. Returns `held` itself if nothing is new. */
fun mergeOps(held: List<ScoreOp>, incoming: List<ScoreOp>): List<ScoreOp> {
    val ids = held.mapTo(HashSet()) { it.id }
    val fresh = incoming.filter { ids.add(it.id) }
    return if (fresh.isEmpty()) held else held + fresh
}

/** Ascending by (t, device, id). Kotlin compares strings by UTF-16 code unit, as JavaScript does. */
val compareOps: Comparator<ScoreOp> =
    Comparator<ScoreOp> { a, b -> a.t.compareTo(b.t) }
        .thenComparing { a, b -> a.device.compareTo(b.device) }
        .thenComparing { a, b -> a.id.compareTo(b.id) }

/** Unreplaced ops for one hole+field, winner first. */
fun headsOf(ops: List<ScoreOp>, hole: Int, field: ScoreField): List<ScoreOp> {
    val mine = ops.filter { it.hole == hole && it.field == field }
    val replaced = mine.flatMapTo(HashSet()) { it.over }
    return mine.filter { it.id !in replaced }.sortedWith { a, b -> compareOps.compare(b, a) }
}

/** The value the card shows; null if cleared or never entered. */
fun winnerOf(ops: List<ScoreOp>, hole: Int, field: ScoreField): Int? =
    headsOf(ops, hole, field).firstOrNull()?.value

fun isDone(ops: List<ScoreOp>): Boolean = ops.any { it.field == ScoreField.DONE }

/** Every hole+field where two devices recorded different things unseen by each other. */
fun conflictsIn(ops: List<ScoreOp>): List<ScoreConflict> {
    val out = ArrayList<ScoreConflict>()
    for (hole in ops.map { it.hole }.distinct().sorted()) {
        for (field in ScoreField.entries) {
            val heads = headsOf(ops, hole, field).distinctBy { it.value }
            if (heads.size > 1) {
                out += ScoreConflict(hole, field, heads.map { it.value }, heads.map { it.device })
            }
        }
    }
    return out
}

private fun nextTime(ops: List<ScoreOp>, now: Long): Long =
    minOf(MAX_T, ops.fold(maxOf(0, now)) { t, o -> maxOf(t, o.t + 1) })

/**
 * Ops for one tap. A field already showing that value, undisputed, writes
 * nothing; a disputed one always writes, because choosing is how it is settled.
 */
fun enterScore(ops: List<ScoreOp>, round: String, hole: Int, entry: ScoreEntry, ctx: OpContext): List<ScoreOp> {
    val t = nextTime(ops, ctx.now)
    val out = ArrayList<ScoreOp>()
    for (field in ScoreField.ENTERED) {
        if (!entry.containsKey(field)) continue
        val value = entry[field]
        val heads = headsOf(ops, hole, field)
        if (heads.all { it.value == value } && (heads.isNotEmpty() || value == null)) continue
        out += ScoreOp(ctx.newId(), round, hole, field, value, t, ctx.device, heads.map { it.id }.sorted())
    }
    return out
}

/** The op that finishes a round, or none if it is already finished. */
fun finishRound(ops: List<ScoreOp>, round: String, ctx: OpContext): List<ScoreOp> =
    if (isDone(ops)) {
        emptyList()
    } else {
        listOf(ScoreOp(ctx.newId(), round, 0, ScoreField.DONE, 1, nextTime(ops, ctx.now), ctx.device, emptyList()))
    }
