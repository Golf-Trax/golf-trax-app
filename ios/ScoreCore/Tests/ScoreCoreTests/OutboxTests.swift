import XCTest
@testable import ScoreCore

final class OutboxTests: XCTestCase {
    private func send(_ outbox: inout Outbox) throws -> Outbox.Parcel {
        try XCTUnwrap(outbox.next())
    }

    func testEachMessageIsSentOnce() throws {
        var outbox = Outbox()
        XCTAssertNil(outbox.next())
        outbox.put("one")
        outbox.put("two")
        let parcel = try send(&outbox)
        XCTAssertEqual(parcel.message, "two")
        XCTAssertFalse(parcel.isFile)
        outbox.finished(parcel.ticket)
        XCTAssertNil(outbox.next())
    }

    func testLargeMessagesAreFiles() throws {
        var outbox = Outbox()
        outbox.put(String(repeating: "é", count: Outbox.largestContext / 2))
        XCTAssertFalse(try send(&outbox).isFile)
        outbox.put(String(repeating: "é", count: Outbox.largestContext / 2) + "x")
        XCTAssertTrue(try send(&outbox).isFile)
    }

    func testAFailureIsRetriedWithALimit() throws {
        var outbox = Outbox()
        outbox.put("one")
        for delay in Outbox.retryDelays {
            let parcel = try send(&outbox)
            XCTAssertEqual(parcel.message, "one")
            XCTAssertNil(outbox.next(), "nothing more while it is on its way")
            XCTAssertEqual(outbox.failed(parcel.ticket), delay)
        }
        XCTAssertNil(outbox.failed(try send(&outbox).ticket), "no more timed retries")
        // Still owed, so the next reason to send tries again.
        XCTAssertEqual(try send(&outbox).message, "one")
        outbox.put("two")
        XCTAssertEqual(outbox.failed(try send(&outbox).ticket), Outbox.retryDelays[0])
    }

    /// Sending a newer message cancels the one before, which the OS reports as an error.
    func testACancelledTransferIsNotAFailure() throws {
        var outbox = Outbox()
        outbox.put("one")
        let first = try send(&outbox)
        outbox.put("two")
        let second = try send(&outbox)
        XCTAssertNil(outbox.failed(first.ticket, message: "one"))
        XCTAssertNil(outbox.next())
        XCTAssertNotNil(outbox.failed(second.ticket))
        XCTAssertEqual(try send(&outbox).message, "two")
    }

    func testATransferFromBeforeARestart() throws {
        var outbox = Outbox()
        XCTAssertNil(outbox.failed("old", message: nil))
        XCTAssertEqual(outbox.failed("old", message: "one"), Outbox.retryDelays[0])
        XCTAssertEqual(try send(&outbox).message, "one")
    }

    func testAWatchThatBecomesReadyIsSentTheNewest() throws {
        var outbox = Outbox()
        outbox.setReady(true)
        XCTAssertNil(outbox.next())
        outbox.put("one")
        outbox.finished(try send(&outbox).ticket)
        outbox.setReady(true)
        XCTAssertNil(outbox.next(), "the same watch has it")
        outbox.setReady(false)
        XCTAssertNil(outbox.next())
        outbox.setReady(true)
        XCTAssertEqual(try send(&outbox).message, "one")
    }

    func testMissingOps() {
        func op(_ id: String, _ round: String) -> ScoreOp {
            ScoreOp(id: id, round: round, hole: 1, field: .score, value: 4, t: 1, device: "w-00000001", over: [])
        }
        let held = [
            LinkRound(seed: sampleSeed("a"), ops: [op("1", "a"), op("2", "a")]),
            LinkRound(seed: sampleSeed("b"), ops: [op("3", "b")]),
        ]
        let other = [
            LinkRound(seed: sampleSeed("a"), ops: [op("2", "a"), op("4", "a")]),
            LinkRound(seed: sampleSeed("c"), ops: []),
        ]
        XCTAssertEqual(missingOps(from: other, held: held), ["1"])
    }
}
