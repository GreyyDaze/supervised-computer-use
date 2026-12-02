import CoreGraphics
import Foundation

enum CUError: Error {
    case badRequest(String)
    case permission(String)
    case notFound(String)
    case failed(String)
    case selectionChanged(String)
    case selectionAmbiguous(String)
    case selectionUnverified(String)

    var code: String {
        switch self {
        case .badRequest: return "bad_request"
        case .permission: return "permission_missing"
        case .notFound: return "not_found"
        case .failed: return "failed"
        case .selectionChanged: return "selection_changed"
        case .selectionAmbiguous: return "selection_ambiguous"
        case .selectionUnverified: return "selection_unverified"
        }
    }

    var message: String {
        switch self {
        case .badRequest(let m), .permission(let m), .notFound(let m), .failed(let m),
             .selectionChanged(let m), .selectionAmbiguous(let m), .selectionUnverified(let m): return m
        }
    }
}

struct Reply {
    let id: Int
    let result: [String: Any]?
    let error: CUError?

    static func ok(_ id: Int, _ result: [String: Any]) -> Reply {
        Reply(id: id, result: result, error: nil)
    }

    static func err(_ id: Int, _ error: CUError) -> Reply {
        Reply(id: id, result: nil, error: error)
    }

    var json: [String: Any] {
        if let error {
            return [
                "id": id,
                "ok": false,
                "error": ["code": error.code, "message": error.message],
            ]
        }
        return ["id": id, "ok": true, "result": result ?? [:]]
    }
}

private let outputLock = NSLock()

private func writeLine(_ object: [String: Any]) {
    guard var data = try? JSONSerialization.data(withJSONObject: object, options: []) else { return }
    data.append(10) // newline-delimited JSON
    outputLock.lock()
    defer { outputLock.unlock() }
    FileHandle.standardOutput.write(data)
}

func emit(_ reply: Reply) {
    writeLine(reply.json)
}

/// Unsolicited event (no request id), e.g. {"event":"user_stop"}. Safe from any thread.
func emitEvent(_ event: [String: Any]) {
    writeLine(event)
}

func stringParam(_ params: [String: Any], _ key: String) -> String? {
    params[key] as? String
}

/// A number stored in [String: Any]. `as? Double` returns nil for a CGFloat (and AX frames,
/// screen sizes and origins are CGFloat), which silently turned positions into 0.
func number(_ value: Any?) -> Double? {
    switch value {
    case let double as Double: return double
    case let float as CGFloat: return Double(float)
    case let int as Int: return Double(int)
    case let number as NSNumber: return number.doubleValue
    default: return nil
    }
}

func intParam(_ params: [String: Any], _ key: String) -> Int? {
    (params[key] as? NSNumber)?.intValue
}

func boolParam(_ params: [String: Any], _ key: String, default defaultValue: Bool = false) -> Bool {
    (params[key] as? Bool) ?? defaultValue
}

func doubleParam(_ params: [String: Any], _ key: String) -> Double? {
    (params[key] as? NSNumber)?.doubleValue
}

func stringArrayParam(_ params: [String: Any], _ key: String) -> [String] {
    (params[key] as? [Any])?.compactMap { $0 as? String } ?? []
}
