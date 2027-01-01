package app.golftrax.scorecore

/** Port of `src/domain/watchLink.ts` (docs/MOBILE.md §5): reading and writing messages. */
const val LINK_VERSION = 1

/** Numbers are doubles because the reference accepts any finite number here. */
data class SeedHole(val holeNumber: Int, val par: Double, val handicap: Double, val yardage: Double)

/** Everything needed to start or rebuild a round: the card without its scores. */
data class RoundSeed(
    val id: String,
    val courseId: String,
    val courseName: String,
    val clubName: String,
    val gender: String,
    val teeName: String,
    val roundLength: String,
    val date: String,
    val holes: List<SeedHole>,
) {
    val holeNumbers: List<Int> get() = holes.map { it.holeNumber }
}

data class LinkRound(val seed: RoundSeed, val ops: List<ScoreOp>)

sealed interface ParsedMessage

data class PhoneMessage(
    val device: String,
    val sentAt: Double,
    val active: String?,
    val rounds: List<LinkRound>,
    val gone: List<String>,
) : ParsedMessage

data class WatchMessage(val device: String, val sentAt: Double, val rounds: List<LinkRound>) : ParsedMessage

/** A version this build does not know. The raw text is kept for an updated app. */
data object NewerMessage : ParsedMessage

fun parseSeed(v: Any?): RoundSeed? {
    if (v !is Map<*, *>) return null
    val id = v["id"] as? String ?: return null
    val courseId = v["courseId"] as? String ?: return null
    val courseName = v["courseName"] as? String ?: return null
    val clubName = v["clubName"] as? String ?: return null
    val teeName = v["teeName"] as? String ?: return null
    val date = v["date"] as? String ?: return null
    if (id.isEmpty() || courseId.isEmpty()) return null
    val gender = v["gender"] as? String
    if (gender != "male" && gender != "female") return null
    val roundLength = v["roundLength"] as? String
    if (roundLength != "front9" && roundLength != "back9" && roundLength != "18") return null
    val rawHoles = v["holes"] as? List<*> ?: return null
    if (rawHoles.isEmpty() || rawHoles.size > 18) return null
    val holes = ArrayList<SeedHole>()
    for (h in rawHoles) {
        if (h !is Map<*, *>) return null
        val number = safeInteger(h["holeNumber"]) ?: return null
        if (number !in 1L..18L || holes.any { it.holeNumber.toLong() == number }) return null
        holes += SeedHole(
            number.toInt(),
            finite(h["par"]) ?: return null,
            finite(h["handicap"]) ?: return null,
            finite(h["yardage"]) ?: return null,
        )
    }
    return RoundSeed(id, courseId, courseName, clubName, gender, teeName, roundLength, date, holes)
}

private fun finite(v: Any?): Double? = (v as? Double)?.takeIf { it.isFinite() }

fun RoundSeed.toJson(): Map<String, Any?> = linkedMapOf(
    "id" to id,
    "courseId" to courseId,
    "courseName" to courseName,
    "clubName" to clubName,
    "gender" to gender,
    "teeName" to teeName,
    "roundLength" to roundLength,
    "date" to date,
    "holes" to holes.map {
        linkedMapOf(
            "holeNumber" to it.holeNumber,
            "par" to it.par,
            "handicap" to it.handicap,
            "yardage" to it.yardage,
        )
    },
)

fun LinkRound.toJson(): Map<String, Any?> =
    linkedMapOf("seed" to seed.toJson(), "ops" to ops.map { it.toJson() })

fun PhoneMessage.toJson(): Map<String, Any?> = linkedMapOf(
    "v" to LINK_VERSION,
    "kind" to "phone",
    "device" to device,
    "sentAt" to sentAt,
    "active" to active,
    "rounds" to rounds.map { it.toJson() },
    "gone" to gone,
)

fun WatchMessage.toJson(): Map<String, Any?> = linkedMapOf(
    "v" to LINK_VERSION,
    "kind" to "watch",
    "device" to device,
    "sentAt" to sentAt,
    "rounds" to rounds.map { it.toJson() },
)

/**
 * Read a message from the other device. Bad rounds and bad ops are dropped one by
 * one; the rest is still used. Null for anything that isn't a message at all.
 */
fun parseMessage(text: String): ParsedMessage? {
    val raw = try {
        Json.parse(text)
    } catch (_: Json.SyntaxError) {
        return null
    }
    if (raw !is Map<*, *>) return null
    val v = raw["v"] as? Double ?: return null
    if (v != LINK_VERSION.toDouble()) return NewerMessage
    val device = raw["device"] as? String ?: return null
    val rawRounds = raw["rounds"] as? List<*> ?: return null
    val rounds = rawRounds.filterIsInstance<Map<*, *>>().mapNotNull { r ->
        val seed = parseSeed(r["seed"]) ?: return@mapNotNull null
        val numbers = seed.holeNumbers
        LinkRound(seed, (r["ops"] as? List<*>).orEmpty().mapNotNull { parseOp(it, seed.id, numbers) })
    }
    val sentAt = raw["sentAt"] as? Double ?: 0.0
    return when (raw["kind"]) {
        "watch" -> WatchMessage(device, sentAt, rounds)
        "phone" -> PhoneMessage(
            device,
            sentAt,
            raw["active"] as? String,
            rounds,
            (raw["gone"] as? List<*>).orEmpty().filterIsInstance<String>(),
        )
        else -> null
    }
}

/** §5: when the watch may let go of a round it holds. */
fun watchMayDrop(roundId: String, held: List<ScoreOp>, phone: PhoneMessage): Boolean {
    if (roundId in phone.gone) return true
    if (!isDone(held)) return false
    val theirs = phone.rounds.find { it.seed.id == roundId } ?: return false
    val ids = theirs.ops.mapTo(HashSet()) { it.id }
    return held.all { it.id in ids }
}
