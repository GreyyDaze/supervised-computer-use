import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

// Before anything else: run as our own responsible process (see SelfResponsible.swift).
relaunchAsOwnResponsibleProcess()

let axStore = AXStore()
let frameStore = FrameStore()
let permissionChanges = PermissionChanges()
let windowManagement = WindowManagement()

/// Methods that send input or mutate a window. All are refused after the user presses Esc.
let inputMethods: Set<String> = ["click", "click_ref", "drag", "type_text", "press_key", "scroll", "ax_action",
                                 "edit_text", "open_item_in_app", "window_action", "set_window_bounds", "place_window"]

func handle(_ method: String, _ params: [String: Any]) throws -> [String: Any] {
    if inputMethods.contains(method) {
        try StopMonitor.shared.ensureNotStopped()
        // Without Accessibility, macOS silently drops posted events: refuse instead of reporting "ok".
        guard AXIsProcessTrusted() else {
            throw CUError.permission(
                "Accessibility is not granted, so macOS would silently drop this input. "
                + "Stop and tell the user to run /supervised-computer-use check in OpenCode, which walks them through turning on "
                + "\"\((permissionHolder() as NSString).lastPathComponent.replacingOccurrences(of: ".app", with: ""))\". "
                + "Never open or change these settings yourself.")
        }
    }
    if inputMethods.contains(method) || method == "launch_app" || method == "activate_app" {
        try windowManagement.ensureNoCloseDialog()
    }
    switch method {
    case "permissions":
        // Without the permission macOS still returns an image (wallpaper and menu bar only),
        // so a non-nil capture proves nothing on its own: it must also be granted.
        let granted = CGPreflightScreenCaptureAccess()
        // Capture only when granted: a capture attempt without permission shows macOS's prompt.
        let probe = granted && CGDisplayCreateImage(CGMainDisplayID()) != nil
        let trusted = AXIsProcessTrusted()
        let holder = permissionHolder()
        var report: [String: Any] = [
            "axTrusted": trusted,
            "screenRecordingAvailable": probe,
            // What macOS reports as granted. Granted but not available means macOS is blocking
            // the capture anyway (e.g. waiting for the user to re-confirm), not a missing grant.
            "screenRecordingGranted": granted,
            "escStopAvailable": StopMonitor.shared.available,
            "permissionHolder": holder,
        ]
        if boolParam(params, "setup") {
            report["permissionEntries"] = launcherPermissionEntries(
                holder: holder, accessibilityMissing: !trusted, screenRecordingMissing: !probe
            )
            report["screenRecordingMayHaveOldEntry"] = screenRecordingMayHaveOldEntry(holder: holder, available: probe)
        }
        return report

    case "request_permission":
        // Asks macOS to list the responsible app under this permission (switch off) and show
        // the system's own prompt. It never grants anything: only the user can switch it on.
        switch stringParam(params, "kind") ?? "" {
        case "accessibility":
            let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
            return ["kind": "accessibility", "granted": AXIsProcessTrustedWithOptions(options)]
        case "screen_recording":
            return ["kind": "screen_recording", "granted": CGRequestScreenCaptureAccess()]
        default:
            throw CUError.badRequest("request_permission requires kind: accessibility | screen_recording.")
        }

    case "stop_status":
        return StopMonitor.shared.status

    case "set_stop_armed":
        StopMonitor.shared.setArmed(boolParam(params, "armed"))
        return StopMonitor.shared.status

    case "resume":
        StopMonitor.shared.resume()
        return StopMonitor.shared.status

    case "host_app":
        return hostAppInfo()

    case "hide_apps":
        return hideApps((params["pids"] as? [Any])?.compactMap { ($0 as? NSNumber)?.intValue } ?? [])

    case "unhide_apps":
        return unhideApps((params["pids"] as? [Any])?.compactMap { ($0 as? NSNumber)?.intValue } ?? [])

    case "list_apps":
        return ["apps": runningApps()]

    case "window_title":
        guard let pid = intParam(params, "pid").flatMap({ pid_t(exactly: $0) }) else {
            throw CUError.badRequest("window_title requires `pid`.")
        }
        return ["title": axWindowTitle(pid) ?? NSNull()]

    case "focused_element":
        return focusedElementInfo(pid: intParam(params, "pid").flatMap({ pid_t(exactly: $0) }))

    case "selected_items":
        guard let pid = intParam(params, "pid").flatMap({ pid_t(exactly: $0) }) else {
            throw CUError.badRequest("selected_items requires `pid`.")
        }
        return try selectedItems(pid: pid, store: axStore, stateID: stringParam(params, "stateId"), ref: stringParam(params, "ref"))

    case "menu_info":
        guard let pid = intParam(params, "pid").flatMap({ pid_t(exactly: $0) }) else {
            throw CUError.badRequest("menu_info requires `pid`.")
        }
        return menuInfo(pid: pid, key: stringParam(params, "key"), modifiers: stringArrayParam(params, "modifiers")).facts

    case "frontmost_app":
        return frontmostApp()

    case "list_displays":
        return ["displays": listDisplays()]

    case "list_windows":
        if boolParam(params, "includeState") {
            let approved = (params["approvedPids"] as? [Int] ?? []).compactMap { pid_t(exactly: $0) }
            let closeOnly = (params["closeOnlyPids"] as? [Int] ?? []).compactMap { pid_t(exactly: $0) }
            let pid = intParam(params, "pid").flatMap { pid_t(exactly: $0) }
            return ["windows": windowManagement.list(approvedPids: Set(approved), closeOnlyPids: Set(closeOnly), pid: pid)]
        }
        return ["windows": windowListJSON()]

    case "window_ids":
        return ["windowIds": try existingWindowIDs()]

    case "window_target":
        guard let id = intParam(params, "windowId").flatMap({ CGWindowID(exactly: $0) }), id != kCGNullWindowID else {
            throw CUError.badRequest("window_target requires a valid windowId from computer_list_windows.")
        }
        let approved = (params["approvedPids"] as? [Int] ?? []).compactMap { pid_t(exactly: $0) }
        let closeOnlyPid = intParam(params, "closeOnlyPid").flatMap { pid_t(exactly: $0) }
        return try windowManagement.bind(id: id, approvedPids: Set(approved), closeOnlyPid: closeOnlyPid)

    case "item_window":
        return itemWindow(params)

    case "document_status":
        return try windowManagement.documentStatus(params)

    case "window_action", "set_window_bounds", "place_window":
        defer {
            axStore.reset()
            _ = frameStore.prune(keepRecent: 0)
        }
        return try windowManagement.run(method, params: params)

    case "capture_window":
        guard let windowID = intParam(params, "windowId").flatMap({ CGWindowID(exactly: $0) }) else {
            throw CUError.badRequest("capture_window requires an integer `windowId`.")
        }
        return try screenshotResponse(params, store: frameStore, windowID: windowID) {
            try captureWindow(windowId: windowID, maxDimension: intParam(params, "maxDimension"),
                              store: frameStore, includeFloating: boolParam(params, "includeFloating", default: true))
        }

    case "launch_app":
        guard let identifier = stringParam(params, "identifier") else {
            throw CUError.badRequest("launch_app requires `identifier`.")
        }
        return try launchApp(identifier)

    case "open_item_in_app":
        guard let checked = params["expectedItem"] as? [String: Any],
              let stateId = stringParam(checked, "stateId"), let ref = stringParam(checked, "ref"),
              let name = stringParam(checked, "name"),
              let pid = intParam(params, "targetPID").flatMap({ pid_t(exactly: $0) }) else {
            throw CUError.badRequest("open_item_in_app requires stateId, ref, name, and targetPID.")
        }
        let mode = stringParam(params, "mode") ?? "default"
        if mode == "preview" {
            return try previewFinderItem(pid: pid, store: axStore, stateID: stateId, ref: ref, name: name,
                                         useSpace: boolParam(params, "quickLookSpace"), expectedURL: stringParam(params, "expectedFileURL"))
        }
        let row = try verifySelectedItem(pid: pid, store: axStore, stateID: stateId, ref: ref)
        let url = try selectedFileURL(row, name: name)
        _ = try verifySelectedItem(pid: pid, store: axStore, stateID: stateId, ref: ref)
        let app = stringParam(params, "appName") ?? (mode == "edit" ? "TextEdit" : nil)
        return try openFileURL(url, in: app)

    case "activate_app":
        guard let pid = intParam(params, "pid").flatMap({ pid_t(exactly: $0) }) else {
            throw CUError.badRequest("activate_app requires `pid`.")
        }
        return try activateApp(pid: pid)

    case "prune_frames":
        return ["removed": frameStore.prune(keepRecent: intParam(params, "keepRecent") ?? 3)]

    case "record_start":
        return try recorder.start(
            directory: stringParam(params, "directory") ?? "/tmp/computer-use-frames",
            fps: intParam(params, "fps") ?? 10
        )

    case "record_stop":
        return recorder.stop()

    case "record_status":
        return recorder.status()

    case "record_render":
        return try recorder.render(output: stringParam(params, "output") ?? "/tmp/computer-use-session.mp4")

    case "get_app_state":
        guard let pid = intParam(params, "pid") else {
            throw CUError.badRequest("get_app_state requires an integer `pid`.")
        }
        // scratch: a read for the safety gate that must not invalidate the agent's refs.
        let state = try appState(
            pid: pid_t(pid),
            store: boolParam(params, "scratch") ? AXStore() : axStore,
            maxDepth: intParam(params, "maxDepth") ?? 6,
            maxNodes: intParam(params, "maxNodes") ?? 300
        )
        var result: [String: Any] = [
            "stateId": state.stateID,
            "nodes": state.nodes,
            "roots": state.roots,
        ]
        if let focusedRoot = state.focusedRoot { result["focusedRoot"] = focusedRoot }
        if boolParam(params, "includeScreenshot") {
            let displayID = intParam(params, "displayId").flatMap { CGDirectDisplayID(exactly: $0) }
            let screenshot = try screenshotResponse(params, store: frameStore, pid: pid_t(pid)) {
                try captureDisplay(displayID: displayID, maxDimension: intParam(params, "maxDimension"), store: frameStore)
            }
            result.merge(screenshot) { _, new in new }
        }
        return result

    case "element_frame":
        guard let ref = stringParam(params, "ref") else {
            throw CUError.badRequest("element_frame requires `ref`.")
        }
        return try elementFrameByRef(store: axStore, stateID: stringParam(params, "stateId"), ref: ref)

    case "element_text":
        guard let ref = stringParam(params, "ref") else {
            throw CUError.badRequest("element_text requires `ref`.")
        }
        return try elementText(
            store: axStore, stateID: stringParam(params, "stateId"), ref: ref,
            maxChars: min(intParam(params, "maxChars") ?? 20_000, 100_000)
        )

    case "scroll_to_visible":
        guard let ref = stringParam(params, "ref") else {
            throw CUError.badRequest("scroll_to_visible requires `ref`.")
        }
        return try scrollToVisible(store: axStore, stateID: stringParam(params, "stateId"), ref: ref)

    case "focus_element":
        guard let ref = stringParam(params, "ref") else {
            throw CUError.badRequest("focus_element requires `ref`.")
        }
        return try focusElement(store: axStore, stateID: stringParam(params, "stateId"), ref: ref)

    case "click_ref":
        guard let ref = stringParam(params, "ref") else {
            throw CUError.badRequest("click_ref requires `ref`.")
        }
        return try clickRef(
            store: axStore,
            stateID: stringParam(params, "stateId"),
            ref: ref,
            button: stringParam(params, "button") ?? "left",
            count: intParam(params, "count") ?? 1,
            modifiers: stringArrayParam(params, "modifiers"),
            targetPID: intParam(params, "targetPID").flatMap({ pid_t(exactly: $0) })
        )

    case "ax_action":
        guard let ref = stringParam(params, "ref"), let action = stringParam(params, "action") else {
            throw CUError.badRequest("ax_action requires `ref` and `action`.")
        }
        return try performAXAction(
            store: axStore,
            stateID: stringParam(params, "stateId"),
            ref: ref,
            action: action,
            value: stringParam(params, "value"),
            replaceEntireText: boolParam(params, "replaceEntireText")
        )

    case "edit_text":
        return try editText(store: axStore, params: params)

    case "capture_display":
        let displayID = intParam(params, "displayId").flatMap { CGDirectDisplayID(exactly: $0) }
        return try screenshotResponse(params, store: frameStore) {
            try captureDisplay(displayID: displayID, maxDimension: intParam(params, "maxDimension"), store: frameStore)
        }

    case "reveal_screenshot_text":
        guard let frameID = stringParam(params, "frameId"), let ids = params["allow"] as? [Int] else {
            throw CUError.badRequest("A screenshot frame and its approved text boxes are required.")
        }
        return ["screenshot": try frameStore.revealText(frameID: frameID, ids: Set(ids))]

    case "zoom":
        guard let frameId = stringParam(params, "frameId"),
              let x = doubleParam(params, "x"), let y = doubleParam(params, "y"),
              let width = doubleParam(params, "width"), let height = doubleParam(params, "height"),
              let frame = frameStore.get(frameId) else {
            throw CUError.badRequest("zoom requires `frameId`, `x`, `y`, `width`, `height`.")
        }
        let zoomed = try zoomFrame(
            frame: frame, x: x, y: y, width: width, height: height,
            maxDimension: intParam(params, "maxDimension"), store: frameStore
        )
        return ["screenshot": zoomed.png, "frame": zoomed.metadata]

    case "grid":
        guard let frameId = stringParam(params, "frameId"), let frame = frameStore.get(frameId) else {
            throw CUError.notFound("Unknown frame. Capture a new screenshot first.")
        }
        let gridded = try gridFrame(
            frame: frame,
            rows: intParam(params, "rows") ?? 6,
            columns: intParam(params, "columns") ?? 6,
            store: frameStore
        )
        return ["screenshot": gridded.png, "frame": gridded.metadata]

    case "ocr":
        guard let frameId = stringParam(params, "frameId"), let frame = frameStore.get(frameId) else {
            throw CUError.notFound("Unknown frame. Capture a new screenshot first.")
        }
        let results = try recognizeText(in: frame)
        return [
            "text": results.map(\.text),
            "boxes": results.map { ["text": $0.text, "x": $0.x, "y": $0.y, "width": $0.width, "height": $0.height, "confidence": $0.confidence] },
            "frameId": frameId,
        ]

    case "find_text":
        guard let frameId = stringParam(params, "frameId"), let frame = frameStore.get(frameId),
              let query = stringParam(params, "query") else {
            throw CUError.notFound("find_text requires a live `frameId` and a `query`.")
        }
        return [
            "matches": try findText(
                in: frame,
                query: query,
                exact: boolParam(params, "exact"),
                maxResults: intParam(params, "maxResults") ?? 5
            )
        ]

    case "element_at_point":
        guard let frameId = stringParam(params, "frameId"), let frame = frameStore.get(frameId),
              let x = doubleParam(params, "x"), let y = doubleParam(params, "y") else {
            throw CUError.badRequest("element_at_point requires `frameId`, `x`, `y`.")
        }
        return try elementAtPoint(frame: frame, x: x, y: y)

    case "clipboard_read":
        return clipboardRead()

    case "clipboard_write":
        guard let text = stringParam(params, "text") else {
            throw CUError.badRequest("clipboard_write requires `text`.")
        }
        return clipboardWrite(text)

    case "click":
        guard let frameId = stringParam(params, "frameId"),
              let x = doubleParam(params, "x"),
              let y = doubleParam(params, "y") else {
            throw CUError.badRequest("click requires `frameId`, `x`, and `y`.")
        }
        guard let frame = frameStore.get(frameId) else {
            throw CUError.notFound("Unknown or expired frame \(frameId). Capture a new screenshot first.")
        }
        let point = try point(for: frame, x: x, y: y)
        try click(
            at: point,
            button: stringParam(params, "button") ?? "left",
            count: intParam(params, "count") ?? 1,
            modifiers: stringArrayParam(params, "modifiers"),
            targetPID: intParam(params, "targetPID").flatMap({ pid_t(exactly: $0) })
        )
        return ["ok": true, "frameId": frameId, "x": point.x, "y": point.y]

    case "drag":
        guard let frameId = stringParam(params, "frameId"),
              let x1 = doubleParam(params, "x1"), let y1 = doubleParam(params, "y1"),
              let x2 = doubleParam(params, "x2"), let y2 = doubleParam(params, "y2") else {
            throw CUError.badRequest("drag requires `frameId`, `x1`, `y1`, `x2`, `y2`.")
        }
        guard let frame = frameStore.get(frameId) else {
            throw CUError.notFound("Unknown or expired frame \(frameId).")
        }
        drag(
            from: try point(for: frame, x: x1, y: y1),
            to: try point(for: frame, x: x2, y: y2),
            targetPID: intParam(params, "targetPID").flatMap({ pid_t(exactly: $0) })
        )
        try StopMonitor.shared.ensureNotStopped() // report a drag cut short by Esc
        return ["ok": true]

    case "type_text":
        guard let text = stringParam(params, "text") else {
            throw CUError.badRequest("type_text requires a `text` string.")
        }
        let targetPID = intParam(params, "targetPID").flatMap({ pid_t(exactly: $0) })
        let via = stringParam(params, "via") ?? "unicode"
        if via == "keys" {
            try typeKeyText(text, targetPID: targetPID)
        } else {
            typeText(text, targetPID: targetPID)
        }
        return ["ok": true, "length": text.count, "via": via]

    case "press_key":
        guard let combo = stringParam(params, "key") else {
            throw CUError.badRequest("press_key requires a `key` string, e.g. cmd+s.")
        }
        let targetPID = intParam(params, "targetPID").flatMap { pid_t(exactly: $0) }
        if let expected = params["expectedItem"] {
            guard let item = expected as? [String: Any], let targetPID,
                  let stateId = stringParam(item, "stateId"), let ref = stringParam(item, "ref") else {
                throw CUError.badRequest("Checking the selected item requires its stateId, ref and the target PID.")
            }
            let row = try verifySelectedItem(pid: targetPID, store: axStore, stateID: stateId, ref: ref)
            try StopMonitor.shared.ensureNotStopped()
            if combo == "cmd+o", let name = stringParam(item, "name"), try openFinderFile(row, pid: targetPID, name: name) {
                return ["ok": true, "key": combo, "dispatchedVia": "finder_open_menu"]
            }
        }
        try pressKey(combo, targetPID: targetPID)
        return ["ok": true, "key": combo]

    case "scroll":
        guard let delta = intParam(params, "delta") else {
            throw CUError.badRequest("scroll requires an integer `delta`.")
        }
        scroll(delta: Int32(delta), targetPID: intParam(params, "targetPID").flatMap({ pid_t(exactly: $0) }))
        return ["ok": true, "delta": delta]

    case "cursor_position":
        return cursorPosition()

    default:
        throw CUError.badRequest("Unknown method `\(method)`.")
    }
}

// Start the Esc watcher early so `permissions` can report whether it works. It consumes nothing
// until the core arms it for an approved session. Only with Accessibility: without it, creating
// the keyboard tap makes macOS show its Accessibility prompt again on every helper start (the
// permission guide can launch fresh helpers after changes). Arming starts it later.
if AXIsProcessTrusted() { StopMonitor.shared.start() }

// Line-delimited JSON over stdio. The TypeScript server owns the MCP
// protocol; this helper only knows about the native machine.
while let line = readLine(strippingNewline: true) {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    // The main thread blocks in readLine, so AppKit never processes its notifications:
    // NSWorkspace's running-app list and frontmost app would stay frozen at the first call.
    // Drain pending updates before every request so the gate sees the real apps.
    for _ in 0..<50 {
        if CFRunLoopRunInMode(.defaultMode, 0, true) != .handledSource { break }
    }

    var id = -1
    do {
        guard let data = trimmed.data(using: .utf8),
              let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let requestID = object["id"] as? Int,
              let method = object["method"] as? String else {
            throw CUError.badRequest("Expected {\"id\": Int, \"method\": String, \"params\": Object}.")
        }
        id = requestID
        let params = object["params"] as? [String: Any] ?? [:]
        if method == "watch_permissions" {
            try permissionChanges.watch(requestID: id, after: intParam(params, "after"))
        } else {
            emit(.ok(id, try handle(method, params)))
        }
    } catch let error as CUError {
        emit(.err(id, error))
    } catch {
        emit(.err(id, .failed(error.localizedDescription)))
    }
}
