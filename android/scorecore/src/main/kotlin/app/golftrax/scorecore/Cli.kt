package app.golftrax.scorecore

import java.io.File
import java.io.FileOutputStream
import java.io.FileDescriptor
import kotlin.system.exitProcess

/**
 * The test harness in docs/MOBILE.md §8: one JSON command per line in, one JSON
 * reply per line out, each printed only once its effect is on disk. Commands that
 * return nothing reply `{"ok":true}`; a refused one replies `{"ok":false,"error":"…"}`.
 */
fun main(args: Array<String>) {
    val device = args.getOrNull(3)
    val usable = args.size == 2 || (args.size == 4 && args[2] == "--device" && DEVICE.matches(device!!))
    if (!usable || args[0] != "--dir") {
        System.err.println("usage: scorecore --dir <store> [--device w-<8 hex digits>]")
        exitProcess(2)
    }
    val store = try {
        WatchStore(File(args[1]), newDevice = device)
    } catch (e: java.io.IOException) {
        System.err.println("cannot open store: ${e.message}")
        exitProcess(1)
    }
    val out = FileOutputStream(FileDescriptor.out)
    store.use {
        for (line in System.`in`.bufferedReader(Charsets.UTF_8).lineSequence()) {
            if (line.isBlank()) continue
            val reply = try {
                run(store, line)
            } catch (e: Exception) {
                mapOf("ok" to false, "error" to (e.message ?: e.toString()))
            }
            out.write((Json.write(reply) + "\n").toByteArray(Charsets.UTF_8))
            out.flush()
        }
    }
}

private val OK = mapOf("ok" to true)
private val DEVICE = Regex("w-[0-9a-f]{8}")
private val ID = Regex("[0-9a-f]{16}")

internal fun run(store: WatchStore, line: String): Map<String, Any?> {
    val c = requireNotNull(Json.parse(line) as? Map<*, *>) { "not a command" }
    fun round() = requireNotNull(c["round"] as? String) { "round is missing" }
    fun now() = if (c.containsKey("now")) whole(c, "now") else System.currentTimeMillis()
    return when (c["cmd"]) {
        "receive" -> {
            store.receive(requireNotNull(c["message"] as? String) { "message is missing" })
            OK
        }
        "enter" -> {
            val entry = ScoreField.ENTERED.filter { c.containsKey(it.key) }
                .associateWith { f -> if (c[f.key] == null) null else whole(c, f.key).toIntExact(f.key) }
            val hole = whole(c, "hole").toIntExact("hole")
            val ids = ids(store, c, 3)
            if (ids == null) store.enter(round(), hole, entry, now()) else store.enter(round(), hole, entry, now(), ids)
            OK
        }
        "finish" -> {
            val ids = ids(store, c, 1)
            if (ids == null) store.finish(round(), now()) else store.finish(round(), now(), ids)
            OK
        }
        "publish" -> mapOf("message" to store.publish(now()))
        "card" -> card(requireNotNull(store.round(round())) { "the watch does not hold this round" })
        "state" -> linkedMapOf(
            "device" to store.device,
            "active" to store.phone?.active,
            "lacking" to store.lacking?.sorted(),
            "onPhone" to store.rounds.filter { it.onPhone }.map { it.seed.id },
        )
        else -> throw IllegalArgumentException("unknown command")
    }
}

/** Ids a test wants used: one for each op the command could write, so they can't run out. */
private fun ids(store: WatchStore, c: Map<*, *>, count: Int): (() -> String)? {
    if (!c.containsKey("ids")) return null
    val ids = (c["ids"] as? List<*>)?.map { it as? String ?: "" }
    require(ids != null && ids.size == count && ids.all(ID::matches)) { "ids must be $count ids of 16 hex digits" }
    val used = (c["round"] as? String)?.let(store::round)?.ops.orEmpty().map { it.id }
    require(ids.toSet().size == count && ids.none(used::contains)) { "ids must be new ones" }
    return ids.iterator()::next
}

private fun whole(c: Map<*, *>, key: String): Long =
    requireNotNull(safeInteger(c[key])) { "$key must be a whole number" }

private fun Long.toIntExact(key: String): Int {
    require(this in Int.MIN_VALUE..Int.MAX_VALUE) { "$key is out of range" }
    return toInt()
}

internal fun card(r: HeldRound): Map<String, Any?> = linkedMapOf(
    "holes" to r.seed.holeNumbers.map { n ->
        linkedMapOf<String, Any?>("holeNumber" to n).apply {
            for (f in ScoreField.ENTERED) put(f.key, winnerOf(r.ops, n, f))
        }
    },
    "done" to isDone(r.ops),
    "conflicts" to conflictsIn(r.ops).map {
        linkedMapOf("hole" to it.hole, "field" to it.field.key, "values" to it.values)
    },
)
