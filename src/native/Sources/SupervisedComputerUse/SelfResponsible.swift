import CryptoKit
import Darwin
import Dispatch
import Foundation

/// macOS grants Accessibility and Screen Recording to the *responsible* process. That identity
/// must stay the same across helper updates: the helper itself changes on every build, so its
/// ad-hoc signature changes and macOS lists the old grant as allowed while still blocking capture.
///
/// A tiny launcher is installed once under a stable name ("Supervised Computer Use") and becomes
/// the responsible process. It starts the current helper as a child, so code updates do not change
/// the permission identity. Set COMPUTER_USE_INHERIT_PERMISSIONS=1 to use the parent app instead
/// (useful while developing unsigned builds).
private typealias SetDisclaimFn = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
private var relaySignalSources: [DispatchSourceSignal] = []
private let launcherMarker = ".launcher-installed"

func isInstalledLauncher(_ path: String) -> Bool {
    path.hasSuffix("/supervised-computer-use/bin/Supervised Computer Use")
}

private func launcherFingerprint(_ executable: Data) -> String {
    SHA256.hash(data: executable).map { String(format: "%02x", $0) }.joined()
}

/// Screen Recording can report the same preflight result for a stale entry and no entry.
/// Remember the installed identity once capture works, so a later replacement has context.
func screenRecordingMayHaveOldEntry(holder: String, available: Bool) -> Bool {
    guard isInstalledLauncher(holder) else { return false }
    let launcher = URL(fileURLWithPath: holder)
    let marker = launcher.deletingLastPathComponent().appendingPathComponent(launcherMarker)
    guard let executable = try? Data(contentsOf: launcher) else { return false }
    let fingerprint = launcherFingerprint(executable)
    let previous = try? String(contentsOf: marker, encoding: .utf8)
    if available && previous != fingerprint {
        try? Data(fingerprint.utf8).write(to: marker, options: .atomic)
    }
    return !available && previous != fingerprint
}

func relaunchAsOwnResponsibleProcess() {
    let environment = ProcessInfo.processInfo.environment
    if environment["COMPUTER_USE_INHERIT_PERMISSIONS"] == "1" { return }
    if environment["SUPERVISED_COMPUTER_USE_LAUNCHED"] == "1" { return } // already a child of the launcher

    var pathBuffer = [CChar](repeating: 0, count: 4096)
    guard proc_pidpath(getpid(), &pathBuffer, UInt32(pathBuffer.count)) > 0 else { return }
    let source = URL(fileURLWithPath: String(cString: pathBuffer))
    guard let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first,
          let symbol = dlsym(dlopen(nil, RTLD_NOW), "responsibility_spawnattrs_setdisclaim") else { return }
    let directory = support.appendingPathComponent("supervised-computer-use/bin", isDirectory: true)
    let setDisclaim = unsafeBitCast(symbol, to: SetDisclaimFn.self)
    if let status = runWithLauncher(source: source, directory: directory, environment: environment, setDisclaim: setDisclaim) {
        exit(status)
    }
}

private func runWithLauncher(source: URL, directory: URL, environment: [String: String], setDisclaim: SetDisclaimFn) -> Int32? {
    guard let launcher = installedLauncher(source: source, directory: directory) else { return nil }

    // Copy the executable while we still inherit the caller's access. The launcher and its
    // helper must start outside protected folders, including when the project is their original cwd.
    let manager = FileManager.default
    let stage = directory.appendingPathComponent(".helper-\(UUID().uuidString)", isDirectory: true)
    do {
        try manager.createDirectory(at: stage, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    } catch {
        return nil
    }
    defer { try? manager.removeItem(at: stage) }
    let helper = stage.appendingPathComponent(source.lastPathComponent)
    do {
        try manager.copyItem(at: source, to: helper)
    } catch {
        return nil
    }

    var attributes: posix_spawnattr_t? = nil
    guard posix_spawnattr_init(&attributes) == 0 else { return nil }
    defer { posix_spawnattr_destroy(&attributes) }
    guard setDisclaim(&attributes, 1) == 0 else { return nil }

    var actions: posix_spawn_file_actions_t? = nil
    guard posix_spawn_file_actions_init(&actions) == 0 else { return nil }
    defer { posix_spawn_file_actions_destroy(&actions) }
    guard posix_spawn_file_actions_addchdir_np(&actions, directory.path) == 0 else { return nil }

    let argv = ([launcher] + CommandLine.arguments.dropFirst()).map { strdup($0) } + [nil]
    defer { argv.forEach { free($0) } }
    var child: pid_t = 0
    var childEnvironment = environment
    childEnvironment["SUPERVISED_COMPUTER_USE_LAUNCHED"] = "1"
    childEnvironment["SUPERVISED_COMPUTER_USE_HELPER"] = helper.path
    childEnvironment["PWD"] = directory.path
    if let ffmpeg = environment["COMPUTER_USE_FFMPEG"], !ffmpeg.isEmpty, !ffmpeg.hasPrefix("/") {
        childEnvironment["COMPUTER_USE_FFMPEG"] = URL(fileURLWithPath: ffmpeg).path
    }
    let envp: [UnsafeMutablePointer<CChar>?] = childEnvironment.map { strdup("\($0.key)=\($0.value)") } + [nil]
    defer { envp.forEach { free($0) } }
    guard posix_spawn(&child, launcher, &actions, &attributes, argv, envp) == 0 else {
        return nil // fall back to running here, with the parent app's permissions
    }

    for sig in [SIGTERM, SIGINT, SIGHUP] {
        signal(sig, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: sig, queue: .global())
        source.setEventHandler { kill(child, sig) }
        source.resume()
        relaySignalSources.append(source)
    }
    var status: Int32 = 0
    while waitpid(child, &status, 0) == -1 && errno == EINTR {}
    let exited = (status & 0x7f) == 0
    return exited ? (status >> 8) & 0xff : 1
}

/// The installed launcher is written once and never replaced. Its stable code identity keeps
/// macOS grants valid when the helper is rebuilt. Returns nil when it cannot be installed.
private func installedLauncher(source: URL, directory: URL) -> String? {
    let manager = FileManager.default
    let target = directory.appendingPathComponent("Supervised Computer Use")
    let marker = directory.appendingPathComponent(launcherMarker)
    if manager.fileExists(atPath: target.path) && manager.fileExists(atPath: marker.path) {
        return target.path
    }

    let buildLauncher = source.deletingLastPathComponent().appendingPathComponent("ComputerUseLauncher")
    guard let launcher = manager.contents(atPath: buildLauncher.path) else { return nil }
    let previous = manager.contents(atPath: target.path) ?? launcher
    do {
        try manager.createDirectory(at: directory, withIntermediateDirectories: true)
        let temporary = directory.appendingPathComponent(".launcher.\(getpid()).tmp")
        try launcher.write(to: temporary)
        try manager.setAttributes([.posixPermissions: 0o755], ofItemAtPath: temporary.path)
        if rename(temporary.path, target.path) != 0 {
            try? manager.removeItem(at: temporary)
            return nil
        }
        try? Data(launcherFingerprint(previous).utf8).write(to: marker, options: .atomic)
        return target.path
    } catch {
        return nil
    }
}
