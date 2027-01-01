import Foundation
import ScoreCore
import WatchConnectivity

/// The phone's end of the watch link (docs/MOBILE.md §5). Lives as long as the process,
/// with or without a web view.
final class WatchConnection: NSObject {
    static let shared = WatchConnection()

    /// Called, on any thread, after a message is on disk.
    var onMessage: ((MessageInbox.Item) -> Void)? {
        get { lock.withLock { listener } }
        set { lock.withLock { listener = newValue } }
    }

    private let lock = NSLock()
    private var listener: ((MessageInbox.Item) -> Void)?
    private var openedInbox: MessageInbox?
    /// Watch messages that could not be put on disk yet. The OS gives a file once only.
    private var unstored: [String] = []

    /// Everything sent goes through here, one thing at a time, so that an older message
    /// can't overtake a newer one. It owns the two properties below.
    private let sending = DispatchQueue(label: "app.golftrax.watch-sending")
    private var outbox = Outbox()
    private var gapAnswer = GapAnswer()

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
        // Waits, so that JavaScript is told only once the OS has the message.
        sending.sync {
            outbox.put(message)
            sendDue()
        }
    }

    var status: (supported: Bool, paired: Bool, appInstalled: Bool, reachable: Bool) {
        guard WCSession.isSupported() else { return (false, false, false, false) }
        let session = WCSession.default
        guard session.activationState == .activated else { return (true, false, false, false) }
        return (true, session.isPaired, session.isWatchAppInstalled, session.isReachable)
    }

    /// On `sending` only. Before activation, or with no watch app yet, the message waits
    /// until that changes.
    private func sendDue() {
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        guard session.activationState == .activated, session.isPaired, session.isWatchAppInstalled,
              let parcel = outbox.next() else { return }
        // Each message holds everything, so files still queued are redundant. Cancelling
        // one reports an error for its ticket, which the outbox knows to ignore.
        session.outstandingFileTransfers.forEach { $0.cancel() }
        do {
            if parcel.isFile {
                let file = FileManager.default.temporaryDirectory
                    .appendingPathComponent("to-watch-\(parcel.ticket).json")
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
            NSLog("GolfTrax: message for the watch not accepted yet: %@", "\(error)")
            retry(after: outbox.failed(parcel.ticket))
        }
    }

    /// One wait, a few times at most; see `Outbox.retryDelays`.
    private func retry(after delay: Double?) {
        guard let delay else { return }
        sending.asyncAfter(deadline: .now() + delay) { [weak self] in self?.sendDue() }
    }

    /// The watch app is installed on the paired watch, or not. A watch that has just got
    /// it, or has just been switched to, has never had the newest message.
    private func updateReadiness(isNewSession: Bool) {
        let session = WCSession.default
        let isReady = session.activationState == .activated && session.isPaired && session.isWatchAppInstalled
        sending.async { [self] in
            if isNewSession { outbox.setReady(false) }
            outbox.setReady(isReady)
            sendDue()
        }
    }

    /// If a watch message lacks scores the phone last sent, they never got there: send
    /// them again, once. JavaScript deals with what is new in the message.
    private func answerGap(in text: String) {
        sending.async { [self] in
            guard let latest = outbox.latest,
                  case .watch(let theirs)? = parseMessage(text),
                  case .phone(let ours)? = parseMessage(latest) else { return }
            if gapAnswer.isDue(missingOps(from: theirs.rounds, held: ours.rounds)) {
                outbox.resend()
                sendDue()
            }
        }
    }

    /// What is waiting on disk for JavaScript, oldest first.
    func pending() throws -> [MessageInbox.Item] {
        let waiting = lock.withLock { () -> [String] in
            defer { unstored = [] }
            return unstored
        }
        waiting.forEach(store)
        return try inbox().pending()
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
            NSLog("GolfTrax: could not store a watch message: %@", "\(error)")
            // Each holds everything, so the last few are plenty.
            lock.withLock { unstored = Array((unstored + [text]).suffix(4)) }
            return
        }
        answerGap(in: text)
    }
}

extension WatchConnection: WCSessionDelegate {
    func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
        guard state == .activated else { return }
        // Covers a delivery that was cut short before its message reached the disk.
        received(session.receivedApplicationContext)
        updateReadiness(isNewSession: true)
    }

    func sessionDidBecomeInactive(_ session: WCSession) {}

    /// The player switched to another watch.
    func sessionDidDeactivate(_ session: WCSession) {
        session.activate()
    }

    func sessionWatchStateDidChange(_ session: WCSession) {
        updateReadiness(isNewSession: false)
    }

    func sessionReachabilityDidChange(_ session: WCSession) {
        updateReadiness(isNewSession: false)
    }

    func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
        received(applicationContext)
    }

    func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        received(message)
    }

    func session(_ session: WCSession, didReceive file: WCSessionFile) {
        // The file is deleted as soon as this returns.
        if let text = DurableFile.text(file.fileURL) { store(text) }
    }

    func session(_ session: WCSession, didFinish fileTransfer: WCSessionFileTransfer, error: Error?) {
        let url = fileTransfer.file.fileURL
        let ticket = fileTransfer.file.metadata?["ticket"] as? String ?? ""
        // Read before the file goes: it may be from before this process started.
        let message = error == nil ? nil : DurableFile.text(url)
        try? FileManager.default.removeItem(at: url)
        sending.async { [self] in
            if let error {
                NSLog("GolfTrax: file for the watch not delivered: %@", "\(error)")
                retry(after: outbox.failed(ticket, message: message))
            } else {
                outbox.finished(ticket)
            }
        }
    }
}
