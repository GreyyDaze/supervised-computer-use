import AppKit
import Foundation
import Vision

struct OCRResult {
    let text: String
    /// Center in screenshot pixel space, top-left origin.
    let x: Double
    let y: Double
    let width: Double
    let height: Double
    let confidence: Float
}

func recognizeText(in frame: Frame) throws -> [OCRResult] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    let handler = VNImageRequestHandler(cgImage: frame.image, options: [:])
    try handler.perform([request])

    let scaleX = Double(frame.pixelWidth) / Double(frame.image.width)
    let scaleY = Double(frame.pixelHeight) / Double(frame.image.height)

    return (request.results ?? []).compactMap { observation in
        guard let candidate = observation.topCandidates(1).first else { return nil }
        let box = observation.boundingBox
        let x = (box.minX + box.width / 2) * Double(frame.image.width) * scaleX
        let y = (1 - box.maxY + box.height / 2) * Double(frame.image.height) * scaleY
        return OCRResult(
            text: candidate.string,
            x: x,
            y: y,
            width: box.width * Double(frame.image.width) * scaleX,
            height: box.height * Double(frame.image.height) * scaleY,
            confidence: candidate.confidence
        )
    }
}

/// Text-based grounding: the model names a label, the system finds its box.
/// This removes pixel counting from the loop entirely.
func findText(
    in frame: Frame,
    query: String,
    exact: Bool,
    maxResults: Int
) throws -> [[String: Any]] {
    let needle = query.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
    guard !needle.isEmpty else { return [] }
    let matches = try recognizeText(in: frame).filter { result in
        let haystack = result.text.lowercased()
        return exact ? haystack == needle : haystack.contains(needle)
    }
    return Array(matches.prefix(max(1, maxResults))).map { result in
        [
            "text": result.text,
            "x": result.x,
            "y": result.y,
            "width": result.width,
            "height": result.height,
            "confidence": result.confidence,
            "frameId": frame.id,
        ]
    }
}

/// Draws `image` into a new width×height bitmap and blacks out every text region in it, here on
/// this Mac, before anything is encoded. Screenshots show layout, colours and controls; words are
/// read through the accessibility tree, where the server decides what the model may see. If the
/// text scan fails, this throws and no image is produced (fail closed). `extra` draws on top
/// afterwards (grid labels), so it stays visible.
func redactedBitmap(
    _ image: CGImage,
    width: Int,
    height: Int,
    keep: [CGRect] = [],
    hide: [CGRect] = [],
    extra: ((NSGraphicsContext) -> Void)? = nil
) throws -> NSBitmapImageRep {
    let request = VNDetectTextRectanglesRequest()
    do {
        try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
    } catch {
        throw CUError.failed("The text scan failed, so no screenshot is returned.")
    }
    guard let bitmap = NSBitmapImageRep(
        bitmapDataPlanes: nil, pixelsWide: width, pixelsHigh: height,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
        colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
    ), let context = NSGraphicsContext(bitmapImageRep: bitmap) else {
        throw CUError.failed("Could not allocate the screenshot bitmap.")
    }
    NSGraphicsContext.saveGraphicsState()
    defer { NSGraphicsContext.restoreGraphicsState() }
    NSGraphicsContext.current = context
    NSImage(cgImage: image, size: NSSize(width: width, height: height))
        .draw(in: NSRect(x: 0, y: 0, width: width, height: height))
    // Vision boxes are normalized with a bottom-left origin, the same as this context.
    let w = CGFloat(width), h = CGFloat(height)
    NSColor.black.setFill()
    func blackOut(_ box: CGRect) {
        let pad = max(2, box.height * h * 0.15)
        NSRect(x: box.minX * w - pad, y: box.minY * h - pad, width: box.width * w + pad * 2, height: box.height * h + pad * 2).fill()
    }
    for observation in request.results ?? [] {
        let box = observation.boundingBox
        if keep.contains(where: { $0.insetBy(dx: -1 / w, dy: -1 / h).contains(box) }) { continue }
        blackOut(box)
    }
    for box in hide { blackOut(box) }
    extra?(context)
    return bitmap
}
