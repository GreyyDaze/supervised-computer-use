import AppKit
import CoreGraphics
import Foundation

struct WindowInfo {
    let id: CGWindowID
    let pid: pid_t
    let owner: String
    let title: String
    let x: Double
    let y: Double
    let width: Double
    let height: Double

    var bounds: CGRect { CGRect(x: x, y: y, width: width, height: height) }

    var json: [String: Any] {
        ["windowId": id, "pid": pid, "owner": owner, "title": title,
         "x": x, "y": y, "width": width, "height": height]
    }
}

func listWindows(includeFloating: Bool = false) -> [WindowInfo] {
    let raw = CGWindowListCopyWindowInfo(
        [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID
    ) as? [[String: Any]] ?? []

    return raw.compactMap { entry in
        guard let id = entry[kCGWindowNumber as String] as? CGWindowID,
              let pid = entry[kCGWindowOwnerPID as String] as? pid_t,
              let bounds = entry[kCGWindowBounds as String] as? [String: Any],
              let x = number(bounds["X"]), let y = number(bounds["Y"]),
              let width = number(bounds["Width"]), let height = number(bounds["Height"]),
              width > 1, height > 1 else { return nil }
        let layer = entry[kCGWindowLayer as String] as? Int ?? 0
        guard layer == 0 || includeFloating && layer > 0 else { return nil }

        return WindowInfo(
            id: id,
            pid: pid,
            owner: entry[kCGWindowOwnerName as String] as? String ?? "",
            title: entry[kCGWindowName as String] as? String ?? "",
            x: x, y: y, width: width, height: height
        )
    }
}

func windowListJSON() -> [[String: Any]] {
    listWindows().map(\.json)
}

func windowOwner(id: CGWindowID) -> pid_t? {
    let descriptions = CGWindowListCreateDescriptionFromArray([NSNumber(value: id)] as CFArray) as? [[String: Any]]
    return descriptions?.first?[kCGWindowOwnerPID as String] as? pid_t
}

func existingWindowIDs() throws -> [CGWindowID] {
    guard let windows = CGWindowListCopyWindowInfo([.excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        throw CUError.failed("macOS did not provide the window list.")
    }
    return windows.compactMap { $0[kCGWindowNumber as String] as? CGWindowID }
}

/// Capture one window by cropping the full-resolution display image at the
/// window's global bounds. Works around the macOS 15+ removal of
/// CGWindowListCreateImage without giving up window-level targeting.
func captureWindow(
    windowId: CGWindowID,
    maxDimension: Int?,
    store: FrameStore,
    includeFloating: Bool = false
) throws -> Frame {
    guard let window = listWindows(includeFloating: includeFloating).first(where: { $0.id == windowId }) else {
        throw CUError.notFound("Window \(windowId) is not on screen.")
    }

    let centerX = window.x + window.width / 2
    let centerY = window.y + window.height / 2
    let displays = listDisplays()
    let display = displays.first { info in
        let x = number(info["originX"]) ?? 0
        let y = number(info["originY"]) ?? 0
        let width = number(info["pointWidth"]) ?? 0
        let height = number(info["pointHeight"]) ?? 0
        return centerX >= x && centerX <= x + width && centerY >= y && centerY <= y + height
    } ?? displays.first
    guard let display else { throw CUError.failed("No display available.") }

    let displayID = display["displayId"] as? CGDirectDisplayID ?? CGMainDisplayID()
    let full = try maskedDisplayImage(displayID)
    let originX = number(display["originX"]) ?? 0
    let originY = number(display["originY"]) ?? 0
    let pointWidth = number(display["pointWidth"]) ?? Double(full.width)
    let pixelsPerPoint = pointWidth > 0 ? Double(full.width) / pointWidth : 1

    let cropX = max(0, Int(((window.x - originX) * pixelsPerPoint).rounded()))
    let cropYTop = max(0, Int(((window.y - originY) * pixelsPerPoint).rounded()))
    let cropWidth = min(full.width, Int(((window.x + window.width - originX) * pixelsPerPoint).rounded())) - cropX
    let cropHeight = min(full.height, Int(((window.y + window.height - originY) * pixelsPerPoint).rounded())) - cropYTop
    guard cropWidth > 0, cropHeight > 0 else {
        throw CUError.failed("Window is outside the captured display.")
    }
    // CGImage.cropping(to:) uses a top-left origin, like window bounds.
    guard let cropped = full.cropping(to: CGRect(x: cropX, y: cropYTop, width: cropWidth, height: cropHeight)) else {
        throw CUError.failed("Could not crop the window.")
    }

    var outWidth = cropWidth
    var outHeight = cropHeight
    if let maxDimension, maxDimension > 0, max(cropWidth, cropHeight) > maxDimension {
        let scale = Double(maxDimension) / Double(max(cropWidth, cropHeight))
        outWidth = max(1, Int((Double(cropWidth) * scale).rounded()))
        outHeight = max(1, Int((Double(cropHeight) * scale).rounded()))
    }

    let bitmap = try redactedBitmap(cropped, width: outWidth, height: outHeight)
    guard let png = bitmap.representation(using: .png, properties: [:]) else {
        throw CUError.failed("Could not encode window PNG.")
    }

    return store.put(
        Frame(
            id: UUID().uuidString,
            png: png.base64EncodedString(),
            image: cropped,
            displayID: displayID,
            pixelWidth: outWidth,
            pixelHeight: outHeight,
            pointWidth: Double(cropWidth) / pixelsPerPoint,
            pointHeight: Double(cropHeight) / pixelsPerPoint,
            pixelsPerPoint: Double(outWidth) / Double(cropWidth) * pixelsPerPoint,
            originX: originX + Double(cropX) / pixelsPerPoint,
            originY: originY + Double(cropYTop) / pixelsPerPoint,
            capturedAt: ISO8601DateFormatter().string(from: Date())
        )
    )
}
