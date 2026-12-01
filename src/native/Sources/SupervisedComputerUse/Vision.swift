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
