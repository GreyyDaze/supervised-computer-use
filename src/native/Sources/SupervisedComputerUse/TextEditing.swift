import AppKit
import ApplicationServices

private let editableTextRoles: Set<String> = ["AXTextArea", "AXTextField"]
private let sensitiveLabel = #"(?i)password|passcode|passphrase|\bpin\b|card number|credit card|\bcvv\b|\bcvc\b|security code|social security|\bssn\b|api key|access token|verification code|one[- ]time code|\botp\b"#

func isSensitiveAXField(_ element: AXUIElement) -> Bool {
    let role = attributeString(element, kAXRoleAttribute) ?? ""
    if role == "AXSecureTextField" || attributeString(element, kAXSubroleAttribute) == "AXSecureTextField" { return true }
    guard editableTextRoles.contains(role) || role == "AXComboBox" else { return false }
    return [kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute].contains { key in
        attributeString(element, key)?.range(of: sensitiveLabel, options: .regularExpression) != nil
    }
}

/// Roles whose value is a number, not text.
private let numericValueRoles: Set<String> = [
    "AXSlider", "AXIncrementor", "AXStepper", "AXValueIndicator", "AXScrollBar", "AXProgressIndicator",
]

func setElementValue(_ element: AXUIElement, ref: String, value: String, replaceEntireText: Bool) throws -> [String: Any] {
    guard !isSensitiveAXField(element) else { throw CUError.permission("The user must fill sensitive fields themselves.") }
    let role = attributeString(element, kAXRoleAttribute) ?? ""
    if numericValueRoles.contains(role) {
        // A slider's value is a number, not a string: "max"/"min" use the control's own range.
        let wanted: Double?
        switch value.trimmingCharacters(in: .whitespaces).lowercased() {
        case "max": wanted = number(attribute(element, kAXMaxValueAttribute))
        case "min": wanted = number(attribute(element, kAXMinValueAttribute))
        default: wanted = Double(value.trimmingCharacters(in: .whitespaces))
        }
        guard let wanted else {
            throw CUError.badRequest("\(role) needs a number, or max/min. Got \"\(value)\".")
        }
        try StopMonitor.shared.ensureNotStopped()
        let status = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, wanted as CFTypeRef)
        guard status == .success else { throw CUError.failed("AX set_value failed on \(ref).") }
        let verified = waitForDesktop(seconds: 0.3) {
            number(attribute(element, kAXValueAttribute)).map { abs($0 - wanted) <= 0.5 } ?? false
        }
        var result: [String: Any] = ["ok": verified, "ref": ref, "action": "set_value", "verified": verified, "value": wanted]
        if !verified { result["message"] = "The app did not confirm the new value. Check it on screen." }
        return result
    }
    let textArea = role == "AXTextArea"
    let existing = textArea ? attributeString(element, kAXValueAttribute) : nil
    var result: [String: Any] = ["ok": true, "ref": ref, "action": "set_value"]
    if textArea, existing == value {
        // Do not write back identical text: some rich-text editors would strip formatting.
        result["verified"] = true
        return result
    }
    if textArea, existing?.isEmpty != true, !replaceEntireText {
        throw CUError.failed("set_value would replace the entire text area. Use computer_edit_text for a partial edit, or set replaceEntireText only if the user requested a full replacement.")
    }
    try StopMonitor.shared.ensureNotStopped()
    let status = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value as CFTypeRef)
    guard status == .success || textArea && status == .cannotComplete else {
        throw CUError.failed("AX set_value failed on \(ref).")
    }
    // Verify every role: some elements accept the attribute write yet ignore the value.
    let verified = waitForDesktop(seconds: 0.3) { attributeString(element, kAXValueAttribute) == value }
    result["ok"] = verified
    result["verified"] = verified
    if !verified {
        result["message"] = textArea
            ? "The app did not confirm the new text. Check the document before retrying."
            : "The app did not confirm the new value. Check it on screen before retrying."
    }
    return result
}

func editText(store: AXStore, params: [String: Any]) throws -> [String: Any] {
    guard let ref = stringParam(params, "ref"), stringParam(params, "stateId") == store.stateID,
          let element = store.element(ref) else {
        throw CUError.notFound("Stale state. Observe the document, then use its current text ref.")
    }
    guard let find = stringParam(params, "find"), !find.isEmpty, let replacement = stringParam(params, "replace"),
          find != replacement, let expected = intParam(params, "expectedMatches"), (1...1000).contains(expected),
          let anchor = params["anchor"] as? [String: Any], let windowRef = stringParam(anchor, "windowRef"),
          let window = store.element(windowRef), let name = stringParam(anchor, "name") else {
        throw CUError.badRequest("Provide different find and replace text and an approved document ref.")
    }
    var pid: pid_t = 0
    guard AXUIElementGetPid(element, &pid) == .success, let role = attributeString(element, kAXRoleAttribute),
          editableTextRoles.contains(role), !isSensitiveAXField(element) else {
        throw CUError.permission("Only ordinary editable text areas and fields support targeted text edits.")
    }
    let app = AXUIElementCreateApplication(pid)
    let selectedRef = stringParam(anchor, "selectedRef")
    func inTargetWindow() -> Bool {
        guard isFrontmost(pid), let focused = elementAttribute(app, kAXFocusedWindowAttribute),
              sameAXWindow(focused, window), let current = elementAttribute(element, kAXWindowAttribute),
              sameAXWindow(current, window) else { return false }
        if let selectedRef {
            guard let selected = store.element(selectedRef),
                  (attribute(selected, kAXSelectedAttribute) as? Bool) == true else { return false }
            return (try? requireItemName(selected, name: name)) != nil
        }
        return namesDocumentWindow(window, name)
    }
    guard inTargetWindow() else {
        throw CUError.selectionChanged("The named document is no longer focused. Focus it, then observe it again before editing.")
    }
    guard let original = attribute(element, kAXValueAttribute) as? NSString, original.length <= 1_000_000 else {
        throw CUError.failed("The app did not expose a complete editable value. Use its Find & Replace command.")
    }
    for attributeName in [kAXSelectedTextRangeAttribute, kAXSelectedTextAttribute] {
        var settable = DarwinBoolean(false)
        guard AXUIElementIsAttributeSettable(element, attributeName as CFString, &settable) == .success, settable.boolValue else {
            throw CUError.failed("This app doesn't support replacing a text range through Accessibility. Use its Find & Replace command.")
        }
    }

    var ranges: [NSRange] = []
    var start = 0
    while start < original.length {
        let range = original.range(of: find, options: .literal, range: NSRange(location: start, length: original.length - start))
        if range.location == NSNotFound { break }
        ranges.append(range)
        if ranges.count > expected {
            throw CUError.failed("Found more than \(expected) matches. Nothing changed. Narrow the search or provide the expected match count.")
        }
        start = NSMaxRange(range)
    }
    guard ranges.count == expected else {
        throw CUError.failed("Expected \(expected) matches but found \(ranges.count). Nothing changed.")
    }

    // Replace from the end so earlier UTF-16 ranges stay valid. Never write back the entire value.
    var before = original
    var verified = 0
    func incomplete(_ message: String) -> [String: Any] {
        ["verified": false, "replacements": verified, "ref": ref, "message": message]
    }
    for range in ranges.reversed() {
        guard !StopMonitor.shared.stopped, inTargetWindow(), (attribute(element, kAXValueAttribute) as? NSString) == before else {
            return incomplete("The document, focus or text changed before the next replacement. Check the document before retrying.")
        }
        var selection = CFRange(location: range.location, length: range.length)
        guard let selectionValue = AXValueCreate(.cfRange, &selection),
              AXUIElementSetAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, selectionValue) == .success,
              let selectedValue = attribute(element, kAXSelectedTextRangeAttribute), CFGetTypeID(selectedValue) == AXValueGetTypeID(),
              AXValueGetValue(selectedValue as! AXValue, .cfRange, &selection),
              selection.location == range.location, selection.length == range.length,
              (attribute(element, kAXValueAttribute) as? NSString) == before, inTargetWindow(), !StopMonitor.shared.stopped else {
            return incomplete("The exact text range could not be verified before writing. Check the document before retrying.")
        }
        let after = before.replacingCharacters(in: range, with: replacement) as NSString
        let status = AXUIElementSetAttributeValue(element, kAXSelectedTextAttribute as CFString, replacement as CFString)
        guard status == .success || status == .cannotComplete,
              waitForDesktop(seconds: 0.3, { (attribute(element, kAXValueAttribute) as? NSString) == after }) else {
            return incomplete("The app did not confirm this replacement. Check the document before retrying.")
        }
        before = after
        verified += 1
    }
    return ["verified": true, "replacements": verified, "ref": ref]
}
