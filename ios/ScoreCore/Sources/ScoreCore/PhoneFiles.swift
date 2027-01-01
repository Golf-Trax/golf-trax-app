import Foundation

/// Watch messages waiting for JavaScript on the phone (docs/MOBILE.md §5 and §9).
///
/// The OS can deliver a message with the app in the background and no web view, so each
/// is on disk before anyone is told of it, and stays until JavaScript says it is stored.
/// Every message holds everything its watch holds, so one from the same watch replaces
/// the earlier ones. Safe to use from any thread.
public final class MessageInbox: @unchecked Sendable {
    public struct Item: Equatable, Sendable {
        public let id: String
        public let text: String
    }

    private struct Entry {
        let id: String
        let device: String
        let sentAt: Double
        let text: String
    }

    private let directory: URL
    private let lock = NSLock()
    private var entries: [Entry]
    private var sequence: UInt64

    public init(directory: URL) throws {
        self.directory = directory
        try DurableFile.createDirectory(directory)
        entries = []
        sequence = 0
        let names = try FileManager.default.contentsOfDirectory(atPath: directory.path)
        for name in names.sorted() where name.hasSuffix(".json") {
            let id = String(name.dropLast(5))
            guard let bytes = try DurableFile.read(directory.appendingPathComponent(name)) else { continue }
            entries.append(MessageInbox.entry(id: id, text: String(decoding: bytes, as: UTF8.self)))
            if let number = UInt64(id.prefix(12)) { sequence = max(sequence, number) }
        }
    }

    /// Put a message on disk. Returns nil if exactly this text is already waiting.
    public func add(_ text: String) throws -> Item? {
        lock.lock()
        defer { lock.unlock() }
        if entries.contains(where: { sameText($0.text, text) }) { return nil }
        sequence += 1
        // The random part keeps an id from being reused after the inbox empties, so a
        // late `done` can't delete a message that came after the one it is about.
        let number = String(sequence)
        let id = String(repeating: "0", count: max(0, 12 - number.count)) + number
            + "-" + ScoreStore.randomId()
        let new = MessageInbox.entry(id: id, text: text)
        try DurableFile.replace(file(id), with: Array(text.utf8))

        // Messages can arrive out of order (a file transfer is slower), so one that was
        // sent later is not replaced by one sent earlier. Merging both is harmless.
        let replaced = entries.filter { $0.device == new.device && $0.sentAt <= new.sentAt }
        entries.append(new)
        for old in replaced { try? delete(old.id) }
        return Item(id: id, text: text)
    }

    /// Oldest first.
    public func pending() -> [Item] {
        lock.lock()
        defer { lock.unlock() }
        return entries.map { Item(id: $0.id, text: $0.text) }
    }

    /// JavaScript has stored these. Unknown ids are ignored.
    public func done(_ ids: [String]) throws {
        lock.lock()
        defer { lock.unlock() }
        for id in ids where entries.contains(where: { $0.id == id }) {
            try delete(id)
        }
    }

    private func delete(_ id: String) throws {
        try DurableFile.remove(file(id))
        entries.removeAll { $0.id == id }
    }

    private func file(_ id: String) -> URL {
        directory.appendingPathComponent(id + ".json")
    }

    private static func entry(id: String, text: String) -> Entry {
        // Only the envelope is needed here; JavaScript does the real checking.
        let json = JSON(parsing: text)
        return Entry(id: id, device: json?["device"]?.stringValue ?? "",
                     sentAt: json?["sentAt"]?.numberValue ?? 0, text: text)
    }
}

/// Whole-round copies kept outside the web view's storage (docs/MOBILE.md §6), one file
/// each. `text` is opaque here. Safe to use from any thread.
public final class VaultStore: @unchecked Sendable {
    public struct Item: Equatable, Sendable {
        public let id: String
        public let text: String
    }

    public enum VaultError: Error, CustomStringConvertible {
        case badId
        public var description: String { "id must be 1 to 100 bytes" }
    }

    private let directory: URL
    private let lock = NSLock()

    public init(directory: URL) throws {
        self.directory = directory
        try DurableFile.createDirectory(directory)
    }

    /// Returns once the text is on storage under its final name.
    public func put(id: String, text: String) throws {
        let url = try file(id)
        lock.lock()
        defer { lock.unlock() }
        try DurableFile.replace(url, with: Array(text.utf8))
    }

    public func remove(id: String) throws {
        let url = try file(id)
        lock.lock()
        defer { lock.unlock() }
        try DurableFile.remove(url)
    }

    public func all() throws -> [Item] {
        lock.lock()
        defer { lock.unlock() }
        let names = try FileManager.default.contentsOfDirectory(atPath: directory.path)
        return try names.sorted().compactMap { name in
            guard name.hasSuffix(".txt"), let id = VaultStore.decode(String(name.dropLast(4))),
                  let bytes = try DurableFile.read(directory.appendingPathComponent(name)) else { return nil }
            return Item(id: id, text: String(decoding: bytes, as: UTF8.self))
        }
    }

    /// The id in hex, so no id can name a path outside the vault or clash with another
    /// that differs only in case.
    private func file(_ id: String) throws -> URL {
        let bytes = Array(id.utf8)
        guard (1...100).contains(bytes.count) else { throw VaultError.badId }
        let name = bytes.map { paddedHex(UInt64($0), digits: 2) }.joined()
        return directory.appendingPathComponent(name + ".txt")
    }

    private static func decode(_ name: String) -> String? {
        let digits = Array(name.utf8)
        guard !digits.isEmpty, digits.count % 2 == 0 else { return nil }
        var bytes: [UInt8] = []
        for index in stride(from: 0, to: digits.count, by: 2) {
            let pair = String(decoding: digits[index..<(index + 2)], as: UTF8.self)
            guard let byte = UInt8(pair, radix: 16) else { return nil }
            bytes.append(byte)
        }
        return String(decoding: bytes, as: UTF8.self)
    }
}
