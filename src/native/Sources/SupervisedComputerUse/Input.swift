import CoreGraphics
import Darwin
import Foundation

/// US-layout virtual key codes. Explicit map avoids parallel-array drift.
private let keyCodes: [String: CGKeyCode] = [
    "a": 0, "b": 11, "c": 8, "d": 2, "e": 14, "f": 3, "g": 5, "h": 4,
    "i": 34, "j": 38, "k": 40, "l": 37, "m": 46, "n": 45, "o": 31, "p": 35,
    "q": 12, "r": 15, "s": 1, "t": 17, "u": 32, "v": 9, "w": 13, "x": 7,
    "y": 16, "z": 6,
    "0": 29, "1": 18, "2": 19, "3": 20, "4": 21, "5": 23, "6": 22, "7": 26,
    "8": 28, "9": 25,
    "-": 27, "=": 24, "[": 33, "]": 30, "\\": 42, ";": 41, "'": 39, ",": 43, ".": 47, "/": 44, "`": 50,
    "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51,
    "backspace": 51, "escape": 53, "esc": 53, "up": 126, "down": 125,
    "left": 123, "right": 124, "home": 115, "end": 119, "pageup": 116,
    "pagedown": 121, "cmd": 55, "command": 55, "shift": 56,
    "ctrl": 59, "control": 59, "alt": 58, "option": 58,
]

private let keyModifiers: [String: CGEventFlags] = [
    "cmd": .maskCommand, "command": .maskCommand, "shift": .maskShift,
    "ctrl": .maskControl, "control": .maskControl, "alt": .maskAlternate, "option": .maskAlternate,
]

/// Posting to a PID targets that process instead of the global HID tap, so
/// the user's real cursor and focus are not hijacked. Nil = normal input.
private func postEvent(_ event: CGEvent?, targetPID: pid_t?) {
    guard let event else { return }
    if let pid = targetPID {
        event.postToPid(pid)
    } else {
        event.post(tap: .cghidEventTap)
    }
}

private func post(
    _ type: CGEventType,
    _ point: CGPoint,
    _ button: CGMouseButton,
    clickState: Int = 1,
    targetPID: pid_t?
) {
    let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button)
    // The click number within a double or triple click. Without it every click is a single click:
    // Finder then reads a second click on a selected file's name as "rename", not "open".
    event?.setIntegerValueField(.mouseEventClickState, value: Int64(clickState))
    postEvent(event, targetPID: targetPID)
}

func click(
    at point: CGPoint,
    button: String,
    count: Int,
    modifiers: [String] = [],
    targetPID: pid_t? = nil
) throws {
    var modifierCodes: [CGKeyCode] = []
    for name in modifiers {
        guard let code = keyCodes[name.lowercased()] else {
            throw CUError.badRequest("Unknown modifier '\(name)'.")
        }
        modifierCodes.append(code)
    }
    for code in modifierCodes {
        postEvent(CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true), targetPID: targetPID)
    }
    defer {
        for code in modifierCodes.reversed() {
            postEvent(CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false), targetPID: targetPID)
        }
    }

    let cgButton: CGMouseButton
    let down: CGEventType
    let up: CGEventType
    switch button {
    case "right":
        cgButton = .right; down = .rightMouseDown; up = .rightMouseUp
    case "middle":
        cgButton = .center; down = .otherMouseDown; up = .otherMouseUp
    default:
        cgButton = .left; down = .leftMouseDown; up = .leftMouseUp
    }
    for clickState in 1...max(1, min(count, 3)) {
        post(down, point, cgButton, clickState: clickState, targetPID: targetPID)
        post(up, point, cgButton, clickState: clickState, targetPID: targetPID)
        usleep(40_000)
    }
}

func drag(from start: CGPoint, to end: CGPoint, targetPID: pid_t? = nil) {
    post(.leftMouseDown, start, .left, targetPID: targetPID)
    for step in 1...12 {
        if StopMonitor.shared.stopped { break } // always release the button below
        let t = Double(step) / 12
        let point = CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t)
        postEvent(
            CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: point, mouseButton: .left),
            targetPID: targetPID,
        )
        usleep(16_000)
    }
    post(.leftMouseUp, end, .left, targetPID: targetPID)
}

/// Printable characters a US-layout key event can type: character -> (key code, needs Shift).
private let characterKeys: [Character: (CGKeyCode, Bool)] = {
    var map: [Character: (CGKeyCode, Bool)] = [:]
    for ch in "abcdefghijklmnopqrstuvwxyz0123456789-=[]\\;',./` " {
        if let code = keyCodes[String(ch)] { map[ch] = (code, false) }
    }
    for ch in "abcdefghijklmnopqrstuvwxyz" {
        if let code = keyCodes[String(ch)] { map[Character(ch.uppercased())] = (code, true) }
    }
    let shifted: [Character: String] = [
        "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
        "_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", "\"": "'", "<": ",", ">": ".", "?": "/", "~": "`",
    ]
    for (ch, base) in shifted {
        if let code = keyCodes[base] { map[ch] = (code, true) }
    }
    return map
}()

func typeText(_ text: String, targetPID: pid_t? = nil) {
    let characters = Array(text.utf16)
    guard !characters.isEmpty else { return }
    characters.withUnsafeBufferPointer { buffer in
        guard let base = buffer.baseAddress else { return }
        let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true)
        down?.keyboardSetUnicodeString(stringLength: characters.count, unicodeString: base)
        postEvent(down, targetPID: targetPID)
        postEvent(CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false), targetPID: targetPID)
    }
}

/// Type text as ordinary key events, one key per character. Apps that ignore the single
/// Unicode event above (rich text and table cells) still accept these.
func typeKeyText(_ text: String, targetPID: pid_t? = nil) throws {
    var events: [(CGKeyCode, Bool)] = []
    for character in text {
        if character == "\n" || character == "\r" {
            events.append((36, false))
            continue
        }
        if character == "\t" {
            events.append((48, false))
            continue
        }
        guard let entry = characterKeys[character] else {
            throw CUError.badRequest("Key events cannot type '\(character)'; use Unicode typing for it.")
        }
        events.append(entry)
    }
    for (code, shift) in events {
        guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else { continue }
        let flags: CGEventFlags = shift ? .maskShift : []
        down.flags = flags
        up.flags = flags
        postEvent(down, targetPID: targetPID)
        postEvent(up, targetPID: targetPID)
        usleep(4_000)
    }
}

func pressKey(_ combo: String, targetPID: pid_t? = nil) throws {
    let rawParts = combo.split(separator: "+").map { String($0).trimmingCharacters(in: .whitespaces) }
    guard let rawKey = rawParts.last, !rawKey.isEmpty else { throw CUError.badRequest("Empty key combination.") }
    let key = rawKey.lowercased()
    guard let code = keyCodes[key] else {
        throw CUError.badRequest("Unknown key '\(key)'. Use cmd, shift, return, escape, or a-z.")
    }
    var flags: CGEventFlags = rawKey.count == 1 && rawKey.first?.isUppercase == true ? .maskShift : []
    for modifier in rawParts.dropLast() {
        guard let flag = keyModifiers[modifier.lowercased()] else {
            throw CUError.badRequest("Unknown modifier '\(modifier)'. Use cmd, shift, ctrl or option.")
        }
        flags.insert(flag)
    }
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else {
        throw CUError.failed("Could not create keyboard events.")
    }
    // PID-targeted events do not share the global keyboard's modifier state.
    down.flags = flags
    up.flags = flags
    postEvent(down, targetPID: targetPID)
    postEvent(up, targetPID: targetPID)
}

func scroll(delta: Int32, targetPID: pid_t? = nil) {
    postEvent(
        CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: delta, wheel2: 0, wheel3: 0),
        targetPID: targetPID,
    )
}

/// Scroll at a specific point, so the wheel event lands in the right container.
/// With a target PID the event is posted to that app and the user's cursor is not moved.
func scroll(at point: CGPoint, delta: Int32, targetPID: pid_t? = nil) {
    guard let event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: delta, wheel2: 0, wheel3: 0) else { return }
    event.location = point
    postEvent(event, targetPID: targetPID)
}
