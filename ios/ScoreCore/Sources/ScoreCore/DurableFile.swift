import Foundation
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#elseif canImport(Musl)
import Musl
#endif

public struct FileError: Error, CustomStringConvertible {
    public let operation: String
    public let path: String
    public let code: Int32

    public var description: String {
        "\(operation) failed for \(path): \(String(cString: strerror(code)))"
    }
}

// File-scope wrappers over POSIX, so that no method name below can shadow them.
// `fstat` and `stat` are avoided on purpose: both need a declared reason in Apple's
// privacy manifest, and reading to the end or seeking answers the same questions.

func openFile(_ path: String, _ flags: Int32) throws -> Int32 {
    while true {
        let fd = open(path, flags | O_CLOEXEC, mode_t(0o600))
        if fd >= 0 { return fd }
        let code = errno
        if code == EINTR { continue }
        throw FileError(operation: "open", path: path, code: code)
    }
}

func closeFile(_ fd: Int32) {
    _ = close(fd)
}

func readSome(_ fd: Int32, _ buffer: UnsafeMutableRawBufferPointer) -> Int {
    read(fd, buffer.baseAddress!, buffer.count)
}

func writeFully(_ fd: Int32, _ bytes: [UInt8], path: String) throws {
    var offset = 0
    while offset < bytes.count {
        let count = bytes.withUnsafeBytes { buffer in
            write(fd, buffer.baseAddress! + offset, bytes.count - offset)
        }
        if count < 0 {
            let code = errno
            if code == EINTR { continue }
            throw FileError(operation: "write", path: path, code: code)
        }
        offset += count
    }
}

/// Push a file's bytes all the way to storage, not just out of this process.
func syncToStorage(_ fd: Int32, path: String) throws {
    #if canImport(Darwin)
    // On Apple systems fsync stops at the drive's own cache; F_FULLFSYNC empties it.
    // Some volumes don't support it, and then fsync is the best there is.
    if fcntl(fd, F_FULLFSYNC) != -1 { return }
    #endif
    while fsync(fd) != 0 {
        let code = errno
        if code == EINTR { continue }
        throw FileError(operation: "fsync", path: path, code: code)
    }
}

/// Make a create or rename inside `directory` survive power loss.
func syncDirectory(_ directory: URL) throws {
    let fd = try openFile(directory.path, O_RDONLY)
    defer { closeFile(fd) }
    try syncToStorage(fd, path: directory.path)
}

public enum DurableFile {
    /// The whole file, or nil if there is none. Any other failure throws: a file that
    /// exists but can't be read yet must never be mistaken for an empty store.
    public static func read(_ url: URL) throws -> [UInt8]? {
        let fd: Int32
        do {
            fd = try openFile(url.path, O_RDONLY)
        } catch let error as FileError where error.code == ENOENT {
            return nil
        }
        defer { closeFile(fd) }
        var out: [UInt8] = []
        var chunk = [UInt8](repeating: 0, count: 65_536)
        while true {
            let count = chunk.withUnsafeMutableBytes { readSome(fd, $0) }
            if count < 0 {
                let code = errno
                if code == EINTR { continue }
                throw FileError(operation: "read", path: url.path, code: code)
            }
            if count == 0 { return out }
            out.append(contentsOf: chunk[0..<count])
        }
    }

    /// A file's text, or nil if it can't be read.
    public static func text(_ url: URL) -> String? {
        guard let bytes = try? read(url) else { return nil }
        return String(decoding: bytes, as: UTF8.self)
    }

    /// Replace a file so that a crash leaves either the old contents or the new, whole.
    public static func replace(_ url: URL, with bytes: [UInt8]) throws {
        let temporary = url.appendingPathExtension("tmp")
        let fd = try openFile(temporary.path, O_WRONLY | O_CREAT | O_TRUNC)
        do {
            defer { closeFile(fd) }
            allowWhileLocked(temporary)
            try writeFully(fd, bytes, path: temporary.path)
            try syncToStorage(fd, path: temporary.path)
        } catch {
            _ = unlink(temporary.path)
            throw error
        }
        guard rename(temporary.path, url.path) == 0 else {
            throw FileError(operation: "rename", path: url.path, code: errno)
        }
        try syncDirectory(url.deletingLastPathComponent())
    }

    public static func remove(_ url: URL) throws {
        if unlink(url.path) != 0 {
            let code = errno
            if code == ENOENT { return }
            throw FileError(operation: "unlink", path: url.path, code: code)
        }
        try syncDirectory(url.deletingLastPathComponent())
    }

    /// Create `url` if it isn't there, and make that durable.
    public static func createDirectory(_ url: URL) throws {
        var isDirectory: ObjCBool = false
        if FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory), isDirectory.boolValue {
            return
        }
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        allowWhileLocked(url)
        try syncDirectory(url.deletingLastPathComponent())
    }

    /// Scores are entered with the watch locked and messages arrive with the phone in a
    /// pocket, so these files must stay usable after the first unlock since start-up.
    /// That is already the system default; saying it guards against an entitlement
    /// changing the default later.
    static func allowWhileLocked(_ url: URL) {
        #if os(iOS) || os(watchOS)
        try? FileManager.default.setAttributes(
            [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
            ofItemAtPath: url.path
        )
        #endif
    }
}
