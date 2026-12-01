import Darwin
import Dispatch
import Foundation

/// macOS grants Accessibility and Screen Recording to the *responsible* process: normally the
/// app that started us (Terminal, an IDE, Claude...), but OpenCode's background service starts
/// its children as responsible for themselves, so the permission checker and the real server
/// could end up credited to different programs (the helper vs node).
///
/// To make that deterministic, the helper relaunches itself with responsibility disclaimed:
/// macOS then always checks "Supervised Computer Use" itself, whatever started it. The user grants one
/// program, once. The first process only relays signals and exit status; stdio is inherited.
///
/// Opt out (e.g. while developing unsigned builds, whose grant is lost on every rebuild):
/// COMPUTER_USE_INHERIT_PERMISSIONS=1 keeps the old behavior (permissions of the parent app).
private typealias SetDisclaimFn = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
private var relaySignalSources: [DispatchSourceSignal] = []

func relaunchAsOwnResponsibleProcess() {
    let environment = ProcessInfo.processInfo.environment
    if environment["COMPUTER_USE_INHERIT_PERMISSIONS"] == "1" { return }
    if environment["SUPERVISED_COMPUTER_USE_RELAUNCHED"] == "1" { return } // at most one relaunch
    guard let symbol = dlsym(dlopen(nil, RTLD_NOW), "responsibility_spawnattrs_setdisclaim") else { return }
    let setDisclaim = unsafeBitCast(symbol, to: SetDisclaimFn.self)

    var pathBuffer = [CChar](repeating: 0, count: 4096)
    guard proc_pidpath(getpid(), &pathBuffer, UInt32(pathBuffer.count)) > 0 else { return }
    // Run from a fixed copy outside privacy-protected folders. A process that is responsible
    // for itself needs its own Documents/Desktop/Downloads grant even to open its binary there,
    // so launching straight from a project in ~/Documents blocks in dyld waiting for that.
    guard let installed = installedCopy(of: String(cString: pathBuffer)) else { return }
    // Done only when this is already the installed copy running as its own responsible process.
    // Checking responsibility alone is not enough: under OpenCode's background service the API
    // reports the helper as its own, yet macOS still credited the terminal that started the
    // service (seen 2026-12-01: switching Terminal on made the build-folder helper work).
    if String(cString: pathBuffer) == installed, responsiblePID?(getpid()) == getpid() { return }
    pathBuffer = Array(installed.utf8CString)

    var attributes: posix_spawnattr_t? = nil
    posix_spawnattr_init(&attributes)
    defer { posix_spawnattr_destroy(&attributes) }
    guard setDisclaim(&attributes, 1) == 0 else { return }

    let argv: [UnsafeMutablePointer<CChar>?] = CommandLine.arguments.map { strdup($0) } + [nil]
    defer { argv.forEach { free($0) } }
    var child: pid_t = 0
    var childEnvironment = environment
    childEnvironment["SUPERVISED_COMPUTER_USE_RELAUNCHED"] = "1"
    let envp: [UnsafeMutablePointer<CChar>?] = childEnvironment.map { strdup("\($0.key)=\($0.value)") } + [nil]
    defer { envp.forEach { free($0) } }
    guard posix_spawn(&child, pathBuffer, nil, &attributes, argv, envp) == 0 else {
        return // fall back to running here, with the parent app's permissions
    }

    // Relay termination signals; the child also exits on its own when stdin closes.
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
    exit(exited ? (status >> 8) & 0xff : 1)
}

/// ~/Library/Application Support/supervised-computer-use/bin/Supervised Computer Use (the name
/// users see in Privacy & Security; the build product stays SupervisedComputerUse), refreshed when the
/// running binary differs. Returns nil (no relaunch) if it cannot be written.
private func installedCopy(of source: String) -> String? {
    let manager = FileManager.default
    guard let support = manager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else { return nil }
    let directory = support.appendingPathComponent("supervised-computer-use/bin", isDirectory: true)
    let target = directory.appendingPathComponent("Supervised Computer Use")
    if source == target.path { return source }
    guard let current = manager.contents(atPath: source) else { return nil }
    if manager.contents(atPath: target.path) == current { return target.path }
    do {
        try manager.createDirectory(at: directory, withIntermediateDirectories: true)
        let temporary = directory.appendingPathComponent(".helper.\(getpid()).tmp")
        try current.write(to: temporary)
        try manager.setAttributes([.posixPermissions: 0o755], ofItemAtPath: temporary.path)
        if rename(temporary.path, target.path) != 0 {
            try? manager.removeItem(at: temporary)
            return nil
        }
        return target.path
    } catch {
        return nil
    }
}
