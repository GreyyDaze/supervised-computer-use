import AppKit
import CoreGraphics
import Darwin
import Foundation

// MARK: - Global Esc stop

/// Watches the keyboard for a real (human) Esc while a session is armed.
/// On Esc: input is blocked here at once, the key is consumed so on-screen
/// content cannot react to it, and a `user_stop` event goes to the TS core,
/// which ends the session. Input stays blocked until the core sends `resume`
/// for a newly approved session.
final class StopMonitor {
    static let shared = StopMonitor()

    private let lock = NSLock()
    private var armedFlag = false
    private var stoppedFlag = false
    private var availableFlag = false
    private var starting = false
    fileprivate var tapPort: CFMachPort?

    var armed: Bool { lock.lock(); defer { lock.unlock() }; return armedFlag }
    var stopped: Bool { lock.lock(); defer { lock.unlock() }; return stoppedFlag }
    var available: Bool { lock.lock(); defer { lock.unlock() }; return availableFlag }

    /// The keyboard tap runs only while a session is armed. Between sessions it is switched off,
    /// so no key of the user's passes through this process.
    func setArmed(_ value: Bool) {
        if value, AXIsProcessTrusted() { start() } // never prompt from here
        lock.lock(); armedFlag = value; let tap = tapPort; lock.unlock()
        if let tap { CGEvent.tapEnable(tap: tap, enable: value) }
    }

    func resume() {
        lock.lock(); stoppedFlag = false; lock.unlock()
    }

    func ensureNotStopped() throws {
        if stopped {
            throw CUError.permission(
                "stopped_by_user: the user pressed Esc. Input is blocked until a new session is approved."
            )
        }
    }

    var status: [String: Any] {
        lock.lock(); defer { lock.unlock() }
        return ["available": availableFlag, "armed": armedFlag, "stopped": stoppedFlag]
    }

    /// Returns true when the Esc was ours to handle (and should be consumed).
    fileprivate func handleEscape() -> Bool {
        lock.lock()
        guard armedFlag else { lock.unlock(); return false }
        stoppedFlag = true
        armedFlag = false // Esc goes back to the user once the stop is delivered.
        lock.unlock()
        emitEvent([
            "event": "user_stop",
            "key": "escape",
            "at": ISO8601DateFormatter().string(from: Date()),
        ])
        return true
    }

    /// Creates the event tap on its own run-loop thread. Needs Accessibility;
    /// without it `available` stays false and is reported honestly.
    func start() {
        lock.lock()
        if availableFlag || starting { lock.unlock(); return }
        starting = true
        lock.unlock()

        let ready = DispatchSemaphore(value: 0)
        let thread = Thread {
            let mask = CGEventMask(1 << CGEventType.keyDown.rawValue)
            guard let tap = CGEvent.tapCreate(
                tap: .cgSessionEventTap,
                place: .headInsertEventTap,
                options: .defaultTap,
                eventsOfInterest: mask,
                callback: stopTapCallback,
                userInfo: nil
            ) else {
                StopMonitor.shared.finishStart(available: false)
                ready.signal()
                return
            }
            StopMonitor.shared.tapPort = tap
            let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
            CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .commonModes)
            CGEvent.tapEnable(tap: tap, enable: true)
            StopMonitor.shared.finishStart(available: true)
            ready.signal()
            CFRunLoopRun()
        }
        thread.name = "esc-stop-monitor"
        thread.start()
        _ = ready.wait(timeout: .now() + 2)
    }

    private func finishStart(available: Bool) {
        lock.lock(); availableFlag = available; starting = false; lock.unlock()
    }
}

private func stopTapCallback(
    proxy: CGEventTapProxy,
    type: CGEventType,
    event: CGEvent,
    userInfo: UnsafeMutableRawPointer?
) -> Unmanaged<CGEvent>? {
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        // Back on only while a session needs the Esc stop.
        if StopMonitor.shared.armed, let tap = StopMonitor.shared.tapPort { CGEvent.tapEnable(tap: tap, enable: true) }
        return Unmanaged.passUnretained(event)
    }
    // Esc is keycode 53. Ignore Esc that this process posted itself (agent input).
    if type == .keyDown,
       event.getIntegerValueField(.keyboardEventKeycode) == 53,
       event.getIntegerValueField(.eventSourceUnixProcessID) != Int64(getpid()),
       StopMonitor.shared.handleEscape() {
        return nil
    }
    return Unmanaged.passUnretained(event)
}

// MARK: - Host app (the terminal or IDE the agent runs in)

private func parentPID(of pid: pid_t) -> pid_t? {
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
    guard sysctl(&mib, u_int(mib.count), &info, &size, nil, 0) == 0, size > 0 else { return nil }
    let parent = info.kp_eproc.e_ppid
    return parent > 1 ? parent : nil
}

/// The first regular GUI app above this process (e.g. Terminal, iTerm, VS Code).
let hostApplication: NSRunningApplication? = {
    var pid = getpid()
    for _ in 0..<32 {
        guard let parent = parentPID(of: pid) else { return nil }
        if let app = NSRunningApplication(processIdentifier: parent), app.activationPolicy == .regular {
            return app
        }
        pid = parent
    }
    return nil
}()

/// Terminals and IDEs an agent may run in. Used when no GUI parent is found, e.g. when
/// the agent's tools run in a background service (`opencode serve --service`, parent launchd).
let knownHostBundles: Set<String> = [
    "com.apple.terminal", "com.googlecode.iterm2", "com.mitchellh.ghostty", "com.github.wez.wezterm",
    "dev.warp.warp-stable", "net.kovidgoyal.kitty", "org.alacritty", "io.alacritty",
    "com.microsoft.vscode", "com.microsoft.vscodeinsiders", "com.todesktop.230313mzl4w4u92",
    "dev.zed.zed", "com.exafunction.windsurf", "com.jetbrains.intellij", "com.jetbrains.pycharm",
    "com.jetbrains.webstorm", "com.apple.dt.xcode",
]

/// The app(s) the agent runs in: the GUI parent if there is one; otherwise every running
/// known terminal/IDE (fail safe: masked from screenshots and never hidden).
func hostApplications() -> [NSRunningApplication] {
    if let host = hostApplication { return [host] }
    return NSWorkspace.shared.runningApplications.filter {
        guard let bundle = $0.bundleIdentifier?.lowercased() else { return false }
        return knownHostBundles.contains(bundle)
    }
}

/// macOS's own answer to "which app is responsible for this process" (what privacy checks use).
/// It survives reparenting: a service started from Claude or Terminal stays theirs even after
/// launchd adopts it. Private libsystem symbol, looked up at run time; nil if unavailable.
typealias ResponsibleFn = @convention(c) (pid_t) -> pid_t
let responsiblePID: ResponsibleFn? = dlsym(dlopen(nil, RTLD_NOW), "responsibility_get_pid_responsible_for_pid")
    .map { unsafeBitCast($0, to: ResponsibleFn.self) }

private func executablePath(_ pid: pid_t) -> String? {
    var buffer = [CChar](repeating: 0, count: 4096)
    guard proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 else { return nil }
    return String(cString: buffer)
}

/// The app or program macOS checks for Accessibility and Screen Recording: an .app bundle
/// path when it is an app, otherwise the executable path.
func permissionHolder() -> String {
    if let responsible = responsiblePID?(getpid()), responsible > 0 {
        if let bundle = NSRunningApplication(processIdentifier: responsible)?.bundleURL?.path { return bundle }
        if let path = executablePath(responsible) {
            if let range = path.range(of: ".app/Contents/MacOS/") { return String(path[..<range.lowerBound]) + ".app" }
            return path
        }
    }
    // Fallback: the GUI host, or else the top process below launchd.
    if let host = hostApplication {
        return host.bundleURL?.path ?? host.localizedName ?? "the host app"
    }
    var top = getpid()
    for _ in 0..<32 {
        guard let parent = parentPID(of: top) else { break }
        top = parent
    }
    return executablePath(top) ?? "pid \(top)"
}

/// Apps whose windows are masked out of every screenshot: the host app, plus
/// bundle ids listed in COMPUTER_USE_EXCLUDE_BUNDLES (comma separated).
func excludedPIDs() -> Set<pid_t> {
    var pids = Set(hostApplications().map(\.processIdentifier))
    let extra = (ProcessInfo.processInfo.environment["COMPUTER_USE_EXCLUDE_BUNDLES"] ?? "")
        .split(separator: ",")
        .map { $0.trimmingCharacters(in: .whitespaces).lowercased() }
        .filter { !$0.isEmpty }
    if !extra.isEmpty {
        for app in NSWorkspace.shared.runningApplications {
            if let bundle = app.bundleIdentifier?.lowercased(), extra.contains(bundle) {
                pids.insert(app.processIdentifier)
            }
        }
    }
    return pids
}

func hostAppInfo() -> [String: Any] {
    let hosts = hostApplications()
    return [
        "found": !hosts.isEmpty,
        "viaParent": hostApplication != nil,
        "apps": hosts.map { ["pid": $0.processIdentifier, "name": $0.localizedName ?? "", "bundleId": $0.bundleIdentifier ?? ""] },
        "excludedFromScreenshots": !hosts.isEmpty,
        "permissionHolder": permissionHolder(),
    ]
}

// MARK: - Hide / unhide other apps

/// Hides the given apps. Never hides the host app. Returns the pids actually hidden,
/// so the core can unhide exactly those later.
func hideApps(_ pids: [Int]) -> [String: Any] {
    let hosts = Set(hostApplications().map(\.processIdentifier))
    var hidden: [Int] = []
    for raw in pids {
        guard let pid = pid_t(exactly: raw), !hosts.contains(pid),
              let app = NSRunningApplication(processIdentifier: pid),
              app.activationPolicy == .regular, !app.isHidden else { continue }
        if app.hide() { hidden.append(raw) }
    }
    return ["hidden": hidden]
}

func unhideApps(_ pids: [Int]) -> [String: Any] {
    var shown: [Int] = []
    for raw in pids {
        guard let pid = pid_t(exactly: raw),
              let app = NSRunningApplication(processIdentifier: pid) else { continue }
        if app.unhide() { shown.append(raw) }
    }
    return ["unhidden": shown]
}
