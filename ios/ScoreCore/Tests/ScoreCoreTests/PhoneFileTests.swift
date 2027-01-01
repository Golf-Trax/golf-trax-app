import XCTest
@testable import ScoreCore

final class PhoneFileTests: TemporaryDirectoryTestCase {
    private func message(_ device: String, _ sentAt: Int) -> String {
        "{\"v\":1,\"kind\":\"watch\",\"device\":\"\(device)\",\"sentAt\":\(sentAt),\"rounds\":[]}"
    }

    func testInboxKeepsTheNewestPerWatch() throws {
        let inbox = try MessageInbox(directory: folder("inbox"))
        _ = try inbox.add(message("w-00000001", 1))
        _ = try inbox.add(message("w-00000002", 1))
        let newest = try XCTUnwrap(try inbox.add(message("w-00000001", 2)))
        XCTAssertNil(try inbox.add(newest.text), "the same text twice is one message")
        XCTAssertEqual(inbox.pending().map { $0.text }, [message("w-00000002", 1), message("w-00000001", 2)])
        XCTAssertEqual(try MessageInbox(directory: folder("inbox")).pending(), inbox.pending())
    }

    func testALateOlderMessageDoesNotReplaceANewerOne() throws {
        let inbox = try MessageInbox(directory: folder("inbox"))
        _ = try inbox.add(message("w-00000001", 9))
        _ = try inbox.add(message("w-00000001", 5))
        XCTAssertEqual(inbox.pending().count, 2)
    }

    func testDoneDeletesOnlyWhatItNames() throws {
        let inbox = try MessageInbox(directory: folder("inbox"))
        let first = try XCTUnwrap(try inbox.add(message("w-00000001", 1)))
        let second = try XCTUnwrap(try inbox.add(message("w-00000001", 2)))
        try inbox.done([first.id, "../../anything"])
        XCTAssertEqual(inbox.pending(), [second])
        try inbox.done([second.id])
        XCTAssertEqual(try MessageInbox(directory: folder("inbox")).pending(), [])
        let third = try XCTUnwrap(try MessageInbox(directory: folder("inbox")).add(message("w-00000001", 3)))
        XCTAssertNotEqual(third.id, first.id)
    }

    func testVault() throws {
        let vault = try VaultStore(directory: folder("vault"))
        try vault.put(id: "b/../é", text: "one")
        try vault.put(id: "b/../é", text: "two\n⛳️")
        try vault.put(id: "a", text: "")
        // A crash while writing leaves a temporary file, which is not an item.
        try Data("half".utf8).write(to: folder("vault").appendingPathComponent("61.txt.tmp"))
        let items = try VaultStore(directory: folder("vault")).all()
        XCTAssertEqual(items, [.init(id: "a", text: ""), .init(id: "b/../é", text: "two\n⛳️")])
        try vault.remove(id: "a")
        try vault.remove(id: "never there")
        XCTAssertEqual(try vault.all().map { $0.id }, ["b/../é"])
        XCTAssertThrowsError(try vault.put(id: "", text: "x"))
        XCTAssertThrowsError(try vault.put(id: String(repeating: "x", count: 101), text: "x"))
    }
}
