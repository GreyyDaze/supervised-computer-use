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
    private var textScans: [String: ScreenTextScan] = [:]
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

    func offerText(_ scan: ScreenTextScan, for id: String) {
        textScans[id] = scan
    }

    func revealText(frameID: String, ids: Set<Int>) throws -> String {
        guard let frame = get(frameID), let scan = textScans.removeValue(forKey: frameID) else {
            throw CUError.notFound("This screenshot text scan is no longer available.")
        }
        let candidates = Set(scan.candidates.filter { $0["revealable"] as? Bool == true }.compactMap { $0["id"] as? Int })
        return try scan.render(frame, allow: candidates.intersection(ids))
    }

    func prune(keepRecent count: Int) -> Int {
        let target = max(0, min(count, order.count))
        let removeCount = order.count - target
        guard removeCount > 0 else { return 0 }
        let removed = Array(order.prefix(removeCount))
        order = Array(order.dropFirst(removeCount))
        for id in removed { remove(id) }
        return removed.count
    }

    private func trim(to count: Int) {
        while order.count > count {
            let oldest = order.removeFirst()
            remove(oldest)
        }
    }

    private func remove(_ id: String) {
        frames.removeValue(forKey: id)
        textScans.removeValue(forKey: id)
    }
}

func listDisplays() -> [[String: Any]] {
    var count: UInt32 = 0
    CGGetOnlineDisplayList(0, nil, &count)
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    CGGetOnlineDisplayList(count, &ids, &count)

    return ids.map { id in
        let bounds = CGDisplayBounds(id)
        return [
            "displayId": id,
            "pixelWidth": CGDisplayPixelsWide(id),
            "pixelHeight": CGDisplayPixelsHigh(id),
            "pointWidth": bounds.width,
            "pointHeight": bounds.height,
            "originX": bounds.minX,
            "originY": bounds.minY,
            "isMain": id == CGMainDisplayID(),
        ]
    }
}

private func displayInfo(_ id: CGDirectDisplayID) -> (pointWidth: Double, pointHeight: Double, originX: Double, originY: Double) {
    let bounds = CGDisplayBounds(id)
    return (Double(bounds.width), Double(bounds.height), Double(bounds.minX), Double(bounds.minY))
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
    guard let png = try redactedBitmap(image, width: image.width, height: image.height)
        .representation(using: .png, properties: [:]) else {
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

    let bitmap = try redactedBitmap(image, width: outWidth, height: outHeight)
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

    let bitmap = try redactedBitmap(cropped, width: targetWidth, height: targetHeight)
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
    let bitmap = try redactedBitmap(frame.image, width: width, height: height) { context in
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
    }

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
