import AppKit
import ApplicationServices
import CoreGraphics

/// Accessibility has window state and controls, while the public window list has numeric IDs.
/// Bind them by ID, never by title, geometry, or which window happens to be focused.
private typealias GetWindowID = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> Int32
private let getAXWindowID = dlsym(dlopen(nil, RTLD_NOW), "_AXUIElementGetWindow").map { unsafeBitCast($0, to: GetWindowID.self) }

func axWindowID(_ element: AXUIElement) -> CGWindowID? {
    var id: CGWindowID = 0
    guard getAXWindowID?(element, &id) == AXError.success.rawValue, id != kCGNullWindowID else { return nil }
    return id
}

private struct WindowDisplay {
    let id: CGDirectDisplayID
    let bounds: CGRect
    let workArea: CGRect

    static var connected: [WindowDisplay] {
        NSScreen.screens.compactMap { screen in
            guard let number = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else { return nil }
            let id = number.uint32Value
            let bounds = CGDisplayBounds(id)
            let visible = screen.visibleFrame
            // AX and CG use global top-left points; AppKit's work area uses bottom-left points.
            let workArea = CGRect(x: bounds.minX + visible.minX - screen.frame.minX,
                                  y: bounds.minY + screen.frame.maxY - visible.maxY,
                                  width: visible.width, height: visible.height)
            return WindowDisplay(id: id, bounds: bounds, workArea: workArea)
        }
    }

    static func containing(_ rect: CGRect?, from displays: [WindowDisplay]) -> WindowDisplay? {
        guard let rect else { return nil }
        var largest: CGFloat = 0
        var match: WindowDisplay?
        for display in displays {
            let overlap = display.bounds.intersection(rect)
            let area = overlap.width * overlap.height
            if area > largest {
                largest = area
                match = display
            }
        }
        return match
    }
}

private func sameBounds(_ a: CGRect, _ b: CGRect) -> Bool {
    abs(a.minX - b.minX) <= 1 && abs(a.minY - b.minY) <= 1 &&
        abs(a.width - b.width) <= 1 && abs(a.height - b.height) <= 1
}

private enum WindowPlacement: String {
    case center, left, right, top, bottom
    case topLeft = "top_left", topRight = "top_right", bottomLeft = "bottom_left", bottomRight = "bottom_right"

    func bounds(in area: CGRect, current: CGRect) -> CGRect {
        if self == .center {
            return CGRect(x: max(area.minX, area.midX - current.width / 2),
                          y: max(area.minY, area.midY - current.height / 2),
                          width: current.width, height: current.height)
        }
        let left = self == .left || self == .topLeft || self == .bottomLeft
        let right = self == .right || self == .topRight || self == .bottomRight
        let top = self == .top || self == .topLeft || self == .topRight
        let bottom = self == .bottom || self == .bottomLeft || self == .bottomRight
        let middleX = area.minX + floor(area.width / 2)
        let middleY = area.minY + floor(area.height / 2)
        let x = right ? middleX : area.minX
        let y = bottom ? middleY : area.minY
        return CGRect(x: x, y: y, width: (left ? middleX : area.maxX) - x,
                      height: (top ? middleY : area.maxY) - y)
    }
}

private struct ManagedWindow {
    let id: CGWindowID
    let pid: pid_t
    let element: AXUIElement

    var minimized: Bool? { attribute(element, kAXMinimizedAttribute) as? Bool }
    var fullScreen: Bool? { attribute(element, "AXFullScreen") as? Bool }
    var bounds: CGRect? { axBounds(element) }
    var focusedInApp: Bool {
        let app = AXUIElementCreateApplication(pid)
        guard let focused = elementAttribute(app, kAXFocusedWindowAttribute) else { return false }
        return CFEqual(element, focused) || axWindowID(focused) == id
    }
    var focused: Bool { isFrontmost(pid) && focusedInApp }

    var canClose: Bool {
        guard let button = elementAttribute(element, kAXCloseButtonAttribute) else { return false }
        return (attribute(button, kAXEnabledAttribute) as? Bool) != false
    }

    var hasDialog: Bool {
        func isDialog(_ candidate: AXUIElement) -> Bool {
            if attributeString(candidate, kAXRoleAttribute) == (kAXSheetRole as String) ||
                (attribute(candidate, kAXModalAttribute) as? Bool) == true { return true }
            // AppKit uses AXDialog for an ordinary window while it lives in the Dock.
            if (attribute(candidate, kAXMinimizedAttribute) as? Bool) == true { return false }
            let subrole = attributeString(candidate, kAXSubroleAttribute)
            return subrole == (kAXDialogSubrole as String) || subrole == (kAXSystemDialogSubrole as String)
        }
        if isDialog(element) { return true }
        if let sheets = attribute(element, "AXSheets") as? [AXUIElement], !sheets.isEmpty { return true }
        if childElements(element).contains(where: { attributeString($0, kAXRoleAttribute) == (kAXSheetRole as String) }) { return true }
        let app = AXUIElementCreateApplication(pid)
        return elementAttribute(app, kAXFocusedWindowAttribute).map(isDialog) ?? false
    }

    var isLive: Bool { attributeString(element, kAXRoleAttribute) == (kAXWindowRole as String) }
    var isOpen: Bool? {
        guard NSRunningApplication(processIdentifier: pid)?.isTerminated == false else { return false }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.4)
        let windows = attribute(app, kAXWindowsAttribute) as? [AXUIElement]
        return windows?.contains { CFEqual($0, element) }
    }

    func state(displays: [WindowDisplay], fallbackBounds: CGRect? = nil) -> [String: Any] {
        let bounds = bounds ?? fallbackBounds
        let display = WindowDisplay.containing(bounds, from: displays)
        let minimized = self.minimized
        let fullScreen = self.fullScreen
        let state: String
        if minimized == true { state = "minimized" }
        else if fullScreen == true { state = "full_screen" }
        else if let bounds, let display, sameBounds(bounds, display.workArea) { state = "maximized" }
        else { state = minimized == nil && fullScreen == nil ? "unknown" : "normal" }
        var result: [String: Any] = ["windowId": axWindowID(element) ?? id, "pid": pid, "state": state, "focused": focused]
        result["displayId"] = display.map { $0.id as Any } ?? NSNull()
        if let bounds {
            result["x"] = bounds.minX
            result["y"] = bounds.minY
            result["width"] = bounds.width
            result["height"] = bounds.height
        }
        return result
    }
}

final class WindowManagement {
    private var bindings: [UUID: (window: ManagedWindow, closeOnly: Bool)] = [:]
    private var bindingOrder: [UUID] = []
    private var previousBounds: [CGWindowID: (window: ManagedWindow, bounds: CGRect)] = [:]
    private var pendingClose: ManagedWindow?

    func list(approvedPids: Set<pid_t>, closeOnlyPids: Set<pid_t>, pid: pid_t?) -> [[String: Any]] {
        let displays = WindowDisplay.connected
        let visible = listWindows().filter { pid == nil || $0.pid == pid }
        let windows = approvedPids.filter { pid == nil || $0 == pid }.sorted().flatMap { managedWindows($0) }
        let byID = Dictionary(windows.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let visibleIDs = Set(visible.map(\.id))
        // Inspect only the close control of unapproved, visible windows. Do not expose their AX state.
        let closeOnlyOwners = Set(visible.map(\.pid)).intersection(closeOnlyPids).subtracting(approvedPids)
        let canRequestClose = Set(closeOnlyOwners.flatMap { owner in
            managedWindows(owner).filter { visibleIDs.contains($0.id) && $0.canClose && !$0.hasDialog }.map(\.id)
        })
        let onScreen = visible.map { window -> [String: Any] in
            if let managed = byID[window.id], managed.pid == window.pid {
                var result = window.json.merging(managed.state(displays: displays, fallbackBounds: window.bounds)) { _, new in new }
                result["accessible"] = true
                result["canClose"] = managed.canClose
                return result
            }
            var result = window.json
            result["canClose"] = canRequestClose.contains(window.id)
            result["state"] = "unknown"
            result["displayId"] = WindowDisplay.containing(window.bounds, from: displays).map { $0.id as Any } ?? NSNull()
            return result
        }
        let offScreen = windows.filter { !visibleIDs.contains($0.id) && ($0.minimized == true || $0.fullScreen == true) }.map { window in
            var result = window.state(displays: displays)
            result["owner"] = NSRunningApplication(processIdentifier: window.pid)?.localizedName ?? ""
            result["title"] = attributeString(window.element, kAXTitleAttribute) ?? ""
            result["accessible"] = true
            result["canClose"] = window.canClose
            return result
        }
        return onScreen + offScreen
    }

    func bind(id: CGWindowID, approvedPids: Set<pid_t>, closeOnlyPid: pid_t? = nil) throws -> [String: Any] {
        try ensureNoCloseDialog()
        let owner = windowOwner(id: id)
        let closeOnly = closeOnlyPid != nil
        if closeOnly {
            guard owner == closeOnlyPid else { throw CUError.notFound("The window or its owner changed before it could be approved.") }
        } else if let owner, !approvedPids.contains(owner) { return ["pid": owner] }
        guard AXIsProcessTrusted() else { throw CUError.permission("Accessibility is required to manage windows.") }
        guard getAXWindowID != nil else { throw CUError.failed("This macOS version could not match Accessibility windows to window IDs.") }
        let pids = owner.map { [$0] } ?? approvedPids.sorted()
        let matches = pids.flatMap { managedWindows($0).filter { $0.id == id } }
        guard matches.count == 1, let window = matches.first else {
            throw CUError.notFound("No unique, accessible window matches this ID. Use computer_list_windows to choose a current window in an approved app.")
        }
        if closeOnly, !window.canClose || window.hasDialog {
            throw CUError.failed("macOS does not expose an available close button for this window.")
        }
        let token = UUID()
        bindings[token] = (window, closeOnly)
        bindingOrder.append(token)
        if bindingOrder.count > 128 { bindings.removeValue(forKey: bindingOrder.removeFirst()) }
        return ["pid": window.pid, "windowToken": token.uuidString, "focusedInApp": window.focusedInApp,
                "title": attributeString(window.element, kAXTitleAttribute) ?? ""]
    }

    func ensureNoCloseDialog() throws {
        guard let window = pendingClose else { return }
        if window.hasDialog {
            throw CUError.permission("A window-close dialog is waiting for the user. Ask them to resolve it; do not press Save, Discard, or Cancel for them.")
        }
        pendingClose = nil
    }

    func run(_ method: String, params: [String: Any]) throws -> [String: Any] {
        let binding = try takeBinding(params)
        let window = binding.window
        let action = stringParam(params, "action") ?? ""
        guard !binding.closeOnly || method == "window_action" && action == "close" else {
            throw CUError.permission("This approval allows only closing this one window.")
        }
        guard !boolParam(params, "requireFocusedWindow") || window.focusedInApp else {
            throw CUError.permission("The System Settings window changed. Verify the current page before retrying.")
        }
        if !(method == "window_action" && action == "focus"), window.hasDialog {
            throw CUError.failed("An app dialog is open. Ask the user to resolve it before managing this window.")
        }

        let displays = WindowDisplay.connected
        switch method {
        case "window_action":
            return try perform(action, on: window, displays: displays)
        case "set_window_bounds":
            let current = try movableBounds(window)
            let fields = try ["x", "y", "width", "height"].map { key -> Double? in
                guard params[key] != nil else { return nil }
                guard let value = doubleParam(params, key), value.isFinite, abs(value) <= 1_000_000,
                      key == "x" || key == "y" || value >= 1 else { throw CUError.badRequest("Invalid \(key) in window bounds.") }
                return value
            }
            guard fields.contains(where: { $0 != nil }) else { throw CUError.badRequest("Specify at least one of x, y, width, or height.") }
            let desired = CGRect(x: fields[0] ?? current.minX, y: fields[1] ?? current.minY,
                                 width: fields[2] ?? current.width, height: fields[3] ?? current.height)
            return try setBounds(desired, from: current, on: window, displays: displays)
        case "place_window":
            guard let placement = stringParam(params, "placement").flatMap(WindowPlacement.init(rawValue:)) else {
                throw CUError.badRequest("Unknown window placement.")
            }
            let current = try movableBounds(window)
            let display = try chooseDisplay(params["displayId"], bounds: current, displays: displays)
            return try setBounds(placement.bounds(in: display.workArea, current: current), from: current, on: window, displays: displays)
        default:
            throw CUError.badRequest("Unknown window method.")
        }
    }

    func documentStatus(_ params: [String: Any]) throws -> [String: Any] {
        let binding = try takeBinding(params)
        guard !binding.closeOnly, let name = stringParam(params, "name") else {
            throw CUError.permission("The document window must belong to an approved app.")
        }
        return try checkDocument(binding.window.element, name: name, includes: stringArrayParam(params, "includes"))
    }

    private func takeBinding(_ params: [String: Any]) throws -> (window: ManagedWindow, closeOnly: Bool) {
        guard let token = stringParam(params, "windowToken").flatMap(UUID.init(uuidString:)),
              let binding = bindings.removeValue(forKey: token),
              Int(binding.window.id) == intParam(params, "windowId"), binding.window.isLive,
              axWindowID(binding.window.element) == binding.window.id else {
            throw CUError.notFound("The target window changed or closed. Use computer_list_windows to select it again.")
        }
        return binding
    }

    private func managedWindows(_ pid: pid_t) -> [ManagedWindow] {
        guard AXIsProcessTrusted() else { return [] }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.4)
        var elements = windowElements(app)
        // During a full-screen Space transition the real window can leave AXWindows briefly.
        // The focused or main window still exposes its actual ID; never substitute the animation window.
        for name in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
            if let element = elementAttribute(app, name), !elements.contains(where: { CFEqual($0, element) }) {
                elements.append(element)
            }
        }
        return elements.compactMap { element in
            AXUIElementSetMessagingTimeout(element, 0.4)
            guard let id = axWindowID(element), attributeString(element, kAXRoleAttribute) == (kAXWindowRole as String),
                  attributeString(element, kAXSubroleAttribute) != "AXUnknown" else { return nil }
            return ManagedWindow(id: id, pid: pid, element: element)
        }
    }

    private func perform(_ action: String, on window: ManagedWindow, displays: [WindowDisplay]) throws -> [String: Any] {
        switch action {
        case "focus":
            if window.focused { return result("unchanged", window, displays) }
            if window.minimized == true {
                try setAX(kAXMinimizedAttribute, on: window.element, value: kCFBooleanFalse, operation: "restore")
                guard waitForDesktop(seconds: 0.6, { window.minimized != true }) else {
                    return result("not_applied", window, displays, "The window stayed minimized.")
                }
            }
            _ = try activateApp(pid: window.pid)
            if !window.focused {
                try StopMonitor.shared.ensureNotStopped()
                // Some windows raise despite an AX error (notably during a Space transition).
                _ = AXUIElementPerformAction(window.element, kAXRaiseAction as CFString)
            }
            let focused = waitForDesktop(seconds: 1.2) { window.focused }
            return result(focused ? "applied" : "not_applied", window, displays, focused ? nil : "The requested window did not become frontmost.")
        case "minimize":
            if window.minimized == true { return result("unchanged", window, displays) }
            try pressButton(kAXMinimizeButtonAttribute, on: window)
            return verify(window, displays, "The window did not minimize.") { window.minimized == true }
        case "restore":
            if window.minimized == true {
                try setAX(kAXMinimizedAttribute, on: window.element, value: kCFBooleanFalse, operation: "restore")
                return verify(window, displays, "The window is still minimized.") { window.minimized == false }
            }
            let current = try movableBounds(window)
            guard let previous = previousBounds[window.id], CFEqual(previous.window.element, window.element) else {
                let display = WindowDisplay.containing(current, from: displays)
                if let display, sameBounds(current, display.workArea) {
                    return result("not_applied", window, displays, "No previous bounds are known. Set the desired bounds explicitly.")
                }
                return result("unchanged", window, displays)
            }
            return try setBounds(previous.bounds, from: current, on: window, displays: displays)
        case "maximize":
            let current = try movableBounds(window)
            let display = try chooseDisplay(nil, bounds: current, displays: displays)
            return try setBounds(display.workArea, from: current, on: window, displays: displays, remember: true)
        case "enter_full_screen", "exit_full_screen":
            let enabled = action == "enter_full_screen"
            guard let current = window.fullScreen else { throw CUError.failed("This window does not expose full-screen control.") }
            if current == enabled { return result("unchanged", window, displays) }
            guard window.minimized != true else { throw CUError.failed("Restore the minimized window first.") }
            try setAX("AXFullScreen", on: window.element, value: enabled ? kCFBooleanTrue : kCFBooleanFalse,
                      operation: enabled ? "enter full screen" : "exit full screen")
            _ = waitUntil(seconds: 2) { window.fullScreen == enabled && window.isOpen == true }
            return window.fullScreen == enabled
                ? result("applied", window, displays)
                : result("not_applied", window, displays, "The requested full-screen state was not verified.")
        case "close":
            try pressButton(kAXCloseButtonAttribute, on: window, waitForDialog: true)
            _ = waitUntil(seconds: 0.7) { window.hasDialog || window.isOpen == false }
            if window.hasDialog {
                pendingClose = window
                return result("needs_user", window, displays, "The app opened a dialog. Ask the user to resolve it before continuing.")
            }
            if window.isOpen == false {
                previousBounds.removeValue(forKey: window.id)
                return ["outcome": "closed", "window": NSNull()]
            }
            return result("not_applied", window, displays, "Closing was not verified. Check the window list before trying again.")
        default:
            throw CUError.badRequest("Unknown window action.")
        }
    }

    private func movableBounds(_ window: ManagedWindow) throws -> CGRect {
        guard window.minimized != true, window.fullScreen != true else {
            throw CUError.failed("Restore or exit full screen before moving or resizing this window.")
        }
        guard let bounds = window.bounds else { throw CUError.failed("This window does not expose its bounds.") }
        return bounds
    }

    private func chooseDisplay(_ requested: Any?, bounds: CGRect, displays: [WindowDisplay]) throws -> WindowDisplay {
        if let requested {
            guard let id = (requested as? NSNumber).flatMap({ CGDirectDisplayID(exactly: $0.int64Value) }),
                  let display = displays.first(where: { $0.id == id }) else {
                throw CUError.notFound("Display is not connected. Use computer_list_displays for a current display ID.")
            }
            return display
        }
        guard let display = WindowDisplay.containing(bounds, from: displays) ?? displays.first else {
            throw CUError.failed("No desktop display is available.")
        }
        return display
    }

    private func setBounds(_ desired: CGRect, from current: CGRect, on window: ManagedWindow,
                           displays: [WindowDisplay], remember: Bool = false) throws -> [String: Any] {
        if sameBounds(current, desired) { return result("unchanged", window, displays) }
        var size = desired.size
        var origin = desired.origin
        let position = AXValueCreate(.cgPoint, &origin)
        // Move first: an app can clamp the size relative to the window's current display or origin.
        let changes: [(name: String, value: AXValue?)] = [
            (kAXPositionAttribute, position),
            (kAXSizeAttribute, AXValueCreate(.cgSize, &size)),
        ].filter { name, _ in name == kAXSizeAttribute ? current.size != desired.size : current.origin != desired.origin }
        for (name, value) in changes {
            guard value != nil, isSettable(name, on: window.element) else { throw CUError.failed("The app does not let this window be moved or resized as requested.") }
        }
        for (name, value) in changes {
            guard let value else { continue }
            try StopMonitor.shared.ensureNotStopped()
            // Some apps clamp or return an error after applying part of a resize. Verify the real frame below.
            if AXUIElementSetAttributeValue(window.element, name as CFString, value) != .success { break }
        }
        if current.size != desired.size, let actual = window.bounds, actual.origin != desired.origin,
           let position, isSettable(kAXPositionAttribute, on: window.element) {
            // A resize can shift the top-left corner, or make a previously clamped move possible.
            try StopMonitor.shared.ensureNotStopped()
            _ = AXUIElementSetAttributeValue(window.element, kAXPositionAttribute as CFString, position)
        }
        _ = waitUntil(seconds: 0.4) { window.bounds.map { sameBounds($0, desired) } == true }
        guard let actual = window.bounds, !sameBounds(actual, current) else {
            return result("not_applied", window, displays, "The app did not apply the requested bounds.")
        }
        let matched = sameBounds(actual, desired)
        if remember {
            if previousBounds[window.id].map({ CFEqual($0.window.element, window.element) }) != true {
                if previousBounds.count >= 128, let oldID = previousBounds.keys.first {
                    previousBounds.removeValue(forKey: oldID)
                }
                previousBounds[window.id] = (window, current)
            }
        } else if matched {
            previousBounds.removeValue(forKey: window.id)
        }
        return matched ? result("applied", window, displays) : result("adjusted", window, displays, "The app applied different bounds. Use the observed bounds in this result.")
    }

    private func verify(_ window: ManagedWindow, _ displays: [WindowDisplay], _ message: String,
                        condition: () -> Bool) -> [String: Any] {
        waitUntil(seconds: 0.6, condition) ? result("applied", window, displays) : result("not_applied", window, displays, message)
    }

    private func result(_ outcome: String, _ window: ManagedWindow, _ displays: [WindowDisplay], _ message: String? = nil) -> [String: Any] {
        var value: [String: Any] = ["outcome": outcome, "window": window.state(displays: displays)]
        value["message"] = message
        return value
    }

    private func waitUntil(seconds: Double, _ condition: () -> Bool) -> Bool {
        let deadline = ProcessInfo.processInfo.systemUptime + seconds
        repeat {
            if condition() { return true }
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.035))
        } while ProcessInfo.processInfo.systemUptime < deadline
        return condition()
    }

    private func isSettable(_ attribute: String, on element: AXUIElement) -> Bool {
        var writable = DarwinBoolean(false)
        return AXUIElementIsAttributeSettable(element, attribute as CFString, &writable) == .success && writable.boolValue
    }

    private func setAX(_ attribute: String, on element: AXUIElement, value: CFTypeRef, operation: String) throws {
        guard isSettable(attribute, on: element) else { throw axFailure(.attributeUnsupported, operation: operation) }
        try StopMonitor.shared.ensureNotStopped()
        let status = AXUIElementSetAttributeValue(element, attribute as CFString, value)
        guard status == .success || status == .cannotComplete else { throw axFailure(status, operation: operation) }
    }

    private func pressButton(_ attribute: String, on window: ManagedWindow, waitForDialog: Bool = false) throws {
        let control = attribute == kAXCloseButtonAttribute ? "close" : "minimize"
        guard let button = elementAttribute(window.element, attribute),
              (Self.isEnabled(button)) else {
            throw CUError.failed("This window has no enabled \(control) button.")
        }
        try performAX(kAXPressAction, on: button, operation: control, acceptPending: waitForDialog)
    }

    private static func isEnabled(_ element: AXUIElement) -> Bool {
        (attribute(element, kAXEnabledAttribute) as? Bool) != false
    }

    private func performAX(_ action: String, on element: AXUIElement, operation: String, acceptPending: Bool = false) throws {
        try StopMonitor.shared.ensureNotStopped()
        let status = AXUIElementPerformAction(element, action as CFString)
        guard status == .success || (acceptPending && status == .cannotComplete) else {
            throw axFailure(status, operation: operation)
        }
    }

    private func axFailure(_ status: AXError, operation: String) -> CUError {
        switch status {
        case .invalidUIElement:
            return .notFound("The window or its control changed. Use computer_list_windows to select a current window.")
        case .actionUnsupported, .attributeUnsupported, .notImplemented:
            return .failed("The app does not support the \(operation) operation for this window.")
        case .cannotComplete:
            return .failed("The app did not confirm the \(operation) request. Check the current state with computer_list_windows before retrying.")
        default:
            return .failed("macOS could not complete the \(operation) request (Accessibility error \(status.rawValue)). Check the current state with computer_list_windows.")
        }
    }
}
