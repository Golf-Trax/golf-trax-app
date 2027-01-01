import Foundation
import ScoreCore

/// The phone's native files, all in Application Support: iOS never clears it, and
/// device backups include it.
enum PhoneStorage {
    private static func folder(_ name: String) throws -> URL {
        let support = try FileManager.default.url(
            for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        return support.appendingPathComponent(name, isDirectory: true)
    }

    static func openInbox() throws -> MessageInbox {
        try MessageInbox(directory: folder("watch-inbox"))
    }

    static func openVault() throws -> VaultStore {
        try VaultStore(directory: folder("vault"))
    }
}
