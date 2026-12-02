import Foundation

/// The public preflight APIs only say yes or no. For the launcher's own entries, TCC's
/// no-prompt reply also distinguishes a code requirement mismatch from an unlisted app.
/// This is optional setup advice; only the public checks and a capture decide readiness.
private struct PermissionEntries {
    typealias GetObject = @convention(c) () -> OpaquePointer?
    typealias ServiceNamed = @convention(c) (CFString) -> OpaquePointer?
    typealias SetOption = @convention(c) (OpaquePointer, UInt32) -> Void
    typealias Reply = @convention(block) (OpaquePointer?, OpaquePointer?) -> Void
    typealias Preflight = @convention(c) (OpaquePointer, OpaquePointer, OpaquePointer, OpaquePointer, OpaquePointer?, Reply) -> Void
    typealias Field = @convention(c) (OpaquePointer) -> UInt64
    typealias Release = @convention(c) (OpaquePointer) -> Void

    private static let framework = dlopen("/System/Library/PrivateFrameworks/TCC.framework/Versions/A/TCC", RTLD_LAZY)

    private static func symbol<T>(_ name: String, as type: T.Type) -> T? {
        guard let framework, let address = dlsym(framework, name) else { return nil }
        return unsafeBitCast(address, to: type)
    }

    static func read(_ services: [String: String]) -> [String: String] {
        guard !services.isEmpty,
              let serviceNamed = symbol("tcc_service_singleton_for_CF_name", as: ServiceNamed.self),
              let getServer = symbol("tcc_server_singleton_default", as: GetObject.self),
              let getSelf = symbol("tcc_credential_singleton_for_self", as: GetObject.self),
              let makeOptions = symbol("tcc_message_options_create", as: GetObject.self),
              let setReplyPolicy = symbol("tcc_message_options_set_reply_handler_policy", as: SetOption.self),
              let setPromptPolicy = symbol("tcc_message_options_set_request_prompt_policy", as: SetOption.self),
              let preflight = symbol("tcc_server_message_request_authorization", as: Preflight.self),
              let right = symbol("tcc_authorization_record_get_authorization_right", as: Field.self),
              let reason = symbol("tcc_authorization_record_get_authorization_reason", as: Field.self),
              let release = symbol("tcc_release", as: Release.self),
              let server = getServer(), let caller = getSelf(), let options = makeOptions() else { return [:] }
        defer { release(options) }
        setReplyPolicy(options, 1) // synchronous reply
        setPromptPolicy(options, 2) // never prompt

        var entries: [String: String] = [:]
        for (kind, name) in services {
            guard let service = serviceNamed(name as CFString) else { continue }
            preflight(server, options, caller, service, nil) { record, error in
                guard let record, error == nil else { return }
                switch (right(record), reason(record)) {
                case (1, 0), (0, 5): // existing entry's code requirement doesn't match
                    entries[kind] = "stale"
                case (1, 5) where kind != "screen_recording":
                    // Screen Recording also uses this reply when the entry has an old signature.
                    entries[kind] = "unlisted"
                case (1, 10):
                    entries[kind] = "unlisted"
                case (0, 2), (0, 3), (0, 4), (2, _): // a decision for the current identity
                    entries[kind] = "listed"
                default:
                    break
                }
            }
        }
        return entries
    }
}

func launcherPermissionEntries(holder: String, accessibilityMissing: Bool, screenRecordingMissing: Bool) -> [String: String] {
    guard isInstalledLauncher(holder) else { return [:] }
    var services: [String: String] = [:]
    if accessibilityMissing { services["accessibility"] = "kTCCServiceAccessibility" }
    if screenRecordingMissing { services["screen_recording"] = "kTCCServiceScreenCapture" }
    return PermissionEntries.read(services)
}
