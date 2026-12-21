# Architecture

This document explains how the system is put together, how one action flows through it, and why it is designed this way. Details of the safety rules are in [safety-and-security.md](./safety-and-security.md); the Swift side is in [macos-native-implementation.md](./macos-native-implementation.md).

## 1. The shape of the system

High level: who talks to whom.

```mermaid
flowchart LR
  U["You"] --> A["Coding agent<br/>OpenCode / free-pi / Freebuff"]
  A -->|"tool calls"| C["Computer server<br/>src/core"]
  A -->|"commands, approvals"| P["Agent adapter<br/>src/plugin, src/adapters"]
  P <--> S[("Shared state<br/>grants, lock, task, budget")]
  C <--> S
  C -->|"one JSON command per line"| D["Desktop backend"]
  D --> M["Your apps"]
```

Detailed: what happens inside the server and the desktop backend.

```mermaid
flowchart LR
  A["Coding agent"] -->|"computer_* tools"| I["index.ts<br/>pipeline and tool registry"]
  A -->|"computer_ctl_* / policy tools"| P["Plugin or adapter"]
  P --> S[("src/policy<br/>grants, lock, task, budget, mode, audit")]
  I --> S

  I --> G["guardedCall<br/>budget, stuck check, approval, level"]
  G --> GT["Safety gate<br/>gate.ts + live screen facts"]
  G --> IG["Item guard<br/>named items only"]
  G --> SH["Shield and verification<br/>shield.ts"]
  G --> BR["NativeBridge<br/>src/core/bridge.ts"]

  BR -->|"stdin/stdout<br/>id, method, params"| SW["Swift helper<br/>src/native"]
  SW --> AX["Accessibility API<br/>apps, windows, elements"]
  SW --> CG["CoreGraphics<br/>clicks, keys, typing"]
  SW --> VS["Vision<br/>OCR and text redaction"]
  SW --> SC["Screen capture<br/>frames, zoom, grid"]
  SW --> WM["Window management<br/>bound window tokens"]
  SW --> ES["Esc stop monitor"]
  SW --> TCC["Permission launcher<br/>stable code identity"]
```


Nothing in the system trusts the model for a security decision. The model asks for an action; the checks around it decide whether the action may happen.

## 2. Components and responsibilities

### The computer server - `src/core`

The MCP server the agent talks to. It exposes the `computer_*` tools and owns every check between a request and the desktop.

| File | Responsibility |
|---|---|
| `index.ts` | The composition root: creates the server and the bridge, holds the action pipeline and shared state, wires the safety check, registers the remaining tools, and connects the transport |
| `bridge.ts` | Speaks the line-based JSON protocol to one long-lived helper process, matches replies to requests, handles timeouts and crashes |
| `security.ts` | The policy the server enforces: approved apps, the access table, which methods need approval, the pure `decide()` function, audit writing, safe output paths |
| `gate.ts` | The safety check's pure decision: never / secret / commit-point rules, modes, and the human dialog |
| `shield.ts` | What the model may see: task scope, item labels, secret masking, content normalization and table checks, result filtering |
| `accessibility-index.ts` | Turns one AX tree into per-ref facts (role, text, ancestors, flags) |
| `screen-state.ts` | The agent-facing tree format, snapshots and diffs |
| `session-lifecycle.ts` | Arm the Esc stop, hide other apps, restore on release |
| `window-tools.ts` | Window listing, binding tokens, window actions and placement |
| `visual-tools.ts` | OCR text search, grid clicks, point verification |
| `memory-tools.ts` | Recall, remember and maintenance tools |
| `recording-tools.ts` | Screen recording and replay |
| `limits.ts` | Step/session budgets, the stuck detector, batch step validation |
| `errors.ts` | Turns low-level tool errors into the next step for the agent |
| `constants.ts`, `context.ts` | Shared limits and small result types |
| `permission-setup.ts` | Guided macOS permission setup |
| `doctor.ts` | Environment report: helper built, signature, permissions |

### The agent adapters

- **`src/plugin` (OpenCode).** Registers the MCP server, the command, the approval dialog, the context hook, the desktop skill and three session tools. It is thin: decisions live in `src/policy`.
- **`src/adapters` (free-pi, Freebuff).** A shared policy MCP server plus prompt/skill files copied into the user's project by the installer.

### Shared state - `src/policy`

Agent-neutral. It owns the grants, the exclusive screen lock, the task record, budgets, the mode and the audit log. Because it is file-based, three separate processes (plugin, server, CLI) agree on one truth.

### The desktop backends - `src/providers` and `src/native`

One protocol, several implementations. macOS uses the Swift helper for the full feature set; Linux and Windows use dependency-free TypeScript providers with visual input only.

### Supporting modules

- `src/memory`: verified-experience memory, recall scoring, scrubbing, maintenance.
- `src/install` and `src/cli.ts`: setup, installer, doctor, budgets, modes, terminal approval.
- `src/tui`: one UI slot showing the app approval message in OpenCode.

## 3. Execution lifecycle of one action

1. **The agent calls a tool** (for example `computer_click_ref`) with parameters from the latest screen.
2. **Tool wrapper.** The server's registration wrapper sends every result through the secret filter on the way back.
3. **Pipeline (`guardedCall`).**
   - Budget and stuck-detector check.
   - State and path checks: a ref must come from the latest screen; recording paths must stay in allowed folders.
   - The policy is loaded from disk.
   - The target apps of the action are worked out (frontmost app, target pid, the app a ref belongs to, or the window's owner).
   - `decide()` checks the approval and the app level for every target.
   - In-place edits must be anchored to the named document.
   - A session stopped by Esc refuses everything.
   - On the first action of a session: resume input, arm Esc, hide other apps.
4. **Safety check (`gateAction`).** Facts are read from the live screen (target element, focused control, menu info, settings page), the pure rule set decides, and the human is asked if needed. Refusals throw; a secret field hands control to the user.
5. **Item guard.** List items, selections and named files are checked against the items in the user's request, before and after the key.
6. **Task re-check.** The task must not have changed while dialogs were open.
7. **Execution.** The helper performs the operation (or the dry-run logs it).
8. **Observation.** The screen is read again, the result is filtered, and the action is added to the audit log.
9. **Verification and reporting.** Every action result reports what changed (`screen`), where focus went (`focused`), and warns when structured content was removed. Tools like `computer_expect` compare what the model saw with expected text, a specific target `ref`, or optional exact table rows/cells; table structures are normalized from the different accessibility layouts an app may expose before comparison. Verification reports each check separately (`verified`, `failed`, or `unknown`) and gives the next step when the target or structure cannot be read; one unreadable check never fails or downgrades a check that passed. `computer_finish_task` verifies the bound document window's content and save state: an app-reported unsaved change fails, while verified content is accepted when the app cannot report save state (for example an untitled or autosaved document). A verified finish marks the task released and frees the screen lock; a failed finish keeps control held. Memory is written only from verified evidence. Observations include a one-line summary of item and element counts.
10. **Release.** A verified `computer_finish_task` releases the screen automatically from the shared task state; otherwise the agent calls `computer_ctl_release`. The session lock is freed, the plugin hides the desktop tools, and apps hidden by this session are restored.

## 4. TypeScript ↔ Swift communication

- Transport: the helper's standard input and output, one JSON object per line.
- Request: `{"id": 1, "method": "get_app_state", "params": {"pid": 123}}`
- Reply: `{"id": 1, "ok": true, "result": {...}}` or `{"id": 1, "ok": false, "error": {"code": "...", "message": "..."}}`
- Events: `{"event": "user_stop", ...}` (no id), emitted when the user presses Esc.

`NativeBridge` keeps one child process, numbers requests, and rejects all pending calls if the helper times out or exits. The helper keeps only session state between requests: open refs, captured frames, bound windows, the permission watcher and the stop flag. The same wire format is implemented by the Linux and Windows providers, so the server does not change with the platform.

## 5. Design decisions and why

- **The model is untrusted; the user is trusted.** Hence checks outside the model, modes only the user can change, and item scope taken from the user's own words.
- **Fail closed.** Unknown settings page, unverifiable window or selection, missing content verification: refuse, never guess.
- **One enforcement point per concern.** Every tool result passes the secret filter; every native call passes the pipeline; every input passes the safety check.
- **Bind to live objects, not names.** Refs belong to a screen state; coordinates belong to a frame; windows belong to a bound token. A changed screen invalidates old plans.
- **Verify, don't trust return codes.** Actions must produce the expected observable change before they count as done. Verification is target-addressed and honest about uncertainty: when placement or structure cannot be read it reports `unknown` with the next step instead of a false pass or a misleading failure.
- **Secrets hidden, content visible.** Normal app content is shown so the agent can act and verify its own work; secrets and password fields are masked.
- **One protocol, several backends.** The agent-facing server is platform-independent; only the desktop layer changes.
- **File-based shared state.** Separate processes can coordinate without a daemon, and a crashed session is detected and cleaned up.

## 6. Folder map

```
src/
├── core/        MCP server, pipeline, gate, shield, windows, memory tools, recording
├── policy/      grants, lock, task, budget, audit, policy CLI and MCP service
├── plugin/      OpenCode adapter (command, approval, tools, skill)
├── adapters/    free-pi and Freebuff adapters
├── providers/   Linux and Windows backends, shared protocol
├── memory/      experience memory
├── install/     installer
├── native/      Swift helper + launcher
├── tui/         OpenCode UI slot
└── paths.ts, cli.ts
```
