# macOS native implementation

The Swift helper in `src/native/` is the only part of the project that touches the desktop. Everything else (approval, privacy filtering, safety rules, budgets) is decided in TypeScript. The helper has a narrow responsibility: it executes one named operation and reports what happened, or refuses.

## 1. Helper architecture

```
SupervisedComputerUse (executable, src/native/Sources/SupervisedComputerUse)
├── main.swift             request loop: read one JSON line, run one method, write one reply
├── Protocol.swift         error types, reply format, shared parameter readers
├── Accessibility.swift    app elements, refs, selection, Finder items
├── WindowManagement.swift window IDs, actions, bounds, placement
├── Windows.swift          window list and window capture
├── Screen.swift           displays, frames, zoom, grid, coordinates
├── Vision.swift           OCR and text search
├── Input.swift            mouse, keyboard, typing, scrolling
├── Session.swift          Esc stop monitor, host app, hide/unhide
├── System.swift           clipboard, app launching, activation, desktop waits
├── TextEditing.swift      targeted text edits and sensitive-field checks
├── DocumentWindows.swift  document and Quick Look verification
├── Recording.swift        frame recorder and video render
├── PermissionChanges.swift  macOS permission-change notifications
├── PermissionEntries.swift  optional TCC entry-state advice
└── SelfResponsible.swift  stable permission identity through a launcher
```

`ComputerUseLauncher` is a second, tiny executable: the stable permission holder described below. `DarwinNotify` is a small system-library wrapper for the notification API used by `PermissionChanges.swift`.

## 2. How TypeScript talks to Swift

The bridge is `src/core/bridge.ts` (`NativeBridge`) on the TypeScript side and the `readLine` loop in `main.swift` on the Swift side.

- **Transport:** standard input and standard output, one JSON object per line.
- **Request:** `{"id": 1, "method": "capture_display", "params": {"maxDimension": 1400}}`
- **Success:** `{"id": 1, "ok": true, "result": {...}}`
- **Failure:** `{"id": 1, "ok": false, "error": {"code": "permission_missing", "message": "..."}}`
- **Events:** objects without an id, e.g. `{"event": "user_stop", "key": "escape", "at": "..."}` when the user presses Esc.

The TypeScript side keeps one child process, numbers requests, and matches replies to pending promises. A timeout, a closed pipe or a helper crash rejects every pending call. Error codes are `bad_request`, `permission_missing`, `not_found`, `failed`, `selection_changed`, `selection_ambiguous` and `selection_unverified`.

The same protocol is implemented by the portable Linux and Windows providers in `src/providers/`, so the TypeScript core does not change when the platform changes. Those providers implement only visual methods (screenshot, click, type, keys, clipboard, window listing) and have no accessibility tree.

## 3. Accessibility API usage

macOS lets a trusted process inspect and control other apps through the Accessibility API (`AXUIElement`).

- `Accessibility.swift` walks an app's windows and children into a tree, capped by depth and node count. It also walks the app's menu bar (up to 300 nodes, marked `menubar`) so menu bar items and menu commands are searchable by name; those nodes stay out of the observed window tree.
- Each element gets a short ref (`e1`, `e2`, ...) stored in `AXStore`. A new observation creates a new store state with a new `stateId`, so a ref from an old screen is rejected as stale.
- Nodes carry role, title, description, value, subrole, disabled/selected flags and a Finder file-list marker. Numeric controls also expose `minValue`, `maxValue` and `numberValue`, so the agent reads a slider's real range instead of guessing it from the screen.
- A "scratch" store is used for reads that belong to the safety check, so checking the screen never invalidates the agent's refs.
- `focusedElementInfo`, `menuInfo` and `selectedItems` read the focused control, the menu bar (Undo state, shortcut target) and the current selection. The focused control also includes its own and descendant text, so typing into table cells and composite fields can be verified before and after. The action pipeline uses `focused_element` after each action to report where focus went.
- Document verification (`DocumentWindows.swift`) reads text areas, documents and structured content (tables, grids and their cells) inside the bound window, so an untitled note whose body is a table attachment is verified by its actual cell text. It also reports whether any plain text could be read (`readable`), so verification can mark a text check `unknown` instead of failing it. Sidebar outlines are excluded.
- `scrollToVisible` brings an off-screen element into view. It uses the element's own scroll action when available, otherwise it scrolls the nearest ancestor with a visible frame by posting wheel events at that container's center. An AX scrollbar attribute is not required, which is why this works in apps such as System Settings. `focusElement` then gives the element keyboard focus when it has no clickable position.

## 4. CoreGraphics input handling

`Input.swift` posts synthetic events with CoreGraphics:

- `click` sends mouse down/up with the correct click counter, so a second click on a selected file is "open", not "rename".
- `drag` sends mouse-down, 12 intermediate moves, mouse-up. It stops moving if Esc was pressed, but always releases the button.
- `typeText` sends a Unicode keyboard event, so any language works.
- `typeKeyText` types text as one key event per character (US layout, with Shift for capitals and shifted symbols). The TypeScript core falls back to it, and then to clipboard paste, when an app ignores Unicode typing, verifying the target after each method.
- `pressKey` maps US-layout virtual key codes and modifier flags (`cmd+s`, `shift+tab`). A single uppercase letter applies Shift.
- `scroll` posts pixel-based wheel events. A variant takes a point and a target process, so wheel events land in a specific scrollable container without moving the user's cursor.

Events go to the global HID tap by default, or to one process with `postToPid` when a target PID is given, so the user's real cursor and focus are not hijacked.

## 5. Vision OCR

`Vision.swift` uses Apple's Vision framework on the Mac:

- `recognizeText` runs `VNRecognizeTextRequest` (accurate, language correction) and returns each line's text, box and confidence in screenshot pixel space.
- `findText` filters those results by a query (exact or contains), which gives text-based grounding: the agent names a label instead of counting pixels.
- `redactedBitmap` draws the capture and blacks out only explicitly hidden regions; normal app content, including text, stays visible.

## 6. Screenshot capture

`Screen.swift` captures displays with `CGDisplayCreateImage`:

- The host app's windows (the terminal or IDE the agent runs in) and any app in `COMPUTER_USE_EXCLUDE_BUNDLES` are painted over, using window z-order so an approved window in front stays visible. If masking fails, no image is returned.
- A `Frame` stores the image, its scale, its display origin and a `frameId`. Frames expire after 8 captures, so an old plan cannot act on a changed screen.
- Coordinates are always bound to a frame: the pixel you clicked must come from the frame you looked at.
- `zoom` crops from the full-resolution image, `grid` overlays labeled cells (A1, B2, ...) for apps that do not name their controls, and `capture_window` crops the display image to one window's bounds.

## 7. Window management

`WindowManagement.swift` matches Accessibility windows to the numeric window IDs from the window server using a private-but-stable accessor (`_AXUIElementGetWindow`), never by title or geometry.

- A window is bound to a random token when listed. An action must present that token, and the binding is consumed once. A window that changed or closed is rejected.
- Supported actions: focus, minimize, restore, maximize, enter/exit full screen, close, move/resize, and place in a half or corner of a display.
- Results are verified after the change (for example, the window is really in front), and the outcome says `applied`, `unchanged`, `adjusted`, `not_applied`, `needs_user` or `closed`.
- A close that opens a save dialog is reported as `needs_user`: the agent must not press Save, Discard or Cancel for you.
- One unapproved window can be closed after a one-time confirmation. That does not approve the app.

## 8. Permission checks

Two macOS grants are needed:

- **Accessibility** - to read and control other apps, and to post input.
- **Screen Recording** - to capture the screen.

The `permissions` method checks both (and does a real test capture), reports the app macOS considers responsible, and can include launcher entry advice. Without Accessibility, the helper refuses input instead of reporting "ok" while macOS silently drops events.

### Stable permission identity

macOS ties these grants to the responsible process. The helper changes on every build, so its signature changes and grants go stale. `SelfResponsible.swift` solves this:

- A tiny launcher is installed once at `~/Library/Application Support/supervised-computer-use/bin/Supervised Computer Use` and is never replaced.
- The helper re-launches under that launcher, which becomes the responsible process. Rebuilt helpers keep the grant.
- `ComputerUseLauncher/main.swift` starts the current helper as a child and passes signals through.

## 9. Esc-key monitoring

`Session.swift` (`StopMonitor`) installs a keyboard event tap on its own run-loop thread while a session is armed:

- On a real (human) Esc, it sets the stopped flag, consumes the key, and emits the `user_stop` event.
- The TypeScript core ends the session, revokes approvals and disarms the tap.
- Input methods call `ensureNotStopped()` before acting, so nothing runs after a stop.
- The tap is disabled between sessions, so the user's keys are not routed through the helper while idle.
- Esc posted by the helper itself is ignored, so the agent cannot trigger the stop.

The tap needs Accessibility. Without it, the helper reports Esc-stop as unavailable instead of pretending.

## 10. Build requirements and native dependencies

- macOS 13 or newer, Xcode Command Line Tools (`xcode-select --install`).
- Swift Package Manager: `cd src/native && swift build -c release`, or `npm run build:native`.
- No third-party Swift packages. Dependencies are Apple frameworks only: AppKit, ApplicationServices (Accessibility), CoreGraphics, Vision, Foundation, CryptoKit, Darwin, Dispatch, plus a small system-library wrapper for Darwin notifications.
- The built binary is `src/native/.build/release/SupervisedComputerUse`. The installer builds it automatically, and `supervised-computer-use doctor` reports its signature and permissions.

## 11. Design decisions

- **Fail closed.** Unknown page, unknown role, failed text scan, unverified window, unreadable selection: all refuse rather than guess.
- **Verify, never trust a return code.** A click that "succeeded" still has to produce the expected change; a window action is re-read; an open is confirmed by the destination window.
- **The helper does not decide policy.** It does not know which apps are approved. It executes and reports; the TypeScript side decides.
- **Refs and frames are one-use context.** Both expire, so a stale plan cannot act on a new screen.
- **Secrets stay masked in text.** Normal app content is shown in observations and screenshots; excluded host windows are still painted over, and secret filtering runs before text results, logs or audit records leave the server.
