import AppKit
import ApplicationServices

struct AXNodeRefs {
    var stateID: String
    var nodes: [[String: Any]]
    var roots: [String]
    var focusedRoot: String?
}

/// Holds AXUIElement references for one observed state. Refs from an older
/// state are rejected so a click can never target a stale element.
final class AXStore {
    private var elements: [String: AXUIElement] = [:]
    private var counter = 0
    private(set) var stateID = UUID().uuidString

    func reset() {
        elements.removeAll()
        counter = 0
        stateID = UUID().uuidString
    }

    func element(_ ref: String) -> AXUIElement? {
        elements[ref]
    }

    @discardableResult
    func store(_ element: AXUIElement) -> String {
        counter += 1
        let ref = "e\(counter)"
        elements[ref] = element
        return ref
    }
}

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else {
        return nil
    }
    return value
}

func attributeString(_ element: AXUIElement, _ name: String) -> String? {
    guard let value = attribute(element, name) else { return nil }
    if let text = value as? String { return text }
    if let number = value as? NSNumber { return number.stringValue }
    return nil
}

func childElements(_ element: AXUIElement) -> [AXUIElement] {
    guard let value = attribute(element, kAXChildrenAttribute) else { return [] }
    return value as? [AXUIElement] ?? []
}

func windowElements(_ app: AXUIElement) -> [AXUIElement] {
    guard let value = attribute(app, kAXWindowsAttribute) else { return [] }
    return value as? [AXUIElement] ?? []
}

private func isFinderFileList(_ element: AXUIElement) -> Bool {
    attributeString(element, kAXRoleAttribute) == "AXOutline" && attributeString(element, kAXIdentifierAttribute) == "ListView"
}

func axBounds(_ element: AXUIElement) -> CGRect? {
    guard let position = attribute(element, kAXPositionAttribute), CFGetTypeID(position) == AXValueGetTypeID(),
          let size = attribute(element, kAXSizeAttribute), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
    var origin = CGPoint.zero
    var dimensions = CGSize.zero
    guard AXValueGetValue(position as! AXValue, .cgPoint, &origin),
          AXValueGetValue(size as! AXValue, .cgSize, &dimensions) else { return nil }
    return CGRect(origin: origin, size: dimensions)
}

private func walk(
    _ element: AXUIElement,
    store: AXStore,
    depth: Int,
    maxDepth: Int,
    maxNodes: Int,
    finder: Bool = false,
    menubar: Bool = false,
    nodes: inout [[String: Any]]
) -> String? {
    guard nodes.count < maxNodes else { return nil }
    let ref = store.store(element)

    var node: [String: Any] = [
        "ref": ref,
        "role": attributeString(element, kAXRoleAttribute) ?? "unknown",
    ]
    if menubar { node["menubar"] = true }
    if let title = attributeString(element, kAXTitleAttribute) { node["title"] = String(title.prefix(200)) }
    if let description = attributeString(element, kAXDescriptionAttribute) { node["description"] = String(description.prefix(200)) }
    if let value = attributeString(element, kAXValueAttribute) { node["value"] = String(value.prefix(200)) }
    // A slider's real range, so the agent reads it instead of guessing from the track.
    if ["AXSlider", "AXIncrementor", "AXStepper", "AXProgressIndicator", "AXScrollBar"].contains(node["role"] as? String ?? "") {
        if let minValue = number(attribute(element, kAXMinValueAttribute)) { node["minValue"] = minValue }
        if let maxValue = number(attribute(element, kAXMaxValueAttribute)) { node["maxValue"] = maxValue }
        if let value = number(attribute(element, kAXValueAttribute)) { node["numberValue"] = value }
    }
    // Safety gate inputs: subrole (password fields), disabled controls, the selected sidebar row.
    if let subrole = attributeString(element, kAXSubroleAttribute) { node["subrole"] = subrole }
    if let enabled = attribute(element, kAXEnabledAttribute) as? Bool, !enabled { node["enabled"] = false }
    if let selected = attribute(element, kAXSelectedAttribute) as? Bool, selected { node["selected"] = true }
    if finder, node["role"] as? String == "AXOutline", isFinderFileList(element) { node["finderFileList"] = true }

    if depth < maxDepth, nodes.count < maxNodes {
        var children: [String] = []
        for child in childElements(element) {
            if nodes.count >= maxNodes { break }
            if let childRef = walk(child, store: store, depth: depth + 1, maxDepth: maxDepth, maxNodes: maxNodes, finder: finder, menubar: menubar, nodes: &nodes) {
                children.append(childRef)
            }
        }
        node["children"] = children
    }

    nodes.append(node)
    return ref
}

func runningApps() -> [[String: Any]] {
    NSWorkspace.shared.runningApplications
        .filter { $0.activationPolicy == .regular }
        .compactMap { app in
            let version = app.bundleURL
                .flatMap { Bundle(url: $0) }
                .flatMap { $0.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String }
            return [
                "name": app.localizedName ?? "",
                "pid": app.processIdentifier,
                "bundleId": app.bundleIdentifier ?? "",
                "version": version ?? "",
            ]
        }
        .sorted { ($0["name"] as? String ?? "") < ($1["name"] as? String ?? "") }
}

func appState(
    pid: pid_t,
    store: AXStore,
    maxDepth: Int,
    maxNodes: Int
) throws -> AXNodeRefs {
    guard AXIsProcessTrusted() else {
        throw CUError.permission("Accessibility permission is not granted to this process.")
    }
    store.reset()
    let app = AXUIElementCreateApplication(pid)
    let finder = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.apple.finder"
    let focused = elementAttribute(app, kAXFocusedWindowAttribute)
    var windows = windowElements(app)
    // Background windows shouldn't use the entire observation budget before the working window.
    if let focused {
        windows.removeAll { sameAXWindow($0, focused) }
        windows.insert(focused, at: 0)
    }
    var nodes: [[String: Any]] = []
    let roots = windows.compactMap {
        walk($0, store: store, depth: 0, maxDepth: maxDepth, maxNodes: maxNodes, finder: finder, nodes: &nodes)
    }
    // The menu bar lives outside the windows, so include it as searchable controls (marked
    // `menubar` so it is not shown as part of the watched window tree).
    if let bar = elementAttribute(app, kAXMenuBarAttribute), AXIsProcessTrusted() {
        var menuNodes: [[String: Any]] = []
        _ = walk(bar, store: store, depth: 0, maxDepth: 4, maxNodes: 300, menubar: true, nodes: &menuNodes)
        nodes.append(contentsOf: menuNodes)
    }
    return AXNodeRefs(stateID: store.stateID, nodes: nodes, roots: roots, focusedRoot: focused == nil ? nil : roots.first)
}

func performAXAction(store: AXStore, stateID: String?, ref: String, action: String, value: String?, replaceEntireText: Bool) throws -> [String: Any] {
    if let stateID, stateID != store.stateID {
        throw CUError.notFound("Stale state. Call get_app_state again and use a fresh ref.")
    }
    guard let element = store.element(ref) else {
        throw CUError.notFound("Unknown element ref \(ref). Call get_app_state first.")
    }

    switch action {
    case "press":
        guard AXUIElementPerformAction(element, kAXPressAction as CFString) == .success else {
            throw CUError.failed("AX press failed on \(ref).")
        }
    case "set_value":
        guard let value else {
            throw CUError.badRequest("set_value requires a `value` string.")
        }
        return try setElementValue(element, ref: ref, value: value, replaceEntireText: replaceEntireText)
    case "confirm":
        guard AXUIElementPerformAction(element, kAXConfirmAction as CFString) == .success else {
            throw CUError.failed("AX confirm failed on \(ref).")
        }
    case "select_finder_row":
        try selectFinderRow(element)
    default:
        throw CUError.badRequest("Unknown AX action \(action). Use press, set_value, or confirm.")
    }
    return ["ok": true, "ref": ref, "action": action]
}

/// Resolve an element ref to its global frame. Element refs come from
/// get_app_state and are bound to that state's stateId.
func elementFrameByRef(store: AXStore, stateID: String?, ref: String) throws -> [String: Any] {
    if let stateID, stateID != store.stateID {
        throw CUError.notFound("Stale state. Call get_app_state again and use a fresh ref.")
    }
    guard let element = store.element(ref) else {
        throw CUError.notFound("Unknown element ref \(ref). Call get_app_state first.")
    }
    guard let bounds = axBounds(element) else {
        throw CUError.notFound("Element \(ref) has no position/size attributes.")
    }
    return [
        "ref": ref,
        "x": bounds.origin.x,
        "y": bounds.origin.y,
        "width": bounds.width,
        "height": bounds.height,
        "centerX": bounds.midX,
        "centerY": bounds.midY,
    ]
}

/// Click an AX element by ref using its real frame. Bridges semantic
/// targeting and pointer input for controls that ignore AXPress.
func clickRef(
    store: AXStore,
    stateID: String?,
    ref: String,
    button: String,
    count: Int,
    modifiers: [String],
    targetPID: pid_t?
) throws -> [String: Any] {
    let frame = try elementFrameByRef(store: store, stateID: stateID, ref: ref)
    let center = CGPoint(
        x: number(frame["centerX"]) ?? 0,
        y: number(frame["centerY"]) ?? 0
    )
    try click(at: center, button: button, count: count, modifiers: modifiers, targetPID: targetPID)
    return ["clicked": true, "ref": ref, "x": center.x, "y": center.y]
}

/// Read the AX element under a screenshot coordinate before clicking.
/// This is the verification half of two-phase targeting: the model can
/// confirm what it is about to click instead of trusting its pixel guess.
func elementAtPoint(frame: Frame, x: Double, y: Double) throws -> [String: Any] {
    let location = try point(for: frame, x: x, y: y)
    let system = AXUIElementCreateSystemWide()
    var element: AXUIElement?
    let status = AXUIElementCopyElementAtPosition(
        system,
        Float(location.x),
        Float(location.y),
        &element
    )
    guard status == .success, let found = element else {
        return ["found": false, "x": location.x, "y": location.y]
    }
    var info = gateInfo(found)
    info["found"] = true
    info["x"] = location.x
    info["y"] = location.y
    return info
}

/// Roles of an element's parents, nearest first. The gate uses them to tell web pages and
/// documents (untrusted) from the app's own controls (trusted).
func ancestorRoles(_ element: AXUIElement, limit: Int = 40) -> [String] {
    var roles: [String] = []
    var current = element
    while roles.count < limit, let parent = attribute(current, kAXParentAttribute) {
        let up = parent as! AXUIElement
        let role = attributeString(up, kAXRoleAttribute) ?? "unknown"
        roles.append(role)
        if role == "AXApplication" { break }
        current = up
    }
    return roles
}

/// What the safety gate needs to know about one element. Never the value of a secure field.
func gateInfo(_ element: AXUIElement) -> [String: Any] {
    let subrole = attributeString(element, kAXSubroleAttribute) ?? ""
    var info: [String: Any] = [
        "role": attributeString(element, kAXRoleAttribute) ?? "unknown",
        "subrole": subrole,
        "title": attributeString(element, kAXTitleAttribute) ?? "",
        "description": attributeString(element, kAXDescriptionAttribute) ?? "",
        "placeholder": attributeString(element, kAXPlaceholderValueAttribute) ?? "",
        "enabled": (attribute(element, kAXEnabledAttribute) as? Bool) ?? true,
        "ancestors": ancestorRoles(element),
    ]
    info["value"] = subrole == "AXSecureTextField" ? "" : String((attributeString(element, kAXValueAttribute) ?? "").prefix(200))
    var pid: pid_t = 0
    if AXUIElementGetPid(element, &pid) == .success { info["pid"] = Int(pid) }
    // What Return would press: the default button of the element's window.
    if let window = attribute(element, kAXWindowAttribute),
       let button = attribute(window as! AXUIElement, kAXDefaultButtonAttribute) {
        let defaultButton = button as! AXUIElement
        info["defaultButton"] = attributeString(defaultButton, kAXTitleAttribute)
            ?? attributeString(defaultButton, kAXDescriptionAttribute) ?? ""
    }
    return info
}

/// Menu facts for the gate: whether the app has Undo (and whether it is enabled now), and which
/// menu item a keyboard shortcut would trigger. Reads the menu bar through Accessibility.
func menuInfo(pid: pid_t, key: String?, modifiers: [String]) -> (facts: [String: Any], shortcut: AXUIElement?) {
    let app = AXUIElementCreateApplication(pid)
    guard let bar = elementAttribute(app, kAXMenuBarAttribute) else { return (["menuBar": false], nil) }
    // AX modifier mask: Command is implied unless bit 3 is set; shift 1, option 2, control 4.
    var wanted = 0
    let mods = Set(modifiers.map { $0.lowercased() })
    if mods.contains("shift") { wanted |= 1 }
    if mods.contains("option") || mods.contains("alt") { wanted |= 2 }
    if mods.contains("control") || mods.contains("ctrl") { wanted |= 4 }
    if !mods.contains("cmd") && !mods.contains("command") { wanted |= 8 }
    let wantedKey = key?.uppercased()
    // Named keys appear in menus as virtual key codes, not characters.
    let virtualKeys: [String: Int] = ["DELETE": 51, "BACKSPACE": 51, "FORWARDDELETE": 117, "RETURN": 36, "ENTER": 76, "ESCAPE": 53, "TAB": 48, "SPACE": 49]
    let wantedVirtual = wantedKey.flatMap { virtualKeys[$0] }
    var undo: [String: Any]? = nil
    var match: (item: AXUIElement, facts: [String: Any])?
    func visit(_ element: AXUIElement, depth: Int) {
        guard depth < 4, match == nil || undo == nil else { return }
        for child in childElements(element) {
            let role = attributeString(child, kAXRoleAttribute) ?? ""
            if role == "AXMenuItem" {
                let title = attributeString(child, kAXTitleAttribute) ?? ""
                let char = attributeString(child, kAXMenuItemCmdCharAttribute)?.uppercased() ?? ""
                let mask = (attribute(child, kAXMenuItemCmdModifiersAttribute) as? NSNumber)?.intValue ?? 0
                let enabled = (attribute(child, kAXEnabledAttribute) as? Bool) ?? true
                if undo == nil, char == "Z", mask == 0 || title.lowercased().hasPrefix("undo") {
                    undo = ["title": title, "enabled": enabled]
                }
                let virtual = (attribute(child, kAXMenuItemCmdVirtualKeyAttribute) as? NSNumber)?.intValue
                let sameKey = wantedVirtual != nil ? (virtual == wantedVirtual && char.isEmpty || char == wantedKey) : char == wantedKey
                if match == nil, let wantedKey, !wantedKey.isEmpty, sameKey, mask == wanted {
                    match = (child, ["title": title, "enabled": enabled])
                }
            }
            visit(child, depth: depth + 1)
        }
    }
    visit(bar, depth: 0)
    var result: [String: Any] = ["menuBar": true, "hasUndo": undo != nil]
    if let undo { result["undo"] = undo }
    if let match { result["keyItem"] = match.facts }
    return (result, match?.item)
}

/// Title of an app's focused (or main) window, read through Accessibility, not the
/// window server, so it works without Screen Recording. nil when it cannot be read.
func axWindowTitle(_ pid: pid_t) -> String? {
    guard AXIsProcessTrusted() else { return nil }
    let app = AXUIElementCreateApplication(pid)
    for attribute in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
        var value: CFTypeRef?
        if AXUIElementCopyAttributeValue(app, attribute as CFString, &value) == .success, let window = value {
            return attributeString(window as! AXUIElement, kAXTitleAttribute)
        }
    }
    return nil
}

func focusedElementInfo(pid: pid_t? = nil) -> [String: Any] {
    let source = pid.map { AXUIElementCreateApplication($0) } ?? AXUIElementCreateSystemWide()
    guard let element = elementAttribute(source, kAXFocusedUIElementAttribute) else {
        return ["focused": false]
    }
    var info = gateInfo(element)
    info["focused"] = true
    // The focused element's own text and that of its subtree, so a table cell or a composite
    // field can still be compared before and after typing. Never sent to the model as content.
    if attributeString(element, kAXSubroleAttribute) != "AXSecureTextField" {
        info["text"] = collectText(element, maxChars: 400)
    }
    return info
}

func elementAttribute(_ element: AXUIElement, _ name: String) -> AXUIElement? {
    guard let value = attribute(element, name), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}

private func lineage(of element: AXUIElement) -> [AXUIElement] {
    var elements = [element]
    while elements.count < 40, let parent = elementAttribute(elements.last!, kAXParentAttribute) {
        if attributeString(parent, kAXRoleAttribute) == "AXApplication" { break }
        elements.append(parent)
    }
    return elements
}

private let textInputRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"]

/// Selecting by AX identity also works for rows Finder exposes outside the visible scroll area.
private func selectFinderRow(_ row: AXUIElement) throws {
    var pid: pid_t = 0
    let path = lineage(of: row)
    guard AXUIElementGetPid(row, &pid) == .success,
          NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
          NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.apple.finder",
          attributeString(row, kAXRoleAttribute) == "AXRow",
          let list = path.dropFirst().first(where: isFinderFileList) else {
        throw CUError.selectionUnverified("Focus the Finder file list, then observe it again before opening the named item.")
    }
    let app = AXUIElementCreateApplication(pid)
    guard let window = elementAttribute(app, kAXFocusedWindowAttribute), path.contains(where: { CFEqual($0, window) }),
          (attribute(window, kAXModalAttribute) as? Bool) != true,
          !childElements(window).contains(where: { attributeString($0, kAXRoleAttribute) == "AXSheet" }) else {
        throw CUError.selectionChanged("The Finder window changed or has an open dialog. Check the window before retrying.")
    }
    let focused = elementAttribute(app, kAXFocusedUIElementAttribute) ?? window
    let focusInList = lineage(of: focused).contains { CFEqual($0, list) }
    let focusIsAncestor = path.contains { CFEqual($0, focused) }
    guard !textInputRoles.contains(attributeString(focused, kAXRoleAttribute) ?? ""), focusInList || focusIsAncestor,
          let current = attribute(list, kAXSelectedRowsAttribute) as? [AXUIElement] else {
        throw CUError.selectionUnverified("Finish any edit or search, then focus the Finder file list before retrying.")
    }
    guard current.count <= 1 else {
        throw CUError.selectionAmbiguous("More than one Finder file is selected. Select just the intended item before retrying.")
    }
    try StopMonitor.shared.ensureNotStopped()
    guard AXUIElementSetAttributeValue(list, kAXSelectedRowsAttribute as CFString, [row] as CFArray) == .success else {
        throw CUError.selectionUnverified("Finder could not select the named row. Select it in the file list, then retry.")
    }
}

private func selectionTarget(pid: pid_t, store: AXStore, stateID: String?, ref: String) throws -> AXUIElement {
    guard stateID == store.stateID, let element = store.element(ref) else {
        throw CUError.notFound("Stale state. Call computer_observe and use a fresh ref.")
    }
    var owner: pid_t = 0
    guard AXUIElementGetPid(element, &owner) == .success, owner == pid else {
        throw CUError.notFound("The item ref does not belong to the app receiving the key.")
    }
    return element
}

/// Finder often reports selection on a container (AXSelectedRows/Children), not on each row.
private func liveSelection(pid: pid_t, expectedPath: [AXUIElement]) -> (focus: AXUIElement, items: [AXUIElement]?)? {
    let app = AXUIElementCreateApplication(pid)
    let window = elementAttribute(app, kAXFocusedWindowAttribute)
    let focused = elementAttribute(app, kAXFocusedUIElementAttribute) ?? window
    guard let focused else { return nil }
    let focusPath = lineage(of: focused)
    let focusRole = attributeString(focused, kAXRoleAttribute)
    // A text editor or search field doesn't give the same Open action as its list.
    if textInputRoles.contains(focusRole ?? "") { return (focused, nil) }

    let lists = ["AXTable", "AXOutline", "AXList", "AXBrowser", "AXLayoutArea", "AXScrollArea", "AXGroup"]
    func selection(in path: [AXUIElement]) -> [AXUIElement]? {
        for container in path {
            guard lists.contains(attributeString(container, kAXRoleAttribute) ?? "") else { continue }
            let rows = attribute(container, kAXSelectedRowsAttribute) as? [AXUIElement]
            let children = attribute(container, kAXSelectedChildrenAttribute) as? [AXUIElement]
            if let rows, !rows.isEmpty { return rows }
            if let children, !children.isEmpty { return children }
            let entries = attribute(container, kAXRowsAttribute) as? [AXUIElement] ?? childElements(container)
            // Never accept only a prefix as proof that every selected item is safe.
            if entries.count <= 400 {
                let marked = entries.filter { (attribute($0, kAXSelectedAttribute) as? Bool) == true }
                if !marked.isEmpty { return marked }
            }
            if rows != nil || children != nil { return [] }
        }
        return nil
    }

    // If focus is reported as a window or scroll area, inspect the expected item's container
    // only when it lies under that focus. A selected row in another window can't authorize Open.
    var selected = selection(in: focusPath)
    if selected?.isEmpty != false, expectedPath.contains(where: { CFEqual($0, focused) }) {
        selected = selection(in: expectedPath)
    }
    return (focused, selected)
}

/// AX may return a row or its name cell. Compare AX objects, not their displayed strings.
private func matchesSelection(_ element: AXUIElement, expected: AXUIElement?) -> Bool {
    guard let expected else { return false }
    return lineage(of: element).contains { CFEqual($0, expected) }
}

/// This query uses scratch refs; even a selection in another window leaves the live store intact.
func selectedItems(pid: pid_t, store: AXStore, stateID: String?, ref: String?) throws -> [String: Any] {
    let expectedPath = try ref.map { lineage(of: try selectionTarget(pid: pid, store: store, stateID: stateID, ref: $0)) } ?? []
    guard let selection = liveSelection(pid: pid, expectedPath: expectedPath) else { return [:] }
    var result: [String: Any] = ["focusId": String(CFHash(selection.focus))]
    guard let selected = selection.items else { return result }
    guard selected.count <= 20 else {
        result["tooMany"] = true
        return result
    }

    result["items"] = selected.compactMap { element -> [String: Any]? in
        var nodes: [[String: Any]] = []
        guard let root = walk(element, store: AXStore(), depth: 0, maxDepth: 8, maxNodes: 60, nodes: &nodes) else { return nil }
        return ["root": root, "nodes": nodes, "matchesRef": matchesSelection(element, expected: expectedPath.first), "id": String(CFHash(element))]
    }
    return result
}

/// Recheck inside the input request so an intervening UI action cannot redirect Open.
func verifySelectedItem(pid: pid_t, store: AXStore, stateID: String, ref: String) throws -> AXUIElement {
    let expected = try selectionTarget(pid: pid, store: store, stateID: stateID, ref: ref)
    try requireSelectedItem(pid: pid, expected: expected)
    return expected
}

private func requireSelectedItem(pid: pid_t, expected: AXUIElement) throws {
    guard let items = liveSelection(pid: pid, expectedPath: lineage(of: expected))?.items else {
        throw CUError.selectionUnverified("Could not verify the app's selection before Open. Select the intended item before retrying.")
    }
    guard items.count <= 1 else {
        throw CUError.selectionAmbiguous("More than one item was selected before Open. Select just the intended item before retrying.")
    }
    guard let item = items.first, matchesSelection(item, expected: expected) else {
        throw CUError.selectionChanged("The app's selection changed before Open was sent. Select the intended item before retrying.")
    }
}

/// Scrolls the element's enclosing scroll area until the element is on screen, so a
/// control that exists but lies below the visible area can be clicked afterwards.
func scrollToVisible(store: AXStore, stateID: String?, ref: String) throws -> [String: Any] {
    if let stateID, stateID != store.stateID {
        throw CUError.notFound("Stale state. Call get_app_state again and use a fresh ref.")
    }
    guard let element = store.element(ref) else {
        throw CUError.notFound("Unknown element ref \(ref). Call get_app_state first.")
    }
    // The element's own action first, when the app offers one.
    var actionNames: CFArray?
    if AXUIElementCopyActionNames(element, &actionNames) == .success,
       let names = actionNames as? [String], names.contains("AXScrollToVisible"),
       AXUIElementPerformAction(element, "AXScrollToVisible" as CFString) == .success {
        return ["visible": true, "via": "AXScrollToVisible"]
    }
    // Find the nearest ancestor we can scroll. A scrollable list often has a
    // visible frame but no AX scrollbar attribute, so a frame alone is enough.
    var ancestor = element
    var scrollArea: AXUIElement?
    var scrollBar: AXUIElement?
    for _ in 0..<40 {
        guard let parent = attribute(ancestor, kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() else { break }
        ancestor = parent as! AXUIElement
        if scrollBar == nil, let bar = attribute(ancestor, kAXVerticalScrollBarAttribute),
           CFGetTypeID(bar) == AXUIElementGetTypeID() {
            scrollBar = (bar as! AXUIElement)
        }
        if scrollArea == nil, axBounds(ancestor) != nil { scrollArea = ancestor }
        if scrollArea != nil && scrollBar != nil { break }
    }
    guard let container = scrollArea, let areaBounds = axBounds(container) else {
        throw CUError.failed("This element has no scrollable ancestor with a visible frame.")
    }
    if let bounds = axBounds(element), areaBounds.contains(bounds) {
        return ["visible": true, "via": "already_visible"]
    }
    var pid: pid_t = 0
    _ = AXUIElementGetPid(element, &pid)
    let target: pid_t? = pid > 0 ? pid : nil
    let center = CGPoint(x: areaBounds.midX, y: areaBounds.midY)
    let via = scrollBar == nil ? "wheel" : "scrollbar"

    if let bar = scrollBar {
        for _ in 0..<24 {
            guard let bounds = axBounds(element) else { break }
            if areaBounds.contains(bounds) { break }
            let current = number(attribute(bar, kAXValueAttribute)) ?? 0
            let next = max(0, min(1, bounds.minY < areaBounds.minY ? current - 0.1 : current + 0.1))
            if next == current { break }
            _ = AXUIElementSetAttributeValue(bar, kAXValueAttribute as CFString, next as CFTypeRef)
            _ = waitForDesktop(seconds: 0.1) { number(attribute(bar, kAXValueAttribute)) == next }
        }
    } else {
        // Wheel events posted at the container's center work in any app, even when
        // the app exposes no scrollbar attribute and no scrollable AX role.
        let down = axBounds(element).map { $0.minY > areaBounds.maxY } ?? true
        for _ in 0..<30 {
            scroll(at: center, delta: down ? 120 : -120, targetPID: target)
            if waitForDesktop(seconds: 0.08, { axBounds(element) != nil }) { break }
        }
    }
    guard let final = axBounds(element) else {
        return ["visible": false, "via": via,
                "message": "Scrolled, but the element still has no frame. Re-observe for a fresh ref."]
    }
    return ["visible": areaBounds.contains(final), "via": via, "x": final.minX, "y": final.minY]
}

/// Gives an element keyboard focus, so keys (arrows, Return) go to it.
func focusElement(store: AXStore, stateID: String?, ref: String) throws -> [String: Any] {
    if let stateID, stateID != store.stateID {
        throw CUError.notFound("Stale state. Call get_app_state again and use a fresh ref.")
    }
    guard let element = store.element(ref) else {
        throw CUError.notFound("Unknown element ref \(ref). Call get_app_state first.")
    }
    try StopMonitor.shared.ensureNotStopped()
    let status = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    if status != .success {
        // Containers such as rows sometimes take focus through their press action instead.
        if AXUIElementPerformAction(element, kAXPressAction as CFString) == .success {
            return ["focused": true, "via": "press"]
        }
        throw CUError.failed("This element cannot take keyboard focus.")
    }
    let focused = waitForDesktop(seconds: 0.3) { (attribute(element, kAXFocusedAttribute) as? Bool) == true }
    return ["focused": focused]
}

func normalizedName(_ text: String) -> String {
    text.precomposedStringWithCanonicalMapping.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
}

/// The file URL of the verified list row. AXURL resolves Finder's file reference URL to a path.
func selectedFileURL(_ row: AXUIElement, name: String) throws -> URL {
    let named = try requireItemName(row, name: name)
    guard let url = itemFileURL(row, named: named, name: name) else {
        throw CUError.selectionUnverified("The selected item's file URL is unavailable or does not match its name. Quick Look does not require this URL.")
    }
    return url
}

private func itemFileURL(_ item: AXUIElement, named: AXUIElement, name: String) -> URL? {
    let owners = lineage(of: named).prefix { !CFEqual($0, item) } + [item]
    for owner in owners {
        if let url = fileURL(from: attribute(owner, kAXURLAttribute)), matchesDisplayedFileName(url.lastPathComponent, name) { return url }
    }
    return nil
}

/// Verify the observed label against the row itself or a name cell. This does not depend on AXURL.
func requireItemName(_ item: AXUIElement, name: String) throws -> AXUIElement {
    let wanted = normalizedName(name)
    func find(_ element: AXUIElement, depth: Int) -> AXUIElement? {
        let role = attributeString(element, kAXRoleAttribute)
        if [kAXTitleAttribute, kAXDescriptionAttribute].contains(where: { attributeString(element, $0).map(normalizedName) == wanted }) ||
            ["AXTextField", "AXStaticText", "AXCell"].contains(role ?? "") &&
            attributeString(element, kAXValueAttribute).map(normalizedName) == wanted { return element }
        guard depth < 4 else { return nil }
        for child in childElements(element).prefix(40) {
            if let named = find(child, depth: depth + 1) { return named }
        }
        return nil
    }
    guard let found = find(item, depth: 0) else {
        throw CUError.selectionChanged("The selected item no longer has the observed name. Observe the file list again.")
    }
    return found
}

func previewFinderItem(pid: pid_t, store: AXStore, stateID: String, ref: String, name: String,
                       useSpace: Bool, expectedURL: String?) throws -> [String: Any] {
    guard NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.apple.finder" else {
        throw CUError.badRequest("Quick Look uses the named file in Finder.")
    }
    let item = try selectionTarget(pid: pid, store: store, stateID: stateID, ref: ref)
    let named = try requireItemName(item, name: name)
    let url = itemFileURL(item, named: named, name: name)
    if let expectedURL, url?.absoluteString != expectedURL {
        throw CUError.selectionChanged("The file changed before the Quick Look fallback. Verify the selected file before retrying.")
    }
    var result: [String: Any] = ["opened": true, "app": "Quick Look", "pid": pid]
    result["fileURL"] = url?.absoluteString
    func panelIsOpen() throws -> Bool {
        let app = AXUIElementCreateApplication(pid)
        let focused = elementAttribute(app, kAXFocusedWindowAttribute)
        guard let panel = frontFinderPreview(pid: pid, app: app, focused: focused) else { return false }
        guard quickLookShows(panel, name: name, expectedURL: url) else {
            throw CUError.selectionChanged("A different Quick Look panel is open. Dismiss it and verify the selected file before retrying.")
        }
        return true
    }
    if try panelIsOpen() { return result }
    if !useSpace {
        do {
            try requireSelectedItem(pid: pid, expected: item)
        } catch CUError.selectionChanged {
            // Only reselect the exact row in the same focused file list, never a same-named file elsewhere.
            try selectFinderRow(item)
            _ = waitForDesktop(seconds: 0.3) { (try? requireSelectedItem(pid: pid, expected: item)) != nil }
        }
    }
    let quickLook = useSpace ? nil : menuInfo(pid: pid, key: "y", modifiers: ["cmd"]).shortcut
    guard isFrontmost(pid) else {
        throw CUError.selectionChanged("Finder is no longer frontmost. Focus the requested folder before previewing.")
    }
    _ = try requireItemName(item, name: name)
    try requireSelectedItem(pid: pid, expected: item)
    try StopMonitor.shared.ensureNotStopped()
    if let quickLook, (attribute(quickLook, kAXEnabledAttribute) as? Bool) == true {
        let status = AXUIElementPerformAction(quickLook, kAXPressAction as CFString)
        if status == .success || status == .cannotComplete {
            result["dispatchedVia"] = "finder_quick_look_menu"
            return result
        }
        guard status == .actionUnsupported || status == .notImplemented else {
            throw CUError.failed("Finder did not confirm its Quick Look command. Check for an open preview before retrying.")
        }
    }
    // A late menu response can open the panel during the fallback. Never toggle a visible panel closed.
    if try panelIsOpen() { return result }
    try requireSelectedItem(pid: pid, expected: item)
    guard isFrontmost(pid) else { throw CUError.selectionChanged("Finder lost focus before the Space shortcut.") }
    try StopMonitor.shared.ensureNotStopped()
    try pressKey("space", targetPID: pid)
    result["dispatchedVia"] = "finder_space"
    return result
}

/// Finder can report the right selection while a posted key does nothing. Invoke its actual Open
/// menu item, identified by the unmodified Command–O shortcut regardless of the UI language.
func openFinderFile(_ row: AXUIElement, pid: pid_t, name: String) throws -> Bool {
    guard NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.apple.finder",
          attributeString(row, kAXRoleAttribute) == "AXRow" else { return false }
    let path = lineage(of: row)
    guard path.dropFirst().contains(where: isFinderFileList) else { return false }
    guard let open = menuInfo(pid: pid, key: "o", modifiers: ["cmd"]).shortcut,
          (attribute(open, kAXEnabledAttribute) as? Bool) == true else {
        throw CUError.selectionUnverified("Finder's Open command is unavailable. Check the selected file or ask the user to open it.")
    }
    _ = try requireItemName(row, name: name)
    // Menu inspection and filename lookup can take time. Recheck the same selection at dispatch.
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else {
        throw CUError.selectionChanged("Finder is no longer frontmost. Observe the file list again before Open.")
    }
    try requireSelectedItem(pid: pid, expected: row)
    try StopMonitor.shared.ensureNotStopped()
    guard AXUIElementPerformAction(open, kAXPressAction as CFString) == .success else {
        throw CUError.failed("Finder did not confirm its Open command. Check the destination window or any dialog before retrying.")
    }
    return true
}

/// The full text of one element (its value, or its descendants' text), for a scoped read. The
/// server decides whether the task allows the read, caps the length and filters secrets; this
/// only collects. Password fields are never read.
/// Text under one element: its own value, or its descendants' values. Password fields are skipped.
func collectText(_ element: AXUIElement, maxChars: Int) -> String {
    var parts: [String] = []
    var total = 0
    func visit(_ node: AXUIElement, _ depth: Int) {
        guard total < maxChars, depth < 40 else { return }
        if attributeString(node, kAXSubroleAttribute) == "AXSecureTextField" { return }
        // A value holds the element's own text; its children would repeat it.
        if let value = attributeString(node, kAXValueAttribute), !value.isEmpty {
            parts.append(value)
            total += value.count
            return
        }
        for child in childElements(node) { visit(child, depth + 1) }
    }
    visit(element, 0)
    return String(parts.joined(separator: "\n").prefix(maxChars))
}

func elementText(store: AXStore, stateID: String?, ref: String, maxChars: Int) throws -> [String: Any] {
    if let stateID, stateID != store.stateID {
        throw CUError.notFound("Stale state. Call get_app_state again and use a fresh ref.")
    }
    guard let element = store.element(ref) else {
        throw CUError.notFound("Unknown element ref \(ref). Call get_app_state first.")
    }
    let text = collectText(element, maxChars: maxChars)
    return ["ref": ref, "text": text, "truncated": text.count >= maxChars]
}
