import AppKit
import CoreGraphics

struct Frame {
    let id: String
    let png: String
    /// Original, full-resolution pixels — kept so zoom can crop without re-capturing.
    let image: CGImage
    let displayID: CGDirectDisplayID
    let pixelWidth: Int
    let pixelHeight: Int
    let pointWidth: Double
    let pointHeight: Double
    let pixelsPerPoint: Double
    /// Global top-left origin of this display in CGEvent point space.
    let originX: Double
    let originY: Double
    let capturedAt: String

    var metadata: [String: Any] {
        [
            "frameId": id,
            "displayId": displayID,
            "pixelWidth": pixelWidth,
            "pixelHeight": pixelHeight,
            "pointWidth": pointWidth,
            "pointHeight": pointHeight,
            "pixelsPerPoint": pixelsPerPoint,
            "originX": originX,
            "originY": originY,
            "capturedAt": capturedAt,
        ]
    }
}

/// Coordinate binding: an action names the frame it was planned against.
/// Frames expire after 8 captures so an old plan cannot act on a changed screen.
final class FrameStore {
    private var frames: [String: Frame] = [:]
    private var order: [String] = []

    @discardableResult
    func put(_ frame: Frame) -> Frame {
        frames[frame.id] = frame
        order.append(frame.id)
        trim(to: 8)
        return frame
    }

    func get(_ id: String) -> Frame? {
        frames[id]
    }

    func prune(keepRecent count: Int) -> Int {
        let target = max(1, min(count, order.count))
        let removeCount = order.count - target
        guard removeCount > 0 else { return 0 }
        let removed = Array(order.prefix(removeCount))
        order = Array(order.dropFirst(removeCount))
        for id in removed { frames.removeValue(forKey: id) }
        return removed.count
    }

    private func trim(to count: Int) {
        while order.count > count {
            let oldest = order.removeFirst()
            frames.removeValue(forKey: oldest)
        }
    }
}

func listDisplays() -> [[String: Any]] {
    var count: UInt32 = 0
    CGGetOnlineDisplayList(0, nil, &count)
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    CGGetOnlineDisplayList(count, &ids, &count)

    let mainHeight = NSScreen.screens.first?.frame.height ?? 0
    return ids.compactMap { id in
        let screen = screen(for: id)
        let width = CGFloat(CGDisplayPixelsWide(id))
        let height = CGFloat(CGDisplayPixelsHigh(id))
        let pointWidth = screen?.frame.width ?? width
        let pointHeight = screen?.frame.height ?? height
        let originX = screen?.frame.origin.x ?? 0
        let originY = mainHeight - (screen?.frame.origin.y ?? 0) - pointHeight
        return [
            "displayId": id,
            "pixelWidth": Int(width),
            "pixelHeight": Int(height),
            "pointWidth": pointWidth,
            "pointHeight": pointHeight,
            "originX": originX,
            "originY": originY,
            "isMain": id == CGMainDisplayID(),
        ]
    }
}

/// Match a CG display to an NSScreen by point size × backing scale. Avoids
/// private device-dictionary keys and works across Retina displays.
private func screen(for id: CGDirectDisplayID) -> NSScreen? {
    let width = CGFloat(CGDisplayPixelsWide(id))
    let height = CGFloat(CGDisplayPixelsHigh(id))
    return NSScreen.screens.first { candidate in
        let scale = candidate.backingScaleFactor
        return abs(candidate.frame.width * scale - width) < 2 &&
               abs(candidate.frame.height * scale - height) < 2
    }
}

private func displayInfo(_ id: CGDirectDisplayID) -> (pointWidth: Double, pointHeight: Double, originX: Double, originY: Double) {
    let mainHeight = NSScreen.screens.first?.frame.height ?? 0
    let screen = screen(for: id)
    let width = Double(CGDisplayPixelsWide(id))
    let height = Double(CGDisplayPixelsHigh(id))
    let pointWidth = Double(screen?.frame.width ?? CGFloat(width))
    let pointHeight = Double(screen?.frame.height ?? CGFloat(height))
    let originX = Double(screen?.frame.origin.x ?? 0)
    let originY = Double(mainHeight - (screen?.frame.origin.y ?? 0) - CGFloat(pointHeight))
    return (pointWidth, pointHeight, originX, originY)
}

/// Display capture with the host app's windows (the agent's own terminal) and any
/// COMPUTER_USE_EXCLUDE_BUNDLES apps painted over. Uses window z-order, so an
/// approved window in front of the terminal stays visible. Fails closed: if the
/// mask cannot be applied, no image is returned.
func maskedDisplayImage(_ id: CGDirectDisplayID) throws -> CGImage {
    guard let image = CGDisplayCreateImage(id) else {
        throw CUError.permission("Screen Recording permission is not granted, or display \(id) is unavailable.")
    }
    let pids = excludedPIDs()
    guard !pids.isEmpty else { return image }
    let windows = listWindows() // front-to-back
    guard windows.contains(where: { pids.contains($0.pid) }) else { return image }

    guard let context = CGContext(
        data: nil, width: image.width, height: image.height,
        bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
        throw CUError.failed("Could not mask excluded windows; refusing to return an unmasked screenshot.")
    }
    let full = CGRect(x: 0, y: 0, width: image.width, height: image.height)
    context.draw(image, in: full)

    let info = displayInfo(id)
    let scale = info.pointWidth > 0 ? Double(image.width) / info.pointWidth : 1
    func pixelRect(_ window: WindowInfo) -> CGRect {
        let x = (window.x - info.originX) * scale
        let top = (window.y - info.originY) * scale
        let height = window.height * scale
        return CGRect(x: x, y: Double(image.height) - top - height, width: window.width * scale, height: height)
    }

    // Painter's algorithm, back to front: mask excluded windows, then repaint
    // any window that sits in front of a mask.
    context.setFillColor(CGColor(gray: 0.12, alpha: 1))
    var masked = false
    for window in windows.reversed() {
        let rect = pixelRect(window)
        if pids.contains(window.pid) {
            context.fill(rect)
            masked = true
        } else if masked {
            context.saveGState()
            context.clip(to: rect)
            context.draw(image, in: full)
            context.restoreGState()
        }
    }
    guard let result = context.makeImage() else {
        throw CUError.failed("Could not mask excluded windows; refusing to return an unmasked screenshot.")
    }
    return result
}

/// Raw PNG capture used by the recorder. Does not touch the frame store, so
/// it is safe to call from the recorder's serial queue.
func captureRawPNG(displayID: CGDirectDisplayID? = nil) throws -> Data {
    let id = displayID ?? CGMainDisplayID()
    let image = try maskedDisplayImage(id)
    guard let bitmap = NSBitmapImageRep(cgImage: image) as NSBitmapImageRep?,
          let png = bitmap.representation(using: .png, properties: [:]) else {
        throw CUError.permission("Screen Recording permission is not granted, or display is unavailable.")
    }
    return png
}

func captureDisplay(
    displayID: CGDirectDisplayID?,
    maxDimension: Int?,
    store: FrameStore
) throws -> Frame {
    let id = displayID ?? CGMainDisplayID()
    let image = try maskedDisplayImage(id)

    let info = displayInfo(id)
    var outWidth = image.width
    var outHeight = image.height
    if let maxDimension, maxDimension > 0, max(image.width, image.height) > maxDimension {
        let scale = Double(maxDimension) / Double(max(image.width, image.height))
        outWidth = max(1, Int((Double(image.width) * scale).rounded()))
        outHeight = max(1, Int((Double(image.height) * scale).rounded()))
    }

    let bitmap: NSBitmapImageRep
    if outWidth == image.width && outHeight == image.height {
        bitmap = NSBitmapImageRep(cgImage: image)
    } else {
        guard let resized = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: outWidth, pixelsHigh: outHeight,
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
        ) else {
            throw CUError.failed("Could not allocate the downscaled bitmap.")
        }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: resized)
        NSImage(cgImage: image, size: NSSize(width: outWidth, height: outHeight))
            .draw(in: NSRect(x: 0, y: 0, width: outWidth, height: outHeight))
        NSGraphicsContext.restoreGraphicsState()
        bitmap = resized
    }

    guard let png = bitmap.representation(using: .png, properties: [:]) else {
        throw CUError.failed("Could not encode the screenshot as PNG.")
    }

    let pixelsPerPoint = info.pointWidth > 0 ? Double(outWidth) / info.pointWidth : 1
    return store.put(
        Frame(
            id: UUID().uuidString,
            png: png.base64EncodedString(),
            image: image,
            displayID: id,
            pixelWidth: outWidth,
            pixelHeight: outHeight,
            pointWidth: info.pointWidth,
            pointHeight: info.pointHeight,
            pixelsPerPoint: pixelsPerPoint,
            originX: info.originX,
            originY: info.originY,
            capturedAt: ISO8601DateFormatter().string(from: Date())
        )
    )
}

/// Crop a region of a previously captured frame from the full-resolution
/// image, then optionally scale it up. Returns a new frame so coordinates
/// stay bound to what the model actually sees.
func zoomFrame(
    frame: Frame,
    x: Double, y: Double, width: Double, height: Double,
    maxDimension: Int?,
    store: FrameStore
) throws -> Frame {
    guard width > 0, height > 0,
          x >= 0, y >= 0,
          x + width <= Double(frame.pixelWidth),
          y + height <= Double(frame.pixelHeight) else {
        throw CUError.badRequest(
            "Zoom region must be inside frame \(frame.id) (\(frame.pixelWidth)x\(frame.pixelHeight))."
        )
    }

    let scaleX = Double(frame.image.width) / Double(frame.pixelWidth)
    let scaleY = Double(frame.image.height) / Double(frame.pixelHeight)
    let cropWidth = Int((width * scaleX).rounded())
    let cropHeight = Int((height * scaleY).rounded())
    let cropX = Int((x * scaleX).rounded())
    // CGImage.cropping(to:) uses a top-left origin, the same as screenshot coordinates.
    let cropY = Int((y * scaleY).rounded())

    guard let cropped = frame.image.cropping(
        to: CGRect(x: cropX, y: cropY, width: cropWidth, height: cropHeight)
    ) else {
        throw CUError.failed("Could not crop the zoom region.")
    }

    let targetWidth: Int
    let targetHeight: Int
    if let maxDimension, maxDimension > 0 {
        let scale = Double(maxDimension) / Double(max(cropped.width, cropped.height))
        targetWidth = max(1, Int((Double(cropped.width) * min(1, scale)).rounded()))
        targetHeight = max(1, Int((Double(cropped.height) * min(1, scale)).rounded()))
    } else {
        targetWidth = cropped.width
        targetHeight = cropped.height
    }

    guard let bitmap = NSBitmapImageRep(
        bitmapDataPlanes: nil, pixelsWide: targetWidth, pixelsHigh: targetHeight,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
        colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
    ) else {
        throw CUError.failed("Could not allocate the zoomed bitmap.")
    }
    // Draw the cropped pixels into the output bitmap (previously the bitmap was
    // encoded empty, so computer_zoom returned a blank image).
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
    NSImage(cgImage: cropped, size: NSSize(width: targetWidth, height: targetHeight))
        .draw(in: NSRect(x: 0, y: 0, width: targetWidth, height: targetHeight))
    NSGraphicsContext.restoreGraphicsState()
    guard let png = bitmap.representation(using: .png, properties: [:]) else {
        throw CUError.failed("Could not encode the zoomed image.")
    }

    let pp = frame.pointWidth > 0 ? Double(targetWidth) / (frame.pointWidth * (width / Double(frame.pixelWidth))) : 1
    return store.put(
        Frame(
            id: UUID().uuidString,
            png: png.base64EncodedString(),
            image: cropped,
            displayID: frame.displayID,
            pixelWidth: targetWidth,
            pixelHeight: targetHeight,
            pointWidth: frame.pointWidth * (width / Double(frame.pixelWidth)),
            pointHeight: frame.pointHeight * (height / Double(frame.pixelHeight)),
            pixelsPerPoint: pp,
            originX: frame.originX + x / frame.pixelsPerPoint,
            originY: frame.originY + y / frame.pixelsPerPoint,
            capturedAt: ISO8601DateFormatter().string(from: Date())
        )
    )
}

/// Overlay a labeled grid so the model picks a cell label (e.g. "C4")
/// instead of guessing pixels. This is a practical grounding workaround
/// for models that cannot count coordinates reliably.
func gridFrame(frame: Frame, rows: Int, columns: Int, store: FrameStore) throws -> Frame {
    guard rows >= 1, rows <= 26, columns >= 1, columns <= 26 else {
        throw CUError.badRequest("Grid must be between 1x1 and 26x26.")
    }
    let width = frame.pixelWidth
    let height = frame.pixelHeight
    guard let bitmap = NSBitmapImageRep(
        bitmapDataPlanes: nil, pixelsWide: width, pixelsHigh: height,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
        colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
    ), let context = NSGraphicsContext(bitmapImageRep: bitmap) else {
        throw CUError.failed("Could not allocate the grid bitmap.")
    }

    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = context
    NSImage(cgImage: frame.image, size: NSSize(width: width, height: height))
        .draw(in: NSRect(x: 0, y: 0, width: width, height: height))

    let cellWidth = Double(width) / Double(columns)
    let cellHeight = Double(height) / Double(rows)
    context.cgContext.setStrokeColor(NSColor.systemCyan.cgColor)
    context.cgContext.setLineWidth(1)
    for column in 1..<columns {
        let x = CGFloat(Double(column) * cellWidth)
        context.cgContext.move(to: CGPoint(x: x, y: 0))
        context.cgContext.addLine(to: CGPoint(x: x, y: CGFloat(height)))
    }
    for row in 1..<rows {
        let y = CGFloat(Double(row) * cellHeight)
        context.cgContext.move(to: CGPoint(x: 0, y: y))
        context.cgContext.addLine(to: CGPoint(x: CGFloat(width), y: y))
    }
    context.cgContext.strokePath()

    let fontSize = max(11, min(28, Int(min(cellWidth, cellHeight) / 3)))
    let font = NSFont.boldSystemFont(ofSize: CGFloat(fontSize))
    let attributes: [NSAttributedString.Key: Any] = [
        .font: font,
        .foregroundColor: NSColor.systemYellow,
        .backgroundColor: NSColor.black.withAlphaComponent(0.55),
    ]
    for row in 0..<rows {
        for column in 0..<columns {
            let label = "\(Character(UnicodeScalar(65 + column)!))\(row + 1)"
            NSString(string: label).draw(
                at: NSPoint(x: column * Int(cellWidth) + 3, y: height - (row + 1) * Int(cellHeight) + 3),
                withAttributes: attributes
            )
        }
    }
    NSGraphicsContext.restoreGraphicsState()

    guard let png = bitmap.representation(using: .png, properties: [:]), let cgImage = bitmap.cgImage else {
        throw CUError.failed("Could not encode the grid image.")
    }
    return store.put(
        Frame(
            id: UUID().uuidString,
            png: png.base64EncodedString(),
            image: cgImage,
            displayID: frame.displayID,
            pixelWidth: width,
            pixelHeight: height,
            pointWidth: frame.pointWidth,
            pointHeight: frame.pointHeight,
            pixelsPerPoint: frame.pixelsPerPoint,
            originX: frame.originX,
            originY: frame.originY,
            capturedAt: ISO8601DateFormatter().string(from: Date())
        )
    )
}

func point(for frame: Frame, x: Double, y: Double) throws -> CGPoint {
    guard x >= 0, y >= 0, x <= Double(frame.pixelWidth), y <= Double(frame.pixelHeight) else {
        throw CUError.badRequest(
            "Coordinate (\(x), \(y)) is outside frame \(frame.id) (\(frame.pixelWidth)x\(frame.pixelHeight))."
        )
    }
    return CGPoint(
        x: frame.originX + x / frame.pixelsPerPoint,
        y: frame.originY + y / frame.pixelsPerPoint
    )
}

func cursorPosition() -> [String: Any] {
    let point = CGEvent(source: nil)?.location ?? CGPoint.zero
    return ["x": point.x, "y": point.y]
}

func frontmostApp() -> [String: Any] {
    let app = NSWorkspace.shared.frontmostApplication
    return [
        "name": app?.localizedName ?? "",
        "pid": app?.processIdentifier ?? 0,
        "bundleId": app?.bundleIdentifier ?? "",
    ]
}
