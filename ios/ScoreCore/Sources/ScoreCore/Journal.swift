import Foundation
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#elseif canImport(Musl)
import Musl
#endif

/// An append-only file of checksummed lines (docs/MOBILE.md §6).
///
/// Each line is `<payload>\t<crc32 of payload>\n`. `append` returns only once the line
/// is on storage, which is what lets the caller confirm a tap. On load:
///  - bytes after the last newline are a torn write that was never confirmed. They are
///    ignored, and cut off before the next append so the new line can't be glued to them;
///  - a damaged line elsewhere is skipped, and every other line is still used.
public final class Journal {
    private let url: URL
    private var descriptor: Int32 = -1
    /// Set when bytes past `length` may be in the file.
    private var hasTornTail = false

    /// Length of the confirmed part of the file.
    public private(set) var length = 0
    /// Payloads found by the last load, in order.
    public private(set) var loaded: [String] = []
    /// Complete lines whose checksum did not match.
    public private(set) var damagedLines = 0

    public init(url: URL) throws {
        self.url = url
        if let bytes = try DurableFile.read(url) {
            parse(bytes)
        }
    }

    deinit {
        if descriptor >= 0 { closeFile(descriptor) }
    }

    /// Frees the loaded payloads once the owner has used them.
    public func forgetLoaded() {
        loaded = []
    }

    public func append(_ payload: String) throws {
        let line = Journal.line(payload)
        try openIfNeeded()
        if hasTornTail { try cutTornTail() }
        do {
            try writeFully(descriptor, line, path: url.path)
            try syncToStorage(descriptor, path: url.path)
        } catch {
            // The tap is reported as not saved, so its line must not turn up later.
            hasTornTail = true
            try? cutTornTail()
            throw error
        }
        length += line.count
    }

    /// Replace the whole journal: new file, sync, rename.
    public func compact(to payloads: [String]) throws {
        let bytes = payloads.flatMap { Journal.line($0) }
        try openIfNeeded()
        if hasTornTail { try cutTornTail() }
        // Whatever happens next, the old descriptor may point at an unlinked file, and
        // writing there would lose scores. Always reopen by name.
        defer { closeDescriptor() }
        try DurableFile.replace(url, with: bytes)
        length = bytes.count
    }

    static func line(_ payload: String) -> [UInt8] {
        var bytes = Array(payload.utf8)
        precondition(!bytes.contains(0x0A), "a journal payload is one line")
        let checksum = CRC32.hex(bytes)
        bytes.append(0x09)
        bytes.append(contentsOf: checksum.utf8)
        bytes.append(0x0A)
        return bytes
    }

    /// The payload of one line (without its newline), or nil if it is damaged.
    static func payload(of line: ArraySlice<UInt8>) -> String? {
        guard line.count > 9 else { return nil }
        let tab = line.endIndex - 9
        guard line[tab] == 0x09 else { return nil }
        let body = line[line.startIndex..<tab]
        guard Array(line[(tab + 1)...]) == Array(CRC32.hex(body).utf8) else { return nil }
        return String(decoding: body, as: UTF8.self)
    }

    private func parse(_ bytes: [UInt8]) {
        var start = 0
        while let newline = bytes[start...].firstIndex(of: 0x0A) {
            if let payload = Journal.payload(of: bytes[start..<newline]) {
                loaded.append(payload)
            } else {
                damagedLines += 1
            }
            start = newline + 1
        }
        length = start
        hasTornTail = start < bytes.count
    }

    private func openIfNeeded() throws {
        guard descriptor < 0 else { return }
        let directory = url.deletingLastPathComponent()
        do {
            descriptor = try openFile(url.path, O_RDWR | O_APPEND)
        } catch let error as FileError where error.code == ENOENT {
            try DurableFile.createDirectory(directory)
            let fd = try openFile(url.path, O_RDWR | O_APPEND | O_CREAT)
            DurableFile.allowWhileLocked(url)
            do {
                try syncToStorage(fd, path: url.path)
                try syncDirectory(directory)
            } catch {
                closeFile(fd)
                throw error
            }
            descriptor = fd
            length = 0
            hasTornTail = false
            return
        }
        // After a failed compaction either file may be the one in place.
        let end = lseek(descriptor, 0, SEEK_END)
        if end < 0 {
            let code = errno
            closeDescriptor()
            throw FileError(operation: "seek", path: url.path, code: code)
        }
        if !hasTornTail { length = Int(end) }
    }

    private func cutTornTail() throws {
        guard ftruncate(descriptor, off_t(length)) == 0 else {
            throw FileError(operation: "truncate", path: url.path, code: errno)
        }
        try syncToStorage(descriptor, path: url.path)
        hasTornTail = false
    }

    private func closeDescriptor() {
        if descriptor >= 0 { closeFile(descriptor) }
        descriptor = -1
    }
}
