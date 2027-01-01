import Foundation
import ScoreCore
import WatchConnectivity

/// The phone's end of the watch link (docs/MOBILE.md §5). Lives as long as the process,
/// with or without a web view.
final class WatchConnection: NSObject {
    static let shared = WatchConnection()

    /// Above this a message travels as a file: the OS refuses application contexts and
    /// live messages somewhat larger than this.
    private static let largestContext = 50 * 1024

    /// Called, on any thread, after a message is on disk.
    var onMessage: ((MessageInbox.Item) -> Void)? {
        get { lock.withLock { listener } }
        set { lock.withLock { listener = newValue } }
    }

    private let lock = NSLock()
    private var listener: ((MessageInbox.Item) -> Void)?
    private var openedInbox: MessageInbox?
    /// The newest message from JavaScript, until the OS has accepted it.
    private var unsent: String?

    func activate() {
        guard WCSession.isSupported() else { return }
        WCSession.default.delegate = self
        WCSession.default.activate()
    }

    /// Opened on first use and retried after a failure, which is what happens if the
    /// phone has restarted and has not been unlocked yet.
    func inbox() throws -> MessageInbox {
        try lock.withLock { () throws -> MessageInbox in
            if let openedInbox { return openedInbox }
            let inbox = try PhoneStorage.openInbox()
            openedInbox = inbox
            return inbox
        }
    }

    func publish(_ message: String) {
        lock.withLock { unsent = message }
        sendUnsent()
    }

    var status: (supported: Bool, paired: Bool, appInstalled: Bool, reachable: Bool) {
        guard WCSession.isSupported() else { return (false, false, false, false) }
        let session = WCSession.default
        guard session.activationState == .activated else { return (true, false, false, false) }
        return (true, session.isPaired, session.isWatchAppInstalled, session.isReachable)
    }

    /// Kept until accepted: before activation, or with no watch app yet, it goes out as
    /// soon as that changes.
    private func sendUnsent() {
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        guard session.activationState == .activated, session.isPaired, session.isWatchAppInstalled,
              let message = lock.withLock({ unsent }) else { return }
        do {
            if message.utf8.count > WatchConnection.largestContext {
                try sendFile(message, session)
            } else {
                try session.updateApplicationContext(["message": message])
                if session.isReachable {
                    session.sendMessage(["message": message], replyHandler: nil) { _ in
                        // The application context above delivers it anyway.
                    }
                }
            }
            lock.withLock { if unsent == message { unsent = nil } }
        } catch {
            NSLog("GolfTrax: message for the watch not accepted yet: %@", "\(error)")
        }
    }

    private func sendFile(_ message: String, _ session: WCSession) throws {
        // Each message holds everything, so earlier ones still queued are redundant.
        session.outstandingFileTransfers.forEach { $0.cancel() }
        let file = FileManager.default.temporaryDirectory
            .appendingPathComponent("to-watch-\(UUID().uuidString).json")
        try Data(message.utf8).write(to: file)
        session.transferFile(file, metadata: nil)
    }

    private func received(_ contents: [String: Any]) {
        if let text = contents["message"] as? String { store(text) }
    }

    /// Runs on WatchConnectivity's queue, before the delegate method returns, so the OS
    /// doesn't consider the message delivered until it is on disk.
    private func store(_ text: String) {
        do {
            if let item = try inbox().add(text) { onMessage?(item) }
        } catch {
            // The OS keeps the latest application context, and activation reads it again.
            NSLog("GolfTrax: could not store a watch message: %@", "\(error)")
        }
    }
}

extension WatchConnection: WCSessionDelegate {
    func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
        guard state == .activated else { return }
        // Covers a delivery that was cut short before its message reached the disk.
        received(session.receivedApplicationContext)
        sendUnsent()
    }

    func sessionDidBecomeInactive(_ session: WCSession) {}

    /// The player switched to another watch.
    func sessionDidDeactivate(_ session: WCSession) {
        session.activate()
    }

    func sessionWatchStateDidChange(_ session: WCSession) {
        sendUnsent()
    }

    func sessionReachabilityDidChange(_ session: WCSession) {
        sendUnsent()
    }

    func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
        received(applicationContext)
    }

    func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        received(message)
    }

    func session(_ session: WCSession, didReceive file: WCSessionFile) {
        // The file is deleted as soon as this returns.
        if let bytes = try? DurableFile.read(file.fileURL) {
            store(String(decoding: bytes, as: UTF8.self))
        }
    }

    func session(_ session: WCSession, didFinish fileTransfer: WCSessionFileTransfer, error: Error?) {
        try? FileManager.default.removeItem(at: fileTransfer.file.fileURL)
    }
}
