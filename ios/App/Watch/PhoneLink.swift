import Foundation
import ScoreCore
import WatchConnectivity
import WatchKit

/// The watch's end of the link (docs/MOBILE.md §5). Delegate methods arrive on a
/// background queue; everything else here happens on the main thread.
final class PhoneLink: NSObject {
    static let shared = PhoneLink()

    /// Above this a message travels as a file.
    private static let largestContext = 50 * 1024

    /// Set before `activate`; called on the main thread.
    var onMessage: (@MainActor (String) -> Void)?

    private var heldTasks: [WKWatchConnectivityRefreshBackgroundTask] = []
    private var observations: [NSKeyValueObservation] = []
    private var unsent: String?

    func activate() {
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        session.delegate = self
        observations = [
            session.observe(\.activationState) { [weak self] _, _ in self?.releaseTasksSoon() },
            session.observe(\.hasContentPending) { [weak self] _, _ in self?.releaseTasksSoon() },
        ]
        session.activate()
    }

    func send(_ message: String) {
        unsent = message
        sendUnsent()
    }

    private func sendUnsent() {
        guard WCSession.isSupported(), let message = unsent else { return }
        let session = WCSession.default
        guard session.activationState == .activated else { return }
        do {
            if message.utf8.count > PhoneLink.largestContext {
                // Each message holds everything, so earlier ones still queued are redundant.
                session.outstandingFileTransfers.forEach { $0.cancel() }
                let file = FileManager.default.temporaryDirectory
                    .appendingPathComponent("to-phone-\(UUID().uuidString).json")
                try Data(message.utf8).write(to: file)
                session.transferFile(file, metadata: nil)
            } else {
                try session.updateApplicationContext(["message": message])
                if session.isReachable {
                    session.sendMessage(["message": message], replyHandler: nil) { _ in
                        // The application context above delivers it anyway.
                    }
                }
            }
            unsent = nil
        } catch {
            // Every score is safe in the journal and the next message carries them all.
            NSLog("GolfTrax: message for the phone not accepted yet: %@", "\(error)")
        }
    }

    // MARK: Background deliveries

    /// Keep the app running until everything waiting has been stored.
    func hold(_ task: WKWatchConnectivityRefreshBackgroundTask) {
        heldTasks.append(task)
        releaseTasksSoon()
    }

    /// Queued behind any message already on its way to the main thread, so a task ends
    /// only after the messages it was for are on disk.
    private func releaseTasksSoon() {
        DispatchQueue.main.async { [self] in
            guard WCSession.default.activationState == .activated,
                  !WCSession.default.hasContentPending else { return }
            let tasks = heldTasks
            heldTasks = []
            tasks.forEach { $0.setTaskCompletedWithSnapshot(false) }
        }
    }

    /// For a message that arrived while the scores could not be opened.
    func readLatestAgain() {
        guard WCSession.isSupported(), WCSession.default.activationState == .activated else { return }
        deliver(WCSession.default.receivedApplicationContext["message"] as? String)
    }

    private func deliver(_ text: String?) {
        guard let text else { return }
        DispatchQueue.main.async { [self] in
            MainActor.assumeIsolated { onMessage?(text) }
        }
        releaseTasksSoon()
    }
}

extension PhoneLink: WCSessionDelegate {
    func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
        guard state == .activated else { return }
        // Covers a delivery that was cut short before its message reached the disk.
        deliver(session.receivedApplicationContext["message"] as? String)
        DispatchQueue.main.async { [self] in sendUnsent() }
    }

    func sessionReachabilityDidChange(_ session: WCSession) {
        DispatchQueue.main.async { [self] in sendUnsent() }
    }

    func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
        deliver(applicationContext["message"] as? String)
    }

    func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        deliver(message["message"] as? String)
    }

    func session(_ session: WCSession, didReceive file: WCSessionFile) {
        // The file is deleted as soon as this returns.
        guard let bytes = try? DurableFile.read(file.fileURL) else { return }
        deliver(String(decoding: bytes, as: UTF8.self))
    }

    func session(_ session: WCSession, didFinish fileTransfer: WCSessionFileTransfer, error: Error?) {
        try? FileManager.default.removeItem(at: fileTransfer.file.fileURL)
    }
}
