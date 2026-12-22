# Integrations and usage

How the pieces fit together for each agent, which tools exist, where memory lives, and how to configure it. For the full command reference see the README.

## 1. The tool namespaces

There are three MCP-style namespaces:

| Namespace | Provided by | Purpose |
|---|---|---|
| `computer_core` | the TypeScript computer server (`src/core`) | the `computer_*` desktop tools |
| `computer_ctl` | the OpenCode plugin (`src/plugin`) | session control: request app access, status, release |
| `computer_policy` | the free-pi / Freebuff adapter (`src/adapters/shared`) | the same session control for agents without a native approval API |

In OpenCode's Code Mode, the core tools are called as `tools.computer_core.computer_*`. Direct tools keep their `computer_core_` prefix.

## 2. The core tools

The server registers all tools by default (`COMPUTER_USE_TOOLS=core` reduces the list). Grouped by purpose:

**See and act**
- `computer_launch_app` - open an app by name or bundle id; returns its first screen
- `computer_observe` - the app's accessibility tree: refs, roles, control names and content text (secrets masked); attaches a screenshot when controls have no names
- `computer_press` - press a control by its visible name, searching window controls and the menu bar; reports which control it pressed and lists matches when different roles share the name (pass `role` or `index`); `open: true` verifies and opens a uniquely named item
- `computer_click_ref` - click an element by ref from the latest screen
- `computer_ax_action` - `press`, `set_value` or `confirm` on a ref
- `computer_type` / `computer_key` / `computer_scroll` - typing at the current focus or into one element by `ref` (including several values in order), key chords, scrolling. Typing checks the target after each delivery and falls back from Unicode text to key events and then clipboard paste when the app ignores a method, restoring the clipboard and remembering the method that worked. Each typed value reports `landed` and `delivery` (true, false, or null with the next step in `note`). Key names use US-layout key codes. Every action result also reports `focused` and warns when structured content was removed.
- `computer_scroll_to` - scroll an element's area until a control that is below the visible area is on screen
- `computer_focus_element` - give an element keyboard focus when it has no clickable geometry
- `computer_find_text` / `computer_click_text` - OCR text search and click
- `computer_grid` / `computer_click_cell` - a labeled grid for apps that do not name their controls

**Verify**
- `computer_expect` - is the expected text on screen (and the forbidden text absent)? Pass `ref` to verify one specific element, and `table` for exact row/cell structure. Returns per-check `checks` (`verified`, `failed`, `unknown`), overall `status`, and, when not verified, the next step in `note`/`next`; one unreadable check never fails a check that passed. Table checks normalize the different accessibility layouts an app may expose.
- `computer_diff` - compare two observed states
- `computer_wait_for_text` / `computer_wait_for_window` - poll until it appears

**Files and documents**
- `computer_open_item` - open a named Finder item in `edit`, `preview` (Quick Look) or `default` mode
- `computer_read_text` - read one non-secret element's text in chunks
- `computer_edit_text` - replace exact text inside one editable field
- `computer_finish_task` - verify the bound document window's content with per-check statuses (requires `document` with `windowId` and `includes` or `table`; `name` is optional, so untitled windows work; an app-reported unsaved change fails, while verified content is accepted when the app cannot report save state; one unreadable check never fails a check that passed), close task-opened helper windows, leave the result window in front; a verified finish releases screen control automatically (`released: true`), while a failed finish keeps it held (`released: false`)

**Windows and screens**
- `computer_list_windows` / `computer_list_displays` / `computer_list_apps` / `computer_frontmost_app`
- `computer_screenshot` / `computer_capture_window` / `computer_focus` / `computer_activate_window`
- `computer_window_action` / `computer_set_window_bounds` / `computer_place_window`
- `computer_zoom` / `computer_ocr` / `computer_verify_point` / `computer_click_verified` / `computer_cursor` / `computer_clipboard_read` / `computer_clipboard_write`

**Session and helpers**
- `computer_status` / `computer_reset` / `computer_batch` / `computer_handoff_browser`
- recording and replay: `computer_record_start`, `_stop`, `_status`, `_render`, `computer_replay`
- memory: `computer_recall`, `computer_remember`, `computer_memory_stats`, `_compact`, `_forget`

The OpenCode plugin adds `computer_ctl_request_access`, `computer_ctl_status`, `computer_ctl_release`.

## 3. The OpenCode plugin

`src/plugin/index.ts` connects OpenCode to the core:

- **MCP registration.** The core server is registered but stays disconnected until the user turns it on or submits a desktop task.
- **Command.** `/supervised-computer-use` (alias `/computer-use`) handles `on`, `off`, `release`, `check`, `status`, `mode`, `budget`, `reset`, or a task.
- **Approval.** The session permission rule for `computer_use` is raised as a dialog; the plugin then writes the `computer_core_*` allow rule for the session and clears it on release.
- **Context hook.** Before each model call it updates the task from the user's messages, attaches the desktop skill and safety instructions, hides desktop tools when the screen is not held, and injects recalled memory.
- **Lifecycle.** It watches session events and releases the screen when a run ends, fails or is interrupted.
- **Skill.** `src/plugin/skills/supervised-computer-use/SKILL.md` teaches the agent the workflow. The common action and verification tools (launch, observe, press, click/click_ref, type, key, clipboard, batch, expect, read_text, focus, finish_task) are pinned in Code Mode so the agent does not spend turns searching for them.

### The TUI

`src/tui/index.tsx` is a small OpenCode UI plugin. OpenCode's built-in permission panel omits the message for custom actions, so this renders "Allow OpenCode to control X for this session?" above the composer.

## 4. Adapters for other agents

### free-pi (pi)

After `supervised-computer-use install freepi`:

- `.pi/mcp.json` gets `computer_core` and `computer_policy`.
- `.pi/prompts/computer-use.md` provides the `/computer-use <task>` command.
- `.agents/skills/computer-use/SKILL.md` holds the agent rules.

Approval is a prompt on the controlling terminal. No terminal channel means the agent is told to ask the user to run the CLI fallback:

```bash
npx supervised-computer-use approve --session free-pi --apps TextEdit --task "your request"
npx supervised-computer-use approve --session free-pi --release
```

### Freebuff

After `supervised-computer-use install freebuff`:

- `.agents/mcp.json` gets the two servers.
- `.agents/skills/computer-use/SKILL.md` holds the rules, used with `/skill:computer-use <task>`.
- A marked section is added to `AGENTS.md` (`<!-- computer-use:start -->` ... `<!-- computer-use:end -->`), replaced on reinstall.

The same terminal approval fallback applies, with `--session freebuff`.

### The policy server

`src/adapters/shared/policy-mcp.ts` is shared by both adapters. It offers `computer_policy_check`, `computer_policy_request_access`, `computer_policy_status` and `computer_policy_release`, and prompts on `/dev/tty`. It never imports an agent SDK; each adapter supplies only a name, a default session id and the fallback command text.

## 5. Providers

`src/providers/` picks the backend for the current platform:

| Platform | Backend | Capabilities |
|---|---|---|
| macOS | Swift helper (`src/native`) | Full: accessibility tree, windows, safety facts, text control |
| Linux (X11) | `linux.ts` | Visual only: screenshot, click, drag, type, keys, scroll, clipboard, window list, launch/activate |
| Windows | `windows.ts` | Visual only: same set through PowerShell |

All three speak the same line-based JSON protocol. On Linux the external tools are `xdotool`, `wmctrl`, ImageMagick (`import`/`convert`), `xclip` or `xsel`, `xrandr`; Wayland is not supported. On Windows everything runs through `powershell.exe`. The portable providers have no accessibility tree and no gate-level facts, so the macOS helper is where the full safety model lives.

## 6. Memory

`src/memory/` keeps a small, local store of verified past work:

- **What is stored:** after `computer_expect`/`computer_diff`/OCR verifies a result, `computer_remember` writes an experience (app, intent, screen fingerprint, chosen label/method, verified outcome, evidence id). Failures can be stored as negatives.
- **Anti-poisoning:** the model cannot write free text into memory. It must cite an evidence id from the audit log, and the evidence must be a verified event.
- **What is scrubbed:** frame ids, state ids, screenshots, typed text, find/replace text, and anything with a secret-like key name.
- **Recall:** `computer_recall` scores stored cases by intent overlap, screen text overlap, accessibility signature, recency and past success, and returns up to 3 short summaries.
- **Staleness:** a record for a different app version is rejected after an app update.
- **Maintenance:** `computer_memory_stats`, `computer_memory_compact` (30-day expiry, per-app caps) and `computer_memory_forget` (requires `confirm: true`).
- **Location:** `~/.local/share/supervised-computer-use/memory/` (override with `SUPERVISED_COMPUTER_USE_MEMORY_DIR`).

## 7. Configuration

Set these in the environment your agent starts the server with:

| Variable | Default | Effect |
|---|---|---|
| `COMPUTER_USE_MAX_STEPS` | not set | Starting step limit for a task |
| `COMPUTER_USE_TIMEOUT_MS` | not set | Starting time limit in milliseconds |
| `COMPUTER_USE_HIDE_OTHERS` | on | `0` keeps other apps visible |
| `COMPUTER_USE_EXCLUDE_BUNDLES` | not set | Extra apps to black out in screenshots |
| `COMPUTER_USE_DRY_RUN` | off | `1` logs actions without doing them |
| `COMPUTER_USE_TOOLS` | all | `core` for the main tool set |
| `COMPUTER_USE_SESSION_ID` | adapter default | Session id used by the policy tools |
| `SUPERVISED_COMPUTER_USE_DATA_DIR` | `~/.local/share/supervised-computer-use` | Policy and memory data |
| `SUPERVISED_COMPUTER_USE_LOCK_DIR` | temp folder | Screen lock location |
| `SUPERVISED_COMPUTER_USE_NATIVE` | built helper | Override the helper binary |
| `SUPERVISED_COMPUTER_USE_SERVER_BIN` | auto-detected Node | Runtime for the server |
| `SUPERVISED_COMPUTER_USE_MEMORY_DIR` | data dir `/memory` | Memory location |
| `SUPERVISED_COMPUTER_USE_CONFIRM` | `/usr/bin/osascript` | Program used for the human confirmation dialog |

## 8. Practical examples

In OpenCode:

```
/supervised-computer-use In TextEdit, create a document named hello.txt that says hello
/supervised-computer-use open my "Groceries" note and summarize it
/supervised-computer-use mode auto
/supervised-computer-use budget task 80 10m
```

From the terminal:

```bash
supervised-computer-use doctor
supervised-computer-use mode skip
supervised-computer-use budget global 100 15m
supervised-computer-use approve --session freebuff --apps TextEdit,Finder --task "make a note"
npx supervised-computer-use approve --session freebuff --release
```

Inside a task, using Code Mode, the agent works like this:

1. `tools.computer_ctl.request_access({ apps: ["TextEdit"], targets: ["hello.txt"] })` (the task text comes from the user's message, not from this call)
2. `tools.computer_core.computer_launch_app({ identifier: "TextEdit" })`
3. `tools.computer_core.computer_press({ name: "New Document" })`, `tools.computer_core.computer_type({ text: "hello" })`
4. `tools.computer_core.computer_expect({ text: "hello" })` (add `ref` to verify one specific element, or `table` for exact rows/cells; check `status`)
5. `tools.computer_ctl.release()`

## 9. Where things are stored

- Approvals, logs, task text, budget and mode: `~/.local/share/supervised-computer-use/`
- Memory: `~/.local/share/supervised-computer-use/memory/`
- Permission-holding launcher: `~/Library/Application Support/supervised-computer-use/bin/`
- Screen lock: the system temp folder (`supervised-computer-use/session.lock`)

## 10. Removing an integration

`npm uninstall -g supervised-computer-use`, then delete the entries the installer added (`.opencode/plugins/computer-use/`, the `computer_core_*` rule, `.pi/mcp.json` or `.agents/mcp.json` servers, the `AGENTS.md` section), the data folders above, and the "Supervised Computer Use" entries in System Settings.
