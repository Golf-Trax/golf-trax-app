// The watch's side of the test harness (docs/MOBILE.md §8): one JSON command per input
// line, one JSON reply per output line, printed only once the change is on storage.
import Foundation
import ScoreCore

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(2)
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
    guard let now = value.numberValue, abs(now) <= Double(JSON.maxSafeInteger) else {
        throw CommandError(description: "now must be milliseconds")
    }
    return Int64(now.rounded(.down))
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
        try store.enter(round: field(command, "round"), hole: hole, entry: entry, now: timestamp(command))
        return ok
    case "finish":
        try store.finish(round: field(command, "round"), now: timestamp(command))
        return ok
    case "publish":
        return .object(["message": .string(store.publish(now: try timestamp(command)))])
    case "card":
        guard let card = store.card(try field(command, "round")) else { throw StoreError.unknownRound }
        return card.json
    default:
        throw CommandError(description: "unknown cmd")
    }
}

let arguments = CommandLine.arguments
guard arguments.count == 3, arguments[1] == "--dir" else {
    fail("usage: scorecore --dir <store>")
}

do {
    let store = try ScoreStore(directory: URL(fileURLWithPath: arguments[2], isDirectory: true))
    while let line = readLine() {
        if line.isEmpty { continue }
        do {
            reply(try run(line, store))
        } catch {
            reply(.object(["ok": .bool(false), "error": .string("\(error)")]))
        }
    }
} catch {
    fail("can't open the store: \(error)")
}
