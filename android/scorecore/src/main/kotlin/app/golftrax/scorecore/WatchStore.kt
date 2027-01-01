package app.golftrax.scorecore

import java.io.Closeable
import java.io.File
import java.io.IOException
import java.security.SecureRandom

/** A round the watch holds, as the screen needs it. */
data class HeldRound(
    val seed: RoundSeed,
    val ops: List<ScoreOp>,
    /** Finished, and the phone has shown it holds every op here. Kept only to be looked at. */
    val onPhone: Boolean = false,
)

/** What phone messages have said, beyond the rounds merged from them. */
data class PhoneFacts(
    val device: String,
    val active: String?,
    /** `sentAt` of the message that made `active` what it is. */
    val activeAt: Double,
)

private const val HOUR = 3_600_000.0

/** How long the phone lists a finished round for. */
private const val LISTED_MS = 7 * 24 * HOUR

/**
 * Everything the watch remembers, on disk (docs/MOBILE.md §5–§6). Every method
 * that changes something returns only once the change would survive a flat
 * battery; if it throws, nothing changed. One owner per directory, any thread.
 */
class WatchStore internal constructor(
    dir: File,
    syncDir: (File) -> Unit,
    private val compactAbove: Long,
    step: (String) -> Unit,
    newDevice: String? = null,
) : Closeable {
    /** [newDevice] is used, if given, when the store has no device id yet. */
    constructor(dir: File, syncDir: (File) -> Unit = Journal::syncDirectory, newDevice: String? = null) :
        this(dir, syncDir, 256 * 1024L, {}, newDevice)

    /**
     * `seed` is null only when the line that held it was damaged. The scores are
     * kept, and join the round again when the phone next sends its seed.
     */
    private class Held(val seed: RoundSeed?, val ops: List<ScoreOp>, val onPhone: Boolean = false)

    private val random = SecureRandom()
    private val journal = Journal(dir, syncDir, step)
    private val held = LinkedHashMap<String, Held>()
    private var phoneFacts: PhoneFacts? = null
    private var newer: String? = null
    private var phoneLacks: Set<String>? = null
    private var deviceId: String? = null
    private var compactAt = Long.MAX_VALUE

    val device: String

    init {
        try {
            for (line in journal.lines) {
                val records = try {
                    Json.parse(line) as? List<*>
                } catch (_: Json.SyntaxError) {
                    null
                }
                records?.forEach { apply(it as? Map<*, *> ?: return@forEach) }
            }
            device = deviceId
                // Its line was damaged: carry on as the device our own scores name.
                ?: held.values.flatMap { it.ops }.map { it.device }.find { it.startsWith("w-") }
                    ?.also { commit(listOf(mapOf("k" to "device", "id" to it))) }
                ?: (newDevice ?: "w-${hex(4)}").also { commit(listOf(mapOf("k" to "device", "id" to it))) }
            compactAt = compactAbove
            // An app update may have taught us to read what an older build kept.
            newer?.let { if (parseMessage(it) is PhoneMessage) receive(it) }
        } catch (e: Throwable) {
            journal.close()
            throw e
        }
    }

    val rounds: List<HeldRound>
        @Synchronized get() = held.values.mapNotNull { h -> h.seed?.let { HeldRound(it, h.ops, h.onPhone) } }

    val phone: PhoneFacts?
        @Synchronized get() = phoneFacts

    /**
     * Ids of ops held here that the latest phone message shows the phone does not
     * have. Null until a message arrives; not kept across restarts.
     */
    val lacking: Set<String>?
        @Synchronized get() = phoneLacks

    @Synchronized
    fun round(id: String): HeldRound? = held[id]?.let { h -> h.seed?.let { HeldRound(it, h.ops, h.onPhone) } }

    /**
     * Take in a phone message. Returns whether anything changed. A finished round
     * the phone has in full stays, to be looked at, until another is active.
     */
    @Synchronized
    fun receive(text: String): Boolean {
        val message = parseMessage(text)
        if (message === NewerMessage) {
            if (text == newer) return false
            commit(listOf(mapOf("k" to "newer", "text" to text)))
            return true
        }
        if (message !is PhoneMessage) return false

        val was = phoneFacts
        // Two messages can arrive in the wrong order, and an old one must not bring its
        // round back to the screen. But a new round is news whatever the clock says, and
        // more than an hour back is a clock that was put right.
        val isLate = was != null && message.sentAt < was.activeAt && message.sentAt >= was.activeAt - HOUR
        val isNew = message.active != null && message.active !in held
        val active = if (isLate && !isNew) was.active else message.active

        val records = ArrayList<Map<String, Any?>>()
        val lacks = HashSet<String>()
        for (id in held.keys + message.rounds.map { it.seed.id }) {
            val mine = held[id]
            val theirs = message.rounds.filter { it.seed.id == id }
            val seed = mine?.seed ?: theirs.firstOrNull()?.seed
            val merged = mergeOps(
                mine?.ops.orEmpty(),
                theirs.flatMap { it.ops }.filter { seed == null || fits(it, seed) },
            )
            val mayDrop = watchMayDrop(id, merged, message)
            if (mine == null && mayDrop) continue
            val fresh = merged.drop(mine?.ops?.size ?: 0)
            // The phone stops listing a finished round after a week, which takes back
            // nothing it showed before. Sooner than that, silence means it lost the round.
            val finishedAt = merged.filter { it.field == ScoreField.DONE }.maxOfOrNull { it.t }
            val expired = finishedAt != null && message.sentAt - finishedAt > LISTED_MS
            val silent = theirs.isEmpty() && message.device == was?.device
            val onPhone = mayDrop || (silent && expired && mine?.onPhone == true)
            val another = active != null && active != id
            if (id in message.gone || (onPhone && another)) {
                records += mapOf("k" to "drop", "round" to id)
                continue
            }
            if (seed == null) continue
            if (theirs.isNotEmpty() || (finishedAt != null && !expired)) {
                val known = theirs.flatMapTo(HashSet()) { r -> r.ops.map { it.id } }
                merged.mapNotNullTo(lacks) { op -> op.id.takeIf { it !in known } }
            }
            if (mine?.seed == null) records += mapOf("k" to "round", "seed" to seed.toJson())
            if (fresh.isNotEmpty()) records += opsRecord(id, fresh)
            if (onPhone != (mine?.onPhone == true && fresh.isEmpty())) {
                records += mapOf("k" to "onPhone", "round" to id, "is" to onPhone)
            }
        }
        // A later `sentAt` alone is not worth a write to flash.
        if (was == null || message.device != was.device || active != was.active) {
            val at = if (was == null || active != was.active) message.sentAt else was.activeAt
            records += PhoneFacts(message.device, active, at).toJson()
        }
        if (newer != null) records += mapOf("k" to "newer", "text" to null)
        if (records.isNotEmpty()) commit(records)
        phoneLacks = lacks
        return records.isNotEmpty()
    }

    /** Record one tap: all of it or none. Returns the ops written. Only tests give [newId]. */
    @Synchronized
    fun enter(round: String, hole: Int, entry: ScoreEntry, now: Long, newId: () -> String = ::randomId): List<ScoreOp> {
        val h = known(round)
        require(hole in h.seed.holeNumbers) { "no hole $hole in this round" }
        return record(h, enterScore(h.ops, round, hole, entry, context(h, now, newId)))
    }

    @Synchronized
    fun finish(round: String, now: Long, newId: () -> String = ::randomId): List<ScoreOp> {
        val h = known(round)
        return record(h, finishRound(h.ops, round, context(h, now, newId)))
    }

    /** Everything the watch holds, as one message for the phone. */
    @Synchronized
    fun publish(now: Long): String =
        Json.write(WatchMessage(device, now.toDouble(), rounds.map { LinkRound(it.seed, it.ops) }).toJson())

    @Synchronized
    override fun close() = journal.close()

    private fun known(round: String): HeldRound =
        requireNotNull(round(round)) { "the watch does not hold this round" }

    private fun randomId(): String = hex(8)

    private fun context(h: HeldRound, now: Long, newId: () -> String): OpContext {
        val used = h.ops.mapTo(HashSet()) { it.id }
        return OpContext(device, now) {
            var id = newId()
            while (!used.add(id)) id = newId()
            id
        }
    }

    private fun hex(bytes: Int): String =
        ByteArray(bytes).also(random::nextBytes).joinToString("") { (it.toInt() and 0xff).toString(16).padStart(2, '0') }

    private fun record(h: HeldRound, ops: List<ScoreOp>): List<ScoreOp> {
        if (ops.isEmpty()) return ops
        // An op the other side would refuse must never be confirmed to the player.
        for (op in ops) {
            requireNotNull(parseOp(Json.parse(Json.write(op.toJson())), op.round, h.seed.holeNumbers)) {
                "${op.field.key} cannot be ${op.value}"
            }
        }
        commit(listOf(opsRecord(h.seed.id, ops)))
        return ops
    }

    private fun opsRecord(round: String, ops: List<ScoreOp>) =
        mapOf("k" to "ops", "round" to round, "ops" to ops.map { it.toJson() })

    private fun commit(records: List<Map<String, Any?>>) {
        val line = Json.write(records)
        journal.append(line)
        // Apply what a restart would read, so memory and disk cannot disagree.
        (Json.parse(line) as List<*>).forEach { apply(it as Map<*, *>) }
        if (journal.size > compactAt) compact()
    }

    private fun apply(r: Map<*, *>) {
        when (r["k"]) {
            "device" -> deviceId = r["id"] as? String
            "round" -> {
                val seed = parseSeed(r["seed"]) ?: return
                val ops = held[seed.id]?.ops.orEmpty().filter { fits(it, seed) }
                held[seed.id] = Held(seed, ops)
            }
            "ops" -> {
                val id = r["round"] as? String ?: return
                val h = held[id]
                val numbers = h?.seed?.holeNumbers ?: (1..18).toList()
                val ops = (r["ops"] as? List<*>).orEmpty().mapNotNull { parseOp(it, id, numbers) }
                held[id] = Held(h?.seed, mergeOps(h?.ops.orEmpty(), ops))
            }
            // Any later op for the round takes this back: see "ops".
            "onPhone" -> {
                val id = r["round"] as? String ?: return
                held[id] = Held(held[id]?.seed, held[id]?.ops ?: return, r["is"] == true)
            }
            "drop" -> held.remove(r["round"])
            "phone" -> phoneFacts = PhoneFacts(
                r["device"] as? String ?: return,
                r["active"] as? String,
                r["activeAt"] as? Double ?: 0.0,
            )
            "newer" -> newer = r["text"] as? String
        }
    }

    private fun PhoneFacts.toJson(): Map<String, Any?> =
        mapOf("k" to "phone", "device" to device, "active" to active, "activeAt" to activeAt)

    private fun fits(op: ScoreOp, seed: RoundSeed) =
        op.field == ScoreField.DONE || op.hole in seed.holeNumbers

    /** Shrink the file. The tap that triggered it is already safe, so failing is not an error. */
    private fun compact() {
        val lines = ArrayList<List<Map<String, Any?>>>()
        lines += listOf(mapOf("k" to "device", "id" to device))
        for ((id, h) in held) {
            h.seed?.let { lines += listOf(mapOf("k" to "round", "seed" to it.toJson())) }
            // Still one line per tap, so later damage costs no more than it did before.
            var tap = ArrayList<ScoreOp>()
            for (op in h.ops) {
                if (tap.isNotEmpty() && (tap[0].t != op.t || tap[0].device != op.device)) {
                    lines += listOf(opsRecord(id, tap))
                    tap = ArrayList()
                }
                tap += op
            }
            if (tap.isNotEmpty()) lines += listOf(opsRecord(id, tap))
            if (h.onPhone) lines += listOf(mapOf("k" to "onPhone", "round" to id, "is" to true))
        }
        phoneFacts?.let { lines += listOf(it.toJson()) }
        newer?.let { lines += listOf(mapOf("k" to "newer", "text" to it)) }
        try {
            journal.rewrite(lines.map(Json::write))
        } catch (_: IOException) {
            // Carry on with whichever file is in use; try again after more growth.
        }
        compactAt = maxOf(compactAbove, journal.size * 2)
    }
}
