import AppKit
import ApplicationServices
import CoreGraphics
import Vision

private struct ScreenTextRegion: Equatable {
    let windowID: CGWindowID
    let pid: pid_t
    let allowed: [CGRect]  // Global top-left points.
    let blocked: [CGRect]
}

private func textRegion(_ params: [String: Any], pid: pid_t?, windowID: CGWindowID?) -> ScreenTextRegion? {
    guard let scope = params["screenshotTextScope"] as? [String: Any], let mode = stringParam(scope, "mode"),
          ["target", "all"].contains(mode), AXIsProcessTrusted(),
          let front = NSWorkspace.shared.frontmostApplication?.processIdentifier,
          (pid == nil || pid == front), (scope["approvedPids"] as? [Int])?.contains(Int(front)) == true,
          !excludedPIDs().contains(front) else { return nil }
    let app = AXUIElementCreateApplication(front)
    AXUIElementSetMessagingTimeout(app, 0.3)
    guard let window = elementAttribute(app, kAXFocusedWindowAttribute),
          let id = axWindowID(window), windowID == nil || windowID == id,
          let bounds = axBounds(window), !bounds.isEmpty,
          !["AXDialog", "AXSystemDialog"].contains(attributeString(window, kAXSubroleAttribute) ?? ""),
          (attribute(window, kAXModalAttribute) as? Bool) != true else { return nil }
    let names = stringArrayParam(scope, "targets")
    let document = mode == "target" && names.contains { namesDocumentWindow(window, $0) }
    let preview = mode == "target" && isQuickLook(window) && names.contains { quickLookShows(window, name: $0) }
    guard mode == "all" || document || preview else { return nil }

    var blocked: [CGRect] = []
    var content: [CGRect] = []
    var scrollAreas: [CGRect] = []
    var remaining = 1200
    func visit(_ node: AXUIElement, depth: Int) -> Bool {
        guard depth < 32, remaining > 0 else { return false }
        remaining -= 1
        let role = attributeString(node, kAXRoleAttribute) ?? ""
        if isSensitiveAXField(node) || role == "AXSheet" || role == "AXPopover" {
            guard let rect = axBounds(node), !rect.isEmpty else { return false }
            blocked.append(rect.insetBy(dx: -4, dy: -4))
            return true
        }
        if mode == "target", ["AXTextArea", "AXDocument", "AXPDFArea"].contains(role),
           let rect = axBounds(node), !rect.isEmpty {
            content.append(rect.intersection(bounds))
        }
        if mode == "target", role == "AXScrollArea", let rect = axBounds(node),
           rect.width > bounds.width * 0.6 && rect.height > bounds.height * 0.5 {
            scrollAreas.append(rect.intersection(bounds))
        }
        if mode == "target", ["AXToolbar", "AXTabGroup", "AXOutline"].contains(role), let rect = axBounds(node) {
            blocked.append(rect)
        }
        // An unreadable subtree could contain a secure control. Text reveal fails closed.
        var children: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(node, kAXChildrenAttribute as CFString, &children)
        switch status {
        case .attributeUnsupported, .noValue: return true
        case .success:
            guard let children = children as? [AXUIElement] else { return false }
            return children.allSatisfy { visit($0, depth: depth + 1) }
        default: return false
        }
    }
    guard visit(window, depth: 0), let occluded = windowsAbove(id: id, pid: front) else { return nil }
    // A named document can have a scrollable canvas with no AX text. Use it only when there's
    // a single plausible content area; tabs, toolbars and sidebars stay masked in target mode.
    var allowed = mode == "all" ? [bounds.insetBy(dx: 4, dy: 4)] : content
    if allowed.isEmpty, scrollAreas.count == 1, preview || documentURL(window) != nil { allowed = scrollAreas }
    guard !allowed.isEmpty else { return nil }
    blocked += occluded.filter { $0.intersects(bounds) }
    return ScreenTextRegion(windowID: id, pid: front, allowed: allowed, blocked: blocked)
}

private func windowsAbove(id: CGWindowID, pid: pid_t) -> [CGRect]? {
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
    guard let windows, let index = windows.firstIndex(where: {
        $0[kCGWindowNumber as String] as? CGWindowID == id && $0[kCGWindowOwnerPID as String] as? pid_t == pid
    }) else { return nil }
    var result: [CGRect] = []
    for window in windows[..<index] {
        if (number(window[kCGWindowAlpha as String]) ?? 1) <= 0 { continue }
        guard let value = window[kCGWindowBounds as String] as? NSDictionary,
              let bounds = CGRect(dictionaryRepresentation: value as CFDictionary) else { return nil }
        result.append(bounds.insetBy(dx: -4, dy: -4))
    }
    return result
}

struct ScreenTextScan {
    let boxes: [CGRect]  // Vision's normalized bottom-left coordinates.
    let protected: [CGRect]
    let candidates: [[String: Any]]

    func render(_ frame: Frame, allow ids: Set<Int>) throws -> String {
        let keep = boxes.indices.filter { ids.contains($0) }.map { boxes[$0] }
        let hide = protected + boxes.indices.filter { !ids.contains($0) }.map { boxes[$0] }
        let bitmap = try redactedBitmap(frame.image, width: frame.pixelWidth, height: frame.pixelHeight, keep: keep, hide: hide)
        guard let png = bitmap.representation(using: .png, properties: [:]) else {
            throw CUError.failed("Could not encode the protected screenshot.")
        }
        return png.base64EncodedString()
    }
}

private func scanScreenshot(_ frame: Frame, region: ScreenTextRegion) throws -> ScreenTextScan {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = false
    try VNImageRequestHandler(cgImage: frame.image, options: [:]).perform([request])
    let observations = request.results ?? []
    func screenBounds(_ box: CGRect) -> CGRect {
        CGRect(x: frame.originX + box.minX * frame.pointWidth, y: frame.originY + (1 - box.maxY) * frame.pointHeight,
               width: box.width * frame.pointWidth, height: box.height * frame.pointHeight)
    }
    func normalizedBounds(_ box: CGRect) -> CGRect {
        CGRect(x: (box.minX - frame.originX) / frame.pointWidth, y: 1 - (box.maxY - frame.originY) / frame.pointHeight,
               width: box.width / frame.pointWidth, height: box.height / frame.pointHeight)
    }
    let candidates = observations.enumerated().compactMap { index, observation -> [String: Any]? in
        let bounds = screenBounds(observation.boundingBox).insetBy(dx: -3, dy: -3)
        guard region.allowed.contains(where: { $0.contains(bounds) }),
              !region.blocked.contains(where: { $0.intersects(bounds) }) else { return nil }
        let alternatives = observation.topCandidates(2)
        guard let best = alternatives.first else { return nil }
        return ["id": index, "variants": alternatives.map(\.string), "revealable": best.confidence >= 0.8]
    }
    return ScreenTextScan(boxes: observations.map(\.boundingBox), protected: region.blocked.map(normalizedBounds), candidates: candidates)
}

/// The initial image is fully masked. Candidate text stays inside the local server and is never
/// returned by a model-facing tool. Only the approved indices can be painted in a second pass.
func screenshotResponse(_ params: [String: Any], store: FrameStore, pid: pid_t? = nil, windowID: CGWindowID? = nil,
                        capture: () throws -> Frame) rethrows -> [String: Any] {
    let before = textRegion(params, pid: pid, windowID: windowID)
    let frame = try capture()
    var result: [String: Any] = ["screenshot": frame.png, "frame": frame.metadata]
    if let before, before == textRegion(params, pid: pid, windowID: windowID),
       let scan = try? scanScreenshot(frame, region: before) {
        store.offerText(scan, for: frame.id)
        result["screenshotTextCandidates"] = scan.candidates
    }
    return result
}
