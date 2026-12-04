import AppKit
import Dispatch
import Foundation

func clipboardRead() -> [String: Any] {
    let text = NSPasteboard.general.string(forType: .string) ?? ""
    return ["text": text, "length": text.count]
}

func clipboardWrite(_ text: String) -> [String: Any] {
    let pasteboard = NSPasteboard.general
    pasteboard.clearContents()
    let ok = pasteboard.setString(text, forType: .string)
    return ["ok": ok, "length": text.count]
}

func launchApp(_ identifier: String) throws -> [String: Any] {
    let workspace = NSWorkspace.shared
    var launched = false

    if identifier.contains(".") {
        launched = workspace.launchApplication(
            withBundleIdentifier: identifier,
            options: [],
            additionalEventParamDescriptor: nil,
            launchIdentifier: nil
        )
    }
    if !launched {
        let directories = [
            "/Applications",
            "/System/Applications",
            "/System/Applications/Utilities",
            "/System/Library/CoreServices",
        ]
        for directory in directories where !launched {
            let applications = try? FileManager.default.contentsOfDirectory(
                at: URL(fileURLWithPath: directory),
                includingPropertiesForKeys: nil
            )
            if let url = applications?.first(where: {
                $0.deletingPathExtension().lastPathComponent.lowercased() == identifier.lowercased()
            }) {
                launched = workspace.open(url)
            }
        }
    }
    if !launched {
        if let running = NSWorkspace.shared.runningApplications.first(where: {
            $0.localizedName?.lowercased() == identifier.lowercased()
        }) {
            launched = running.activate(options: .activateIgnoringOtherApps)
        }
    }
    guard launched else {
        throw CUError.notFound("Could not launch app '\(identifier)'. Use a bundle id or application name.")
    }
    return ["launched": identifier]
}

private func applicationURL(_ identifier: String) -> URL? {
    let workspace = NSWorkspace.shared
    if identifier.contains("."), let url = workspace.urlForApplication(withBundleIdentifier: identifier) { return url }
    if let path = workspace.fullPath(forApplication: identifier) { return URL(fileURLWithPath: path) }
    return nil
}

/// Open one verified file URL in an explicit app (or the system default). Waits for LaunchServices
/// to accept the request, without exposing the path in the result.
func openFileURL(_ url: URL, in identifier: String?) throws -> [String: Any] {
    let workspace = NSWorkspace.shared
    let handler = identifier == nil ? workspace.urlForApplication(toOpen: url) : identifier.flatMap(applicationURL)
    guard let handler else {
        throw CUError.notFound(identifier == nil ? "No default application was found for the named file." : "The requested application was not found.")
    }
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.activates = true
    let semaphore = DispatchSemaphore(value: 0)
    var launched: NSRunningApplication?
    var failure: Error?
    try StopMonitor.shared.ensureNotStopped()
    workspace.open([url], withApplicationAt: handler, configuration: configuration) { running, error in
        launched = running
        failure = error
        semaphore.signal()
    }
    let accepted = waitForDesktop(seconds: 10) { semaphore.wait(timeout: .now()) == .success }
    guard accepted, let launched, failure == nil else {
        throw CUError.failed("The app did not confirm the open request. Check for a window or dialog before retrying.")
    }
    return ["opened": true, "app": launched.localizedName ?? identifier ?? "", "pid": launched.processIdentifier,
            "fileURL": (url as NSURL).filePathURL?.absoluteString ?? url.absoluteString]
}

/// AppKit activation and AX actions can return before macOS finishes the transition.
func waitForDesktop(seconds: Double, _ condition: () -> Bool) -> Bool {
    let deadline = ProcessInfo.processInfo.systemUptime + seconds
    repeat {
        if condition() { return true }
        if StopMonitor.shared.stopped { return false }
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.025))
    } while ProcessInfo.processInfo.systemUptime < deadline
    return condition()
}

func isFrontmost(_ pid: pid_t) -> Bool {
    NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
}

func activateApp(pid: pid_t) throws -> [String: Any] {
    guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else {
        throw CUError.notFound("The app is no longer running.")
    }
    let alreadyFront = isFrontmost(pid)
    if !alreadyFront {
        try StopMonitor.shared.ensureNotStopped()
        _ = app.activate(options: .activateIgnoringOtherApps)
    }
    let focused = alreadyFront || waitForDesktop(seconds: 1.2) { isFrontmost(pid) }
    var result: [String: Any] = ["activated": focused, "focused": focused, "pid": pid,
                                 "outcome": focused ? (alreadyFront ? "unchanged" : "applied") : "not_applied"]
    if focused, AXIsProcessTrusted(),
       let window = elementAttribute(AXUIElementCreateApplication(pid), kAXFocusedWindowAttribute),
       let id = axWindowID(window) { result["windowId"] = id }
    return result
}
