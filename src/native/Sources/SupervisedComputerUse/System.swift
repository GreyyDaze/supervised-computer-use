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
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.activates = true
    if let identifier {
        guard let app = applicationURL(identifier) else {
            throw CUError.notFound("Could not find app '\(identifier)'. Use its name or bundle id.")
        }
        let semaphore = DispatchSemaphore(value: 0)
        var launched: NSRunningApplication?
        var failure: Error?
        workspace.open([url], withApplicationAt: app, configuration: configuration) { running, error in
            launched = running
            failure = error
            semaphore.signal()
        }
        let deadline = Date().addingTimeInterval(10)
        while semaphore.wait(timeout: .now() + 0.05) == .timedOut {
            if Date() > deadline { break }
            RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
        }
        guard launched != nil, failure == nil else {
            throw CUError.failed("The app did not open the named file. Check the window or any dialog before retrying.")
        }
        return ["opened": true, "app": identifier]
    }
    guard workspace.open(url) else {
        throw CUError.failed("The default app could not open the named file. Pass an app name instead.")
    }
    return ["opened": true, "app": NSNull()]
}

/// Quick Look is a panel rather than an app: qlmanage opens it, then exits without blocking.
func openQuickLook(_ url: URL) throws -> [String: Any] {
    guard FileManager.default.fileExists(atPath: url.path) else {
        throw CUError.notFound("The named file is no longer on disk. Observe the file list again.")
    }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/qlmanage")
    process.arguments = ["-p", url.path]
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    do { try process.run() } catch {
        throw CUError.failed("Quick Look could not be opened. Try a named app instead.")
    }
    return ["opened": true, "app": "Quick Look"]
}

func activateApp(pid: pid_t) -> [String: Any] {
    let app = NSRunningApplication(processIdentifier: pid)
    let activated = app?.activate(options: .activateIgnoringOtherApps) ?? false
    return ["activated": activated, "pid": pid]
}
