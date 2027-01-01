#if os(macOS) || os(Linux)
import XCTest
#if canImport(Darwin)
import Darwin
#else
import Glibc
#endif
@testable import ScoreCore

/// The harness's view of the watch (docs/MOBILE.md §8), including `kill -9`.
final class CommandLineTests: TemporaryDirectoryTestCase {
    private final class Session {
        let process = Process()
        private let input = Pipe()
        private let output = Pipe()
        private var buffered = Data()

        convenience init(_ store: URL) throws {
            try self.init(arguments: ["--dir", store.path])
        }

        init(arguments: [String]) throws {
            process.executableURL = try Session.executable()
            process.arguments = arguments
            process.standardInput = input
            process.standardOutput = output
            try process.run()
        }

        /// The built product sits beside the test bundle.
        private static func executable() throws -> URL {
            #if os(macOS)
            let bundle = try XCTUnwrap(Bundle.allBundles.first { $0.bundlePath.hasSuffix(".xctest") })
            let products = bundle.bundleURL.deletingLastPathComponent()
            #else
            let products = Bundle.main.bundleURL
            #endif
            let url = products.appendingPathComponent("scorecore")
            guard FileManager.default.isExecutableFile(atPath: url.path) else {
                throw CocoaError(.fileNoSuchFile, userInfo: [NSFilePathErrorKey: url.path])
            }
            return url
        }

        func send(_ command: JSON) {
            send(line: command.text)
        }

        func send(line: String) {
            input.fileHandleForWriting.write(Data((line + "\n").utf8))
        }

        /// End of input, which ends a healthy process with status 0.
        func finish() -> Int32 {
            try? input.fileHandleForWriting.close()
            process.waitUntilExit()
            return process.terminationStatus
        }

        func reply() throws -> JSON {
            while true {
                if let newline = buffered.firstIndex(of: 0x0A) {
                    let line = Data(buffered[buffered.startIndex..<newline])
                    buffered = Data(buffered[buffered.index(after: newline)...])
                    return try XCTUnwrap(JSON(parsing: String(decoding: line, as: UTF8.self)))
                }
                let more = output.fileHandleForReading.availableData
                if more.isEmpty { throw CocoaError(.fileReadUnknown) }
                buffered.append(more)
            }
        }

        func ask(_ command: JSON) throws -> JSON {
            send(command)
            return try reply()
        }

        func kill() {
            #if canImport(Darwin)
            _ = Darwin.kill(process.processIdentifier, SIGKILL)
            #else
            _ = Glibc.kill(process.processIdentifier, SIGKILL)
            #endif
            process.waitUntilExit()
        }
    }

    private func enter(_ hole: Int, _ score: JSON) -> JSON {
        .object(["cmd": .string("enter"), "round": .string("round-1"), "hole": JSON(hole),
                 "score": score, "putts": .int(2), "now": .int(Int64(hole) * 1000)])
    }

    private let receive = JSON.object([
        "cmd": .string("receive"),
        "message": .string(phoneMessage([LinkRound(seed: sampleSeed(), ops: [])], active: "round-1")),
    ])
    private let card = JSON.object(["cmd": .string("card"), "round": .string("round-1")])

    func testCommands() throws {
        let session = try Session(folder("store"))
        defer { session.kill() }
        let ok = JSON.object(["ok": .bool(true)])
        XCTAssertEqual(try session.ask(receive), ok)
        XCTAssertEqual(try session.ask(enter(7, .int(5))), ok)
        XCTAssertEqual(try session.ask(enter(7, .null)), ok)
        XCTAssertEqual(try session.ask(enter(7, .double(4.5)))["ok"], JSON.bool(false))
        XCTAssertNotNil(try session.ask(enter(7, .bool(true)))["error"])
        XCTAssertNotNil(try session.ask(enter(19, .int(5)))["error"])
        XCTAssertNotNil(try session.ask(.string("nonsense"))["error"])
        XCTAssertEqual(try session.ask(.object(["cmd": .string("finish"), "round": .string("round-1"), "now": .int(9)])), ok)
        let shown = try session.ask(card)
        XCTAssertEqual(shown["done"], JSON.bool(true))
        XCTAssertEqual(shown["holes"]?.arrayValue?[6], JSON.object([
            "holeNumber": .int(7), "score": .null, "putts": .int(2), "fairway": .null,
        ]))
        let published = try session.ask(.object(["cmd": .string("publish")]))
        guard case .watch? = published["message"]?.stringValue.flatMap(parseMessage) else {
            return XCTFail("publish did not reply with a watch message")
        }
    }

    private func finish(_ ids: [String]) -> JSON {
        .object(["cmd": .string("finish"), "round": .string("round-1"), "now": .int(9),
                 "ids": .array(ids.map { JSON.string($0) })])
    }

    func testStateAndGivenIds() throws {
        let store = folder("store")
        let session = try Session(arguments: ["--dir", store.path, "--device", "w-00c0ffee"])
        defer { session.kill() }
        let state = JSON.object(["cmd": .string("state")])
        func expected(active: JSON, lacking: JSON) -> JSON {
            .object(["device": .string("w-00c0ffee"), "active": active, "lacking": lacking, "onPhone": .array([])])
        }
        XCTAssertEqual(try session.ask(state), expected(active: .null, lacking: .null))
        _ = try session.ask(receive)
        XCTAssertEqual(try session.ask(state), expected(active: .string("round-1"), lacking: .array([])))

        let id = "00000000000000aa"
        for bad in [[], ["AA"], [id, id]] {
            XCTAssertEqual(try session.ask(finish(bad))["ok"], JSON.bool(false))
        }
        XCTAssertEqual(try session.ask(finish([id]))["ok"], JSON.bool(true))
        XCTAssertEqual(try session.ask(finish([id]))["ok"], JSON.bool(false), "used already")
        // The phone's list is still empty of scores, so it lacks the finish.
        _ = try session.ask(receive)
        XCTAssertEqual(try session.ask(state),
                       expected(active: .string("round-1"), lacking: .array([.string(id)])))
    }

    func testRefusedCommandsStoreNothing() throws {
        let session = try Session(folder("store"))
        defer { session.kill() }
        _ = try session.ask(receive)
        let before = try session.ask(card)
        let bad = [
            #"{"cmd":"enter","round":"round-1","hole":7,"score":31,"now":1}"#,
            #"{"cmd":"enter","round":"round-1","hole":7,"score":5,"putts":21,"now":1}"#,
            #"{"cmd":"enter","round":"round-1","hole":7,"score":"5","now":1}"#,
            #"{"cmd":"enter","round":"round-1","hole":7,"score":5,"now":1.5}"#,
            #"{"cmd":"enter","round":"round-1","hole":7,"score":5,"now":null}"#,
            #"{"cmd":"enter","round":"round-1","score":5,"now":1}"#,
            #"{"cmd":"enter","round":"other","hole":7,"score":5,"now":1}"#,
            #"{"cmd":"finish","now":1}"#,
            #"{"cmd":"card","round":"other"}"#,
            #"{"cmd":"receive"}"#,
            #"{"cmd":"dance"}"#,
            "{}", "3", "{\"cmd\":",
        ]
        for line in bad {
            session.send(line: line)
            let reply = try session.reply()
            XCTAssertEqual(reply["ok"], JSON.bool(false), line)
            XCTAssertNotNil(reply["error"]?.stringValue, line)
        }
        // Blank lines get no reply, and a message that isn't one is ignored.
        session.send(line: "")
        session.send(line: "  ")
        let ignored = JSON.object(["cmd": .string("receive"), "message": .string("hello")])
        XCTAssertEqual(try session.ask(ignored), JSON.object(["ok": .bool(true)]))
        XCTAssertEqual(try session.ask(card), before)
    }

    func testStoreOutlivesTheProcessAndHasOneOwner() throws {
        let first = try Session(folder("new/store"))
        _ = try first.ask(receive)
        _ = try first.ask(enter(7, .int(5)))
        let second = try Session(folder("new/store"))
        XCTAssertEqual(second.finish(), 1, "the store is in use")
        XCTAssertEqual(first.finish(), 0)

        let third = try Session(folder("new/store"))
        XCTAssertEqual(try third.ask(card)["holes"]?.arrayValue?[6]["score"], JSON.int(5))
        XCTAssertEqual(third.finish(), 0)
    }

    func testUsage() throws {
        XCTAssertEqual(try Session(arguments: []).finish(), 2)
        XCTAssertEqual(try Session(arguments: ["--store", "x"]).finish(), 2)
        XCTAssertEqual(try Session(arguments: ["--dir", "x", "--device", "p-00000001"]).finish(), 2)
    }

    func testKillLosesNothingRepliedTo() throws {
        for round in 1...6 {
            let store = folder("store-\(round)")
            let session = try Session(store)
            _ = try session.ask(receive)
            for hole in 1...18 { session.send(enter(hole, .int(4))) }
            for _ in 0..<(round * 3) { _ = try session.reply() }
            session.kill()
            let scores = try XCTUnwrap(try ScoreStore(directory: store).card("round-1")).holes.map { $0.score }
            for hole in 0..<(round * 3) {
                XCTAssertEqual(scores[hole], 4, "hole \(hole + 1) was confirmed, then lost")
            }
        }
    }
}
#endif
