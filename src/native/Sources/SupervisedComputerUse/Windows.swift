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
}

private func number(_ value: Any?) -> Double? {
    (value as? NSNumber)?.doubleValue
}

func listWindows() -> [WindowInfo] {
    let raw = CGWindowListCopyWindowInfo(
        [.optionOnScreenOnly, .excludeDesktopElements],
        kCGNullWindowID
    ) as? [[String: Any]] ?? []

    return raw.compactMap { entry in
        guard let id = entry[kCGWindowNumber as String] as? CGWindowID,
              let pid = entry[kCGWindowOwnerPID as String] as? pid_t,
              let bounds = entry[kCGWindowBounds as String] as? [String: Any],
              let x = number(bounds["X"]), let y = number(bounds["Y"]),
              let width = number(bounds["Width"]), let height = number(bounds["Height"]),
              width > 1, height > 1 else { return nil }
        let layer = entry[kCGWindowLayer as String] as? Int ?? 0
        guard layer == 0 else { return nil }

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
    listWindows().map { window in
        [
            "windowId": window.id,
            "pid": window.pid,
            "owner": window.owner,
            "title": window.title,
            "x": window.x,
            "y": window.y,
            "width": window.width,
            "height": window.height,
        ]
    }
}

/// Capture one window by cropping the full-resolution display image at the
/// window's global bounds. Works around the macOS 15+ removal of
/// CGWindowListCreateImage without giving up window-level targeting.
func captureWindow(
    windowId: CGWindowID,
    maxDimension: Int?,
    store: FrameStore
) throws -> Frame {
    guard let window = listWindows().first(where: { $0.id == windowId }) else {
        throw CUError.notFound("Window \(windowId) is not on screen.")
    }

    let centerX = window.x + window.width / 2
    let centerY = window.y + window.height / 2
    let displays = listDisplays()
    let display = displays.first { info in
        let x = info["originX"] as? Double ?? 0
        let y = info["originY"] as? Double ?? 0
        let width = info["pointWidth"] as? Double ?? 0
        let height = info["pointHeight"] as? Double ?? 0
        return centerX >= x && centerX <= x + width && centerY >= y && centerY <= y + height
    } ?? displays.first
    guard let display else { throw CUError.failed("No display available.") }

    let displayID = display["displayId"] as? CGDirectDisplayID ?? CGMainDisplayID()
    let full = try maskedDisplayImage(displayID)
    let originX = display["originX"] as? Double ?? 0
    let originY = display["originY"] as? Double ?? 0
    let pointWidth = display["pointWidth"] as? Double ?? Double(full.width)
    let pixelsPerPoint = pointWidth > 0 ? Double(full.width) / pointWidth : 1

    let cropX = max(0, Int(((window.x - originX) * pixelsPerPoint).rounded()))
    let cropYTop = max(0, Int(((window.y - originY) * pixelsPerPoint).rounded()))
    let cropWidth = min(full.width - cropX, Int((window.width * pixelsPerPoint).rounded()))
    let cropHeight = min(full.height - cropYTop, Int((window.height * pixelsPerPoint).rounded()))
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

    let bitmap: NSBitmapImageRep
    if outWidth == cropWidth && outHeight == cropHeight {
        bitmap = NSBitmapImageRep(cgImage: cropped)
    } else {
        guard let resized = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: outWidth, pixelsHigh: outHeight,
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
        ) else { throw CUError.failed("Could not allocate window bitmap.") }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: resized)
        NSImage(cgImage: cropped, size: NSSize(width: outWidth, height: outHeight))
            .draw(in: NSRect(x: 0, y: 0, width: outWidth, height: outHeight))
        NSGraphicsContext.restoreGraphicsState()
        bitmap = resized
    }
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
            pointWidth: window.width,
            pointHeight: window.height,
            pixelsPerPoint: Double(outWidth) / window.width,
            originX: window.x,
            originY: window.y,
            capturedAt: ISO8601DateFormatter().string(from: Date())
        )
    )
}
