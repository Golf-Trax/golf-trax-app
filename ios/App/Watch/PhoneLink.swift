import Foundation
import ScoreCore
import WatchConnectivity
import WatchKit

/// The watch's end of the link (docs/MOBILE.md §5). Delegate methods arrive on a
/// background queue; everything else here happens on the main thread.
final class PhoneLink: NSObject {
    static let shared = PhoneLink()

    /// Set before `activate`; called on the main thread.
    var onMessage: (@MainActor (String) -> Void)?

    private var heldTasks: [WKWatchConnectivityRefreshBackgroundTask] = []
    private var observations: [NSKeyValueObservation] = []
    private var outbox = Outbox()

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
        outbox.put(message)
        sendDue()
    }

    private func sendDue() {
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        guard session.activationState == .activated, let parcel = outbox.next() else { return }
        // Each message holds everything, so files still queued are redundant. Cancelling
        // one reports an error for its ticket, which the outbox knows to ignore.
        session.outstandingFileTransfers.forEach { $0.cancel() }
        do {
            if parcel.isFile {
                let file = FileManager.default.temporaryDirectory
                    .appendingPathComponent("to-phone-\(parcel.ticket).json")
                try Data(parcel.message.utf8).write(to: file)
                // Finished or failed is reported to the delegate.
                session.transferFile(file, metadata: ["ticket": parcel.ticket])
            } else {
                // The ticket makes a message sent again differ from the time before.
                let contents = ["message": parcel.message, "ticket": parcel.ticket]
                try session.updateApplicationContext(contents)
                if session.isReachable {
                    session.sendMessage(contents, replyHandler: nil) { _ in
                        // The application context above delivers it anyway.
                    }
                }
                outbox.finished(parcel.ticket)
            }
        } catch {
            NSLog("GolfTrax: message for the phone not accepted yet: %@", "\(error)")
            retry(after: outbox.failed(parcel.ticket))
        }
    }

    /// One wait, a few times at most; see `Outbox.retryDelays`.
    private func retry(after delay: Double?) {
        guard let delay else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in self?.sendDue() }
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
        DispatchQueue.main.async { [self] in sendDue() }
    }

    func sessionReachabilityDidChange(_ session: WCSession) {
        DispatchQueue.main.async { [self] in sendDue() }
    }

    func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
        deliver(applicationContext["message"] as? String)
    }

    func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        deliver(message["message"] as? String)
    }

    func session(_ session: WCSession, didReceive file: WCSessionFile) {
        // The file is deleted as soon as this returns.
        deliver(DurableFile.text(file.fileURL))
    }

    func session(_ session: WCSession, didFinish fileTransfer: WCSessionFileTransfer, error: Error?) {
        let url = fileTransfer.file.fileURL
        let ticket = fileTransfer.file.metadata?["ticket"] as? String ?? ""
        // Read before the file goes: it may be from before this process started.
        let message = error == nil ? nil : DurableFile.text(url)
        try? FileManager.default.removeItem(at: url)
        DispatchQueue.main.async { [self] in
            if let error {
                NSLog("GolfTrax: file for the phone not delivered: %@", "\(error)")
                retry(after: outbox.failed(ticket, message: message))
            } else {
                outbox.finished(ticket)
            }
        }
    }
}
