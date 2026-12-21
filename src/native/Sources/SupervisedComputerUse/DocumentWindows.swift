import AppKit
import ApplicationServices
import CoreGraphics

func sameAXWindow(_ first: AXUIElement, _ second: AXUIElement) -> Bool {
    if CFEqual(first, second) { return true }
    guard let id = axWindowID(first) else { return false }
    return axWindowID(second) == id
}

func matchesDisplayedFileName(_ actual: String, _ expected: String) -> Bool {
    let name = normalizedName(actual)
    let target = normalizedName(expected)
    return name == target || (target as NSString).pathExtension.isEmpty && (name as NSString).deletingPathExtension == target
}

func fileURL(from value: CFTypeRef?) -> URL? {
    let url = value as? URL ?? (value as? String).flatMap { URL(string: $0) }
    guard let url, url.isFileURL else { return nil }
    return (url as NSURL).filePathURL?.standardizedFileURL ?? url.standardizedFileURL
}

func documentURL(_ window: AXUIElement) -> URL? {
    fileURL(from: attribute(window, kAXDocumentAttribute))
}

func namesDocumentWindow(_ window: AXUIElement, _ name: String) -> Bool {
    if let url = documentURL(window) { return matchesDisplayedFileName(url.lastPathComponent, name) }
    let title = attributeString(window, kAXTitleAttribute) ?? ""
    return matchesDisplayedFileName(title, name)
}

func isQuickLook(_ window: AXUIElement) -> Bool {
    let title = normalizedName(attributeString(window, kAXTitleAttribute) ?? "")
    if title == "quick look" || title.hasPrefix("quick look — ") { return true }
    return [kAXIdentifierAttribute, kAXSubroleAttribute].contains { key in
        normalizedName(attributeString(window, key) ?? "").contains("quicklook")
    }
}

func quickLookShows(_ window: AXUIElement, name: String, expectedURL: URL? = nil) -> Bool {
    if let url = documentURL(window) {
        return expectedURL.map { $0.standardizedFileURL == url } ?? matchesDisplayedFileName(url.lastPathComponent, name)
    }
    func headerShowsName(_ element: AXUIElement, depth: Int) -> Bool {
        let role = attributeString(element, kAXRoleAttribute) ?? ""
        if ["AXWindow", "AXStaticText", "AXHeading"].contains(role) {
            for key in [kAXTitleAttribute, kAXValueAttribute, kAXDescriptionAttribute] {
                guard let text = attributeString(element, key) else { continue }
                let label = text.replacingOccurrences(of: "^Quick Look — ", with: "", options: .caseInsensitive.union(.regularExpression))
                if matchesDisplayedFileName(label, name) { return true }
            }
        }
        // Look only at panel chrome. A filename mentioned in a preview's page is not proof.
        guard depth < 4, ["AXWindow", "AXGroup", "AXToolbar", "AXSplitGroup"].contains(role) else { return false }
        return childElements(element).prefix(24).contains { headerShowsName($0, depth: depth + 1) }
    }
    return headerShowsName(window, depth: 0)
}

func frontFinderPreview(pid: pid_t, app: AXUIElement, focused: AXUIElement?) -> AXUIElement? {
    guard isFrontmost(pid), NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.apple.finder" else { return nil }
    if let focused, isQuickLook(focused) { return focused }
    guard let top = listWindows(includeFloating: true).first(where: { $0.pid == pid }) else { return nil }
    return windowElements(app).first { axWindowID($0) == top.id && isQuickLook($0) }
}

/// Verify the active result, rather than treating a successful dispatch or an unrelated window as Open.
func itemWindow(_ params: [String: Any]) -> [String: Any] {
    guard let running = NSWorkspace.shared.frontmostApplication, let name = stringParam(params, "name") else { return [:] }
    let pid = running.processIdentifier
    if let expected = intParam(params, "pid"), expected != pid { return [:] }
    let preview = stringParam(params, "mode") == "preview"
    let expectedURL = stringParam(params, "fileURL").flatMap(URL.init(string:))
    if boolParam(params, "inspect"), AXIsProcessTrusted() {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.4)
        let focused = elementAttribute(app, kAXFocusedWindowAttribute)
        if let window = preview ? frontFinderPreview(pid: pid, app: app, focused: focused) : focused {
            let correct: Bool
            if preview { correct = quickLookShows(window, name: name, expectedURL: expectedURL) }
            else if let expected = expectedURL, let actual = documentURL(window) {
                correct = actual == expected.standardizedFileURL
            } else { correct = namesDocumentWindow(window, name) }
            guard correct, isFrontmost(pid) else { return [:] }
            var result: [String: Any] = ["pid": pid, "owner": running.localizedName ?? "", "focused": true,
                                         "title": attributeString(window, kAXTitleAttribute) ?? ""]
            if let id = axWindowID(window) { result["windowId"] = id }
            return result
        }
    }
    if !preview, let window = listWindows().first(where: { $0.pid == pid }),
       matchesDisplayedFileName(window.title, name), isFrontmost(pid) {
        return window.json.merging(["focused": true]) { _, new in new }
    }
    return [:]
}

private let textAreaRoles: Set<String> = ["AXTextArea", "AXWebArea", "AXDocument", "AXPDFArea"]
/// Structured content inside a document (tables, grids, cells) is verified too, so an untitled
/// note whose body is a table attachment is not reported as empty.
private let tableContentRoles: Set<String> = ["AXTable", "AXGrid", "AXRow", "AXGridRow", "AXCell", "AXGridCell", "AXStaticText"]

/// Verify exact text in a bound document window via AX without returning or logging its contents.
/// The window is already bound by ID and token; the title/name is not required (untitled notes).
func checkDocument(_ window: AXUIElement, name: String?, includes: [String]) throws -> [String: Any] {
    let url = documentURL(window)
    let before = attribute(window, kAXEditedAttribute) as? Bool
    let values = NSMutableString(capacity: 0)
    var visited = 0
    func visit(_ node: AXUIElement, depth: Int, inTextArea: Bool, inTable: Bool) {
        guard depth < 24, visited < 800, values.length < 1_000_000, !isSensitiveAXField(node) else { return }
        visited += 1
        let role = attributeString(node, kAXRoleAttribute) ?? ""
        if ["AXToolbar", "AXSheet", "AXPopover"].contains(role) { return }
        if role == "AXOutline" && !inTextArea { return }
        let isTable = inTable || ["AXTable", "AXGrid"].contains(role)
        let isContent = inTextArea || textAreaRoles.contains(role) || isTable
        if isContent, !tableContentRoles.contains(role), let value = attributeString(node, kAXValueAttribute), !value.isEmpty {
            values.append(String(value.prefix(1_000_000 - values.length)))
            values.append("\n")
            return
        }
        if inTable, let value = attributeString(node, kAXValueAttribute), !value.isEmpty {
            values.append(String(value.prefix(1_000_000 - values.length)))
            values.append("\n")
            return
        }
        for child in childElements(node) { visit(child, depth: depth + 1, inTextArea: isContent, inTable: isTable) }
    }
    if !includes.isEmpty { visit(window, depth: 0, inTextArea: false, inTable: false) }
    guard documentURL(window) == url else {
        throw CUError.selectionChanged("The document changed while it was being verified.")
    }
    let edited = attribute(window, kAXEditedAttribute) as? Bool
    let saved: Bool? = edited == true ? false : url != nil && before == false && edited == false ? true : nil
    let actual = values as String
    return ["matches": includes.map { actual.range(of: $0, options: .literal) != nil },
            "readable": !actual.isEmpty,
            "saved": saved.map { $0 as Any } ?? NSNull()]
}
