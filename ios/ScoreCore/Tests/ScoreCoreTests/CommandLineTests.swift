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

        init(_ store: URL) throws {
            process.executableURL = try Session.executable()
            process.arguments = ["--dir", store.path]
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
            input.fileHandleForWriting.write(Data((command.text + "\n").utf8))
        }

        func reply() throws -> JSON {
            while true {
                if let newline = buffered.firstIndex(of: 0x0A) {
                    let line = Data(buffered[buffered.startIndex..<newline])
                    buffered = Data(buffered[buffered.index(after: newline)...])
                    return try XCTUnwrap(JSON(parsing: String(decoding: line, as: UTF8.self)))
                }
                let more = output.fileHandleForReading.availableData
                if more.isEmpty { throw StoreError.notAMessage }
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
