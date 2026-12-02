import DarwinNotify
import Dispatch

final class PermissionChanges {
    private let queue = DispatchQueue(label: "supervised-computer-use.permission-changes")
    private var token: Int32?
    private var screenRecordingToken: Int32?
    private var revision = 0
    private var screenRecordingRevision = 0
    private var waiter: Int?

    /// The first call registers with macOS. Later calls wait for a newer revision, so a change
    /// that arrives while the caller is checking permissions or opening Settings is not lost.
    func watch(requestID: Int, after lastSeen: Int?) throws {
        try queue.sync {
            if token == nil {
                guard lastSeen == nil else { throw CUError.failed("The macOS permission watcher stopped.") }
                var registration: Int32 = 0
                // The same Darwin notification System Settings uses to refresh its privacy lists.
                let status = notify_register_dispatch("com.apple.tcc.access.changed", &registration, queue) { [weak self] _ in
                    self?.didChange()
                }
                guard status == NOTIFY_STATUS_OK else {
                    throw CUError.failed("macOS permission notifications are unavailable (\(status)).")
                }
                token = registration

                // A Screen Recording row can disappear without changing its preflight result.
                // On that service's notification, setup can request it again even in this case.
                var screenRegistration: Int32 = 0
                let screenStatus = notify_register_dispatch(
                    "com.apple.TCC.kTCCServiceScreenCapture.authorization.changed", &screenRegistration, queue
                ) { [weak self] _ in
                    self?.didChange(screenRecording: true)
                }
                if screenStatus == NOTIFY_STATUS_OK { screenRecordingToken = screenRegistration }
            }
            guard waiter == nil else { throw CUError.badRequest("Already waiting for a permission change.") }
            if lastSeen == revision {
                waiter = requestID
            } else {
                reply(requestID)
            }
        }
    }

    private func reply(_ requestID: Int) {
        emit(.ok(requestID, ["revision": revision, "screenRecordingRevision": screenRecordingRevision]))
    }

    private func didChange(screenRecording: Bool = false) {
        revision += 1
        if screenRecording { screenRecordingRevision = revision }
        if let waiter {
            self.waiter = nil
            reply(waiter)
        }
    }

    deinit {
        if let token { notify_cancel(token) }
        if let screenRecordingToken { notify_cancel(screenRecordingToken) }
    }
}
