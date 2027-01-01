// The watch's side of the test harness (docs/MOBILE.md §8): one JSON command per input
// line, one JSON reply per output line, printed only once the change is on storage.
import Foundation
import ScoreCore
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

func fail(_ message: String, code: Int32) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(code)
}

func reply(_ json: JSON) {
    // Unbuffered: a reply still inside this process when it is killed would be one the
    // harness never saw.
    FileHandle.standardOutput.write(Data((json.text + "\n").utf8))
}

struct CommandError: Error, CustomStringConvertible {
    let description: String
}

func field(_ command: JSON, _ key: String) throws -> String {
    guard let value = command[key]?.stringValue else {
        throw CommandError(description: "\(key) must be a string")
    }
    return value
}

func timestamp(_ command: JSON) throws -> Int64 {
    guard let value = command["now"] else { return ScoreStore.wallClock() }
    guard let now = value.int64Value else {
        throw CommandError(description: "now must be a whole number")
    }
    return now
}

/// Omitted = untouched, null = clear.
func change(_ command: JSON, _ key: String) throws -> FieldChange {
    guard let value = command[key] else { return .keep }
    if value == JSON.null { return .clear }
    guard let number = value.intValue else {
        throw CommandError(description: "\(key) must be a whole number or null")
    }
    return .set(number)
}

/// Ids a test wants used for the ops of one tap, in order.
var givenIds: [String] = []

func newId() -> String {
    givenIds.isEmpty ? ScoreStore.randomId() : givenIds.removeFirst()
}

func isHex(_ text: String, _ count: Int) -> Bool {
    text.utf8.count == count && text.utf8.allSatisfy { ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x61 && $0 <= 0x66) }
}

/// One id for each op the command could write, so that they can't run out half-way.
func takeIds(_ command: JSON, _ count: Int, _ store: ScoreStore) throws {
    givenIds = []
    guard let value = command["ids"] else { return }
    let ids = (value.arrayValue ?? []).compactMap { $0.stringValue }.filter { isHex($0, 16) }
    guard ids.count == count, value.arrayValue?.count == count else {
        throw CommandError(description: "ids must be \(count) ids of 16 hex digits")
    }
    let round = command["round"]?.stringValue.flatMap { store.round($0) }
    let used = Set((round?.ops ?? []).map { $0.id })
    guard Set(ids).count == count, used.isDisjoint(with: ids) else {
        throw CommandError(description: "ids must be new ones")
    }
    givenIds = ids
}

func run(_ line: String, _ store: ScoreStore) throws -> JSON {
    guard let command = JSON(parsing: line), command.objectValue != nil else {
        throw CommandError(description: "not a JSON object")
    }
    let ok = JSON.object(["ok": .bool(true)])
    switch try field(command, "cmd") {
    case "receive":
        try store.receive(field(command, "message"))
        return ok
    case "enter":
        guard let hole = command["hole"]?.intValue else {
            throw CommandError(description: "hole must be a whole number")
        }
        let entry = ScoreEntry(score: try change(command, "score"),
                               putts: try change(command, "putts"),
                               fairway: try change(command, "fairway"))
        try takeIds(command, 3, store)
        try store.enter(round: field(command, "round"), hole: hole, entry: entry, now: timestamp(command))
        return ok
    case "finish":
        try takeIds(command, 1, store)
        try store.finish(round: field(command, "round"), now: timestamp(command))
        return ok
    case "publish":
        return .object(["message": .string(store.publish(now: try timestamp(command)))])
    case "card":
        guard let card = store.card(try field(command, "round")) else { throw StoreError.unknownRound }
        return card.json
    case "state":
        return .object([
            "device": .string(store.device),
            "active": store.active.map { JSON.string($0) } ?? .null,
            "lacking": store.lacking.map { JSON.array($0.sorted().map { JSON.string($0) }) } ?? .null,
            "onPhone": .array(store.rounds.filter { $0.seed != nil && $0.isOnPhone }.map { JSON.string($0.id) }),
        ])
    default:
        throw CommandError(description: "unknown cmd")
    }
}

/// Two processes on one store would each miss the other's taps, so the second is refused.
/// The system releases the lock however this process ends, so it is never given back.
/// The watch app needs none: watchOS runs one copy of it.
func lock(_ directory: URL) throws {
    let path = directory.appendingPathComponent("lock").path
    let descriptor = open(path, O_RDWR | O_CREAT | O_CLOEXEC, mode_t(0o600))
    guard descriptor >= 0, flock(descriptor, LOCK_EX | LOCK_NB) == 0 else {
        throw CommandError(description: "\(directory.path) can't be locked; is another process using it?")
    }
}

let arguments = CommandLine.arguments
let givenDevice = arguments.count == 5 && arguments[3] == "--device" ? arguments[4] : nil
guard arguments.count == 3 || givenDevice.map({ $0.hasPrefix("w-") && isHex(String($0.dropFirst(2)), 8) }) == true,
      arguments[1] == "--dir" else {
    fail("usage: scorecore --dir <store> [--device w-<8 hex digits>]", code: 2)
}

do {
    let directory = URL(fileURLWithPath: arguments[2], isDirectory: true)
    try DurableFile.createDirectory(directory)
    try lock(directory)
    let store = try ScoreStore(directory: directory, newDevice: givenDevice, newId: newId)
    while let line = readLine() {
        if line.allSatisfy({ $0.isWhitespace }) { continue }
        do {
            reply(try run(line, store))
        } catch {
            reply(.object(["ok": .bool(false), "error": .string("\(error)")]))
        }
    }
} catch {
    fail("can't open the store: \(error)", code: 1)
}
