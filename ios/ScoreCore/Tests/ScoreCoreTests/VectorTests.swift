import XCTest
@testable import ScoreCore

/// Every case in conformance/score-vectors.json, the proof that this port agrees with
/// the TypeScript reference.
final class VectorTests: XCTestCase {
    private static let vectors: JSON? = {
        // ios/ScoreCore/Tests/ScoreCoreTests/VectorTests.swift → repository root
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { root.deleteLastPathComponent() }
        let file = root.appendingPathComponent("conformance/score-vectors.json")
        guard let data = try? Data(contentsOf: file) else { return nil }
        return JSON(parsing: String(decoding: data, as: UTF8.self))
    }()

    private func cases(_ name: String, file: StaticString = #filePath, line: UInt = #line) throws -> [JSON] {
        let vectors = try XCTUnwrap(VectorTests.vectors, "score-vectors.json is missing or unreadable")
        let list = try XCTUnwrap(vectors[name]?.arrayValue, file: file, line: line)
        XCTAssertFalse(list.isEmpty, file: file, line: line)
        return list
    }

    private func seed() throws -> RoundSeed {
        let json = try XCTUnwrap(VectorTests.vectors?["seed"])
        return try XCTUnwrap(parseSeed(json))
    }

    private func ops(_ json: JSON?) throws -> [ScoreOp] {
        let numbers = try seed().holeNumbers
        return try XCTUnwrap(json?.arrayValue).map {
            try XCTUnwrap(parseOp($0, round: "r1", holeNumbers: numbers))
        }
    }

    func testOps() throws {
        let numbers = try seed().holeNumbers
        for (index, item) in try cases("ops").enumerated() {
            let parsed = parseOp(try XCTUnwrap(item["input"]), round: "r1", holeNumbers: numbers)
            let output: JSON = parsed?.json ?? JSON.null
            XCTAssertEqual(output, item["output"], "ops[\(index)]")
        }
    }

    func testSeeds() throws {
        for (index, item) in try cases("seeds").enumerated() {
            let parsed = parseSeed(try XCTUnwrap(item["input"]))
            let output: JSON = parsed?.json ?? JSON.null
            XCTAssertEqual(output, item["output"], "seeds[\(index)]")
        }
    }

    func testMessages() throws {
        for (index, item) in try cases("messages").enumerated() {
            let output: JSON
            switch parseMessage(try XCTUnwrap(item["input"]?.stringValue)) {
            case .some(.phone(let message)): output = message.json
            case .some(.watch(let message)): output = message.json
            case .some(.newer): output = .string("newer")
            case .none: output = .null
            }
            XCTAssertEqual(output, item["output"], "messages[\(index)]")
        }
    }

    func testDrops() throws {
        for (index, item) in try cases("drops").enumerated() {
            var rounds: [LinkRound] = []
            if let phoneOps = item["phoneOps"], phoneOps != JSON.null {
                rounds = [LinkRound(seed: try seed(), ops: try ops(phoneOps))]
            }
            let gone = try XCTUnwrap(item["gone"]?.arrayValue).compactMap { $0.stringValue }
            let phone = PhoneMessage(device: "p-00000001", sentAt: 0, active: nil, rounds: rounds, gone: gone)
            let output = watchMayDrop(round: "r1", held: try ops(item["held"]), phone: phone)
            XCTAssertEqual(JSON.bool(output), item["output"], "drops[\(index)]")
        }
    }

    func testTimes() throws {
        for (index, item) in try cases("times").enumerated() {
            let held = ScoreOp(id: "00000000000000aa", round: "r1", hole: 3, field: .score, value: 5,
                               t: try XCTUnwrap(item["held"]?.int64Value), device: "w-00000002", over: [])
            let context = OpContext(device: "w-00000002", now: try XCTUnwrap(item["now"]?.int64Value)) {
                "00000000000000bb"
            }
            let op = try XCTUnwrap(finishRound([held], round: "r1", context: context).first)
            XCTAssertEqual(JSON.int(op.t), item["output"], "times[\(index)]")
        }
    }

    func testMerges() throws {
        let seed = try self.seed()
        for item in try cases("merges") {
            let name = try XCTUnwrap(item["name"]?.stringValue)
            var logs: [String: [ScoreOp]] = ["p-00000001": [], "w-00000002": []]
            for (index, step) in try XCTUnwrap(item["steps"]?.arrayValue).enumerated() {
                let label = "\(name) step \(index)"
                let device = try XCTUnwrap(step["device"]?.stringValue)
                let held = try XCTUnwrap(logs[device])
                if let other = step["hears"]?.stringValue {
                    logs[device] = mergeOps(held, try XCTUnwrap(logs[other]))
                    continue
                }
                var ids = try XCTUnwrap(step["ids"]?.arrayValue).compactMap { $0.stringValue }
                let context = OpContext(device: device, now: try XCTUnwrap(step["now"]?.int64Value)) {
                    ids.isEmpty ? "more ids than the reference used" : ids.removeFirst()
                }
                let fresh: [ScoreOp]
                if step["finish"] == JSON.bool(true) {
                    fresh = finishRound(held, round: "r1", context: context)
                } else {
                    let hole = try XCTUnwrap(step["hole"]?.intValue)
                    let entry = try XCTUnwrap(step["entry"])
                    fresh = enterScore(held, round: "r1", hole: hole, entry: self.entry(entry), context: context)
                }
                XCTAssertEqual(JSON.array(fresh.map { $0.json }), step["ops"], label)
                XCTAssertTrue(ids.isEmpty, "\(label): fewer ids than the reference used")
                logs[device] = held + fresh
            }

            let phone = try XCTUnwrap(logs["p-00000001"])
            let watch = try XCTUnwrap(logs["w-00000002"])
            let merged = mergeOps(phone, watch)
            for head in try XCTUnwrap(item["heads"]?.arrayValue) {
                let hole = try XCTUnwrap(head["hole"]?.intValue)
                let field = try XCTUnwrap(head["field"]?.stringValue.flatMap { ScoreField(rawValue: $0) })
                let ids = headsOf(merged, hole: hole, field: field).map { JSON.string($0.id) }
                XCTAssertEqual(JSON.array(ids), head["ids"], "\(name) heads of \(hole)/\(field)")
            }
            XCTAssertEqual(Card(seed: seed, ops: merged).json, item["card"], name)
            // Order and repetition of messages cannot matter.
            let backwards = mergeOps(mergeOps(watch, phone), merged.reversed())
            XCTAssertEqual(Card(seed: seed, ops: backwards).json, item["card"], "\(name) merged the other way")
        }
    }

    private func entry(_ json: JSON) -> ScoreEntry {
        func change(_ key: String) -> FieldChange {
            guard let value = json[key] else { return .keep }
            return value.intValue.map { FieldChange.set($0) } ?? .clear
        }
        return ScoreEntry(score: change("score"), putts: change("putts"), fairway: change("fairway"))
    }
}
