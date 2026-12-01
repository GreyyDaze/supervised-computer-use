import AppKit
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

func activateApp(pid: pid_t) -> [String: Any] {
    let app = NSRunningApplication(processIdentifier: pid)
    let activated = app?.activate(options: .activateIgnoringOtherApps) ?? false
    return ["activated": activated, "pid": pid]
}
