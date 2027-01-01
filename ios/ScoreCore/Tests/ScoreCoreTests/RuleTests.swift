import XCTest
@testable import ScoreCore

/// Traps the shared vectors can't show, because they are about Swift itself.
final class RuleTests: XCTestCase {
    func testNumbersFollowJavaScript() {
        XCTAssertEqual(JSON(parsing: "5.0"), .int(5))
        XCTAssertEqual(JSON(parsing: "5e0"), .int(5))
        XCTAssertEqual(JSON(parsing: "9007199254740991")?.int64Value, 9_007_199_254_740_991)
        XCTAssertNil(JSON(parsing: "9007199254740993")?.int64Value)
        XCTAssertNil(JSON(parsing: "1e300")?.int64Value)
        XCTAssertNil(JSON(parsing: "4.5")?.int64Value)
        XCTAssertNil(JSON(parsing: "true")?.int64Value)
        for bad in ["", "01", "1.", ".5", "+1", "[1,]", "{\"a\":1,}", "1 2", "\"\n\"", "nul", "{\"a\"}", "[", "\"\\x\""] {
            XCTAssertNil(JSON(parsing: bad), bad)
        }
    }

    func testStringsSurviveARoundTrip() {
        let text = "a\"b\\c\n\t\u{1}é e\u{301} “Links” ⛳️"
        XCTAssertEqual(JSON(parsing: JSON.string(text).text)?.stringValue.map { Array($0.utf8) }, Array(text.utf8))
        XCTAssertFalse(JSON.string(text).text.contains("\n"))
        XCTAssertEqual(JSON(parsing: "\"\\ud83c\\udfcc\"")?.stringValue, "\u{1F3CC}")
        XCTAssertEqual(JSON(parsing: "\"\\ud83cx\"")?.stringValue, "\u{FFFD}x")
    }

    func testIdsAreCheckedByteByByte() {
        XCTAssertTrue(isOpId("00000000000000aa"))
        XCTAssertTrue(isOpId("base-18-fairway"))
        for bad in ["00000000000000aa\n", "00000000000000AA", "base-3-done", "base-123-score", "base-3-score\n",
                    "base--score", "base-3", "0000000000000٠"] {
            XCTAssertFalse(isOpId(bad), bad)
        }
        XCTAssertFalse(isDeviceId("w-0000000g"))
        XCTAssertFalse(isDeviceId("w-00000002\n"))
    }

    func testCanonicallyEquivalentIdsAreDifferent() {
        XCTAssertEqual("\u{E9}", "e\u{301}")
        XCTAssertFalse(sameText("\u{E9}", "e\u{301}"))
    }

    func testTiesGoByCodeUnit() {
        func op(_ id: String, _ device: String) -> ScoreOp {
            ScoreOp(id: id, round: "r", hole: 1, field: .score, value: 4, t: 5, device: device, over: [])
        }
        XCTAssertTrue(opPrecedes(op("000000000000000a", "base"), op("0000000000000001", "p-00000001")))
        XCTAssertTrue(opPrecedes(op("0000000000000009", "w-00000001"), op("000000000000000a", "w-00000001")))
    }

    func testChecksum() {
        XCTAssertEqual(CRC32.of("123456789".utf8), 0xCBF4_3926)
        XCTAssertEqual(CRC32.hex([UInt8]()), "00000000")
    }

    func testGrid() {
        XCTAssertEqual(EntryGrid.topScore(par: 4, recorded: nil), 3)
        XCTAssertEqual(EntryGrid.topScore(par: 4, recorded: 6), 3)
        XCTAssertEqual(EntryGrid.topScore(par: 4, recorded: 9), 8)
        XCTAssertEqual(EntryGrid.topScore(par: 4, recorded: 30), 27)
        XCTAssertEqual(EntryGrid.topScore(par: 3, recorded: 1), 1)
        XCTAssertFalse(EntryGrid.isPossible(score: 2, putts: 2))
        XCTAssertTrue(EntryGrid.isPossible(score: 2, putts: 1))
        XCTAssertEqual(EntryGrid.label(score: 5, putts: 2, fairway: 0), "5, 2 putts, fairway missed")
        XCTAssertEqual(EntryGrid.label(score: 3, putts: 1), "3, 1 putt")
    }

    func testTouches() {
        func touch(_ dx: Double, _ dy: Double) -> CellTouch { CellTouch(dx: dx, dy: dy, rowHeight: 36) }
        XCTAssertEqual(touch(0, 0), .tap)
        XCTAssertEqual(touch(-12, 9), .tap)
        XCTAssertEqual(touch(30, 10), .flickRight)
        XCTAssertEqual(touch(-30, 10), .flickLeft)
        XCTAssertEqual(touch(5, -70), .scroll(2))
        XCTAssertEqual(touch(5, 20), .scroll(-1))
        XCTAssertEqual(touch(30, 0).fairway(applies: true), .set(1))
        XCTAssertEqual(touch(-30, 0).fairway(applies: true), .set(0))
        XCTAssertEqual(touch(30, 0).fairway(applies: false), .keep)
        XCTAssertNil(touch(0, 40).fairway(applies: true))
    }
}
