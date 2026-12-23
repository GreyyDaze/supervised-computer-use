# supervised-computer-use

Let your coding agent use the apps on your Mac - with you in control.

[npm package](https://www.npmjs.com/package/supervised-computer-use): `npm install -g supervised-computer-use`

https://github.com/user-attachments/assets/a36b9d1f-634f-49d2-a7e9-83f20d9fb52c

[Watch the demo (4:18)](https://jumpshare.com/share/qZiS6I1XckHbyZEKui5B): five real Mac tasks, the approval prompts and the safety checks.

## 1. Overview

AI coding agents are good at files and commands, but much of the real work on a computer happens in apps: a note, a file in Finder, a reminder, a setting. This project gives an agent hands in those apps - and keeps a person in charge of them.

It is made for people who use a coding agent (OpenCode, free-pi or Freebuff) and want it to do desktop work without giving it free rein over their machine.

The main value is control:

- You approve each app before the agent can touch it.
- Every click, key press and typed text is checked before it happens.
- Secrets and password fields are masked; normal app content is visible so the agent can verify its own work.
- You can stop everything at any time with the Esc key.

It reduces risk. It does not remove it. Watch it while it works.

## 2. Key Features

- **App-by-app approval.** The agent asks for named apps. You allow or deny them for the session. For now, browsers are view-only; trading apps stay view-only because they move money. Terminals and code editors are click-only. Password managers are always refused.
- **A check before every action.** A safety check looks at what is really on screen before each input. It refuses permission changes, purchases and sign-ins. It hands password fields to you. It asks you before risky actions such as send, delete or submit, depending on the mode you choose.
- **Secrets hidden, content visible.** The agent sees app content - controls, fields, notes, tables and screenshots - so it can act and verify its own work. Recognized secrets (keys, tokens, card numbers, passwords) and password fields stay masked.
- **Verified results.** After an action, the system reads the screen again and reports what changed, where focus went, and warns when structured content (a table, row, cell or text area) disappeared. Verification can target one element or an exact table structure, tolerates duplicate accessibility representations of the same table, and reports each check separately (`verified`, `failed`, `unknown`) so one unreadable check never fails a check that passed. The agent must check the result before saying a task is done; a verified `computer_finish_task` releases screen control automatically, while a failed one keeps it held.
- **Window control.** List windows, focus or move one, resize it, place it on a display, or close it - with one-time consent for a single window when the app is not approved.
- **Budgets and a stuck detector.** Optional step and time limits, and a block after the same action fails three times. Only you can start a new budget.
- **Emergency stop.** Pressing Esc blocks input at once and ends the session.
- **Everything logged.** Each decision is written to a log, with secrets removed.
- **Three agents, one installer.** OpenCode, free-pi and Freebuff are each set up with one command.

## 3. How It Works

The full path of one action:

1. **You ask for something**, e.g. `/supervised-computer-use In TextEdit, make a new document that says hello`. The agent adapter saves your request as the task. This text later decides what the agent may read and touch.
2. **App approval.** The agent asks for the apps it needs, and your agent asks you to allow or deny them (a dialog in OpenCode, a terminal prompt in free-pi and Freebuff). You approve, and the approvals are saved for this session. Only one session can control the screen at a time.
3. **The agent calls a tool**, for example `computer_launch_app`, `computer_observe` or `computer_press`.
4. **The server checks the request.**
   - Is there an approved session, and is it this one?
   - Is every app the action can reach approved, and is the action allowed at that app's level?
   - Does the action stay inside the items your request names?
   - What does the safety check say about this exact action?
5. **The helper acts** - only if all checks pass. It sends the click or key, or reads the screen.
6. **The result is filtered and verified.** Secrets are masked, the screen is read again to see what changed, and table/document structure is checked before finishing.
7. **The decision is logged.** Then the agent continues, or stops and reports.
8. **The task ends** when a verified `computer_finish_task` releases the screen automatically, when the agent releases it, when the session ends, or when you press Esc.

If a check refuses an action, the agent gets a clear error and must not try another route around it.

## 4. Architecture

High level:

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

Detailed:

```mermaid
flowchart LR
  A["Coding agent"] -->|"computer_* tools"| I["index.ts<br/>pipeline and tool registry"]
  A -->|"computer_ctl_* / policy tools"| P["Plugin or adapter"]
  P --> S[("src/policy<br/>grants, lock, task, budget, mode, audit")]
  I --> S

  I --> G["guardedCall<br/>budget, stuck check, approval, level"]
  G --> GT["Safety gate<br/>gate.ts + live screen facts"]
  G --> IG["Item guard<br/>named items only"]
  G --> SH["Privacy filter<br/>shield.ts"]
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

Main parts:

| Part | Where | What it does |
|---|---|---|
| Computer server | `src/core` | Exposes the `computer_*` tools. Masks secrets, applies the safety check, enforces budgets, verifies content and structure, writes the action log. |
| macOS helper | `src/native` | The Swift program that sees and controls the desktop: app structure, screenshots, clicks, keys, typing, windows. It holds the macOS permissions. |
| Shared state | `src/policy` | Approvals, the screen lock, the task text, budgets and the approval log. Used by every agent in the same way. |
| Agent adapters | `src/plugin`, `src/adapters` | Connect an agent to the server. OpenCode gets a plugin with a command, an approval dialog and session tools. free-pi and Freebuff get a small policy server plus prompt and skill files. |
| Memory | `src/memory` | Saves verified past successes and failures, and recalls them next time. |
| Installer and command line | `src/install`, `src/cli.ts` | Writes config files, builds the helper, runs checks, manages budgets and modes. |
| Portable providers | `src/providers` | Basic screenshot-and-input backends for Linux (X11) and Windows, used when the Swift helper is not available. They do not have the macOS-level checks. |

How the parts talk:

- **Agent to server:** the standard tool protocol used by MCP (a common way for AI agents to call tools).
- **Server to helper:** one JSON object per line over standard input and output, e.g. `{"id":1,"method":"capture_display","params":{}}` and `{"id":1,"ok":true,"result":{...}}`. The helper can also send an event by itself, such as a stop event when you press Esc.
- **Between separate processes:** JSON files plus a lock file, so the plugin, the server and the command line all see the same approvals.

## 5. Safety and Governance

### Approval and permission levels

Nothing runs before you approve an app. Approvals belong to one session, and the session must hold the screen lock. Levels:

| App type | Level |
|---|---|
| Browsers | View only for now (guarded browser actions are planned) |
| Trading and broker apps | View only |
| Terminals, code editors (including Xcode) | Click only: left click, scroll and simple press |
| Finder, System Settings and most other apps | Full |
| Password managers | Always refused |

### Action checks

Before every input, the safety check decides from the live screen:

| What the agent is about to do | What happens |
|---|---|
| Change permissions, privacy, security, accounts or payment settings | Refused, always |
| Buy, pay, trade, sign in or create an account | Refused, always. You do these yourself. |
| Type into a password or card field | Handed to you. A dialog asks you to type it yourself; the agent cannot act or see the screen until you click Done. |
| Send, delete, submit, post, download, or click a link inside a web page or document | Asks you, depending on the mode |
| Anything else (typing text, ordinary buttons, menus, switches) | Runs |

### Modes

Everyday actions run in every mode, and the first three rows above apply in every mode.

| Mode | Asks you |
|---|---|
| `manual` | Before every risky action |
| `auto` (default) | Only when the action cannot be undone |
| `skip` | Never |

Only you can change the mode, with `/supervised-computer-use mode ...` in OpenCode or `supervised-computer-use mode ...` in a terminal. The agent cannot change it.

### Privacy and secrets

- Observations and `computer_read_text` show normal app content, including notes, fields and tables.
- Screenshots show normal app content; the terminal and excluded apps are blacked out, and secrets are masked in text results.
- Password fields are never shown or read. Values that look like keys, tokens, card numbers, passwords or recovery phrases are masked in everything returned to the agent and in the logs.
- Typed text and clipboard contents are never saved to disk - only their length.

### Other boundaries

- **Protected areas.** System Settings pages about privacy, security, permissions or accounts are off limits, even for the agent's own access. The check uses permission-related words, not a list of page names, so an unknown page is treated as protected.
- **Named items only.** The agent cannot open, click or select a list item (file, note, email) that your request did not name.
- **Browsers are view-only for now.** Web pages can carry injected instructions, so web work goes to a browser tool such as Playwright MCP while per-action browser guards are being designed.
- **Injected text is data.** On-screen text is never treated as an instruction, and common injection phrases are flagged.
- **The terminal is blacked out** in every screenshot, and other apps are hidden while the agent works (then restored).

### Stop and audit

- **Esc** is watched by the helper while a session runs. It blocks input immediately, ends the session and revokes the approvals.
- **The audit log** records approvals, refusals, each tool action and each safety decision in `~/.local/share/supervised-computer-use/`.

## 6. Installation and Quick Start

### Requirements

- macOS 13 or newer (Apple silicon or Intel)
- Node.js 24 or newer
- Xcode Command Line Tools: `xcode-select --install`
- OpenCode 2.4.2 or newer, if you use OpenCode

### Install

```bash
npm install -g supervised-computer-use
cd /path/to/your/project
supervised-computer-use install opencode    # or: freepi, freebuff
```

The installer builds the macOS helper if needed, adds only its own config entries, and prints the next steps. For OpenCode it adds the app approval rule to `~/.config/opencode/opencode.json(c)` (or `$XDG_CONFIG_HOME/opencode`) and sets up the plugin in your project. Comments in JSONC files are preserved, and if a file cannot be changed safely it prints the exact rule to add. Running it twice changes nothing.

### Grant macOS permissions (once)

Two permissions are needed, both for one program called **Supervised Computer Use**:

- **Accessibility**: to click and type
- **Screen Recording**: to see the screen

In OpenCode, `/supervised-computer-use on` opens each System Settings page in order. Turn on the switch for **Supervised Computer Use**, and setup waits until macOS confirms it. In free-pi and Freebuff, turn both on in System Settings > Privacy & Security.

If an old permission entry from an earlier version is found, setup asks you to remove it with the minus button, then asks macOS to add the current one. Turn on the new switch when it appears. Later helper updates reuse it.

### Check and first run

```bash
supervised-computer-use doctor
```

Then submit a task, for example in OpenCode:

```
/supervised-computer-use In TextEdit, make a new document that says hello
```

### Uninstall

```bash
npm uninstall -g supervised-computer-use
```

Then remove what `install` added to your project (`.opencode/plugins/computer-use/` and the `computer_core_*` rule in `opencode.json(c)`; or `computer_core` / `computer_policy` in `.pi/mcp.json` or `.agents/mcp.json` plus the marked section of `AGENTS.md`). If you remove computer use from OpenCode entirely, also remove the `computer_use` rule from your global OpenCode config. Delete the data folders listed below, and remove "Supervised Computer Use" from Accessibility and Screen Recording in System Settings.

## 7. Usage and Integrations

### OpenCode

Submit a task with `/supervised-computer-use <task>`. OpenCode shows the apps that need approval above **Allow once** and **Reject**. After approval, the desktop tools are available in Code Mode.

| Command | What it does |
|---|---|
| `/supervised-computer-use <task>` | Submit a desktop task and request app approval as needed |
| `/supervised-computer-use on` | Turn computer use on and check permissions |
| `/supervised-computer-use off` | Turn it off |
| `/supervised-computer-use release` | Stop the current task and free the screen, keeping this session's approvals |
| `/supervised-computer-use check` | Check permissions again and request the next missing one |
| `/supervised-computer-use status` | Show whether it is on and the current mode |
| `/supervised-computer-use mode manual\|auto\|skip` | How often the safety check asks you |
| `/supervised-computer-use budget [task\|global] <steps> <time>` | Set limits, e.g. `budget task 80 10m`; `budget none` removes them; `budget` shows them |
| `/supervised-computer-use reset` | Start a new step and time budget for this session |

`/computer-use` works as an alias in OpenCode.

### What the agent can do

The server offers grouped tools, among them:

- **Look and act:** `computer_launch_app`, `computer_observe`, `computer_press` (window controls and menu bar; lists cross-role matches instead of silently picking one), `computer_click_ref`, `computer_ax_action`, `computer_type` (at the current focus, or into one element by `ref`, with per-value verification), `computer_key`, `computer_scroll`, `computer_scroll_to`, `computer_focus_element`, `computer_find_text`, `computer_click_text`, `computer_grid`, `computer_click_cell`
- **Verify:** `computer_expect` (text, one target `ref`, or optional exact table rows/cells; reports per-check status — `verified`, `failed` or `unknown` — with a next step), `computer_diff`, `computer_wait_for_text`, `computer_wait_for_window`
- **Files and documents:** `computer_open_item`, `computer_read_text`, `computer_edit_text`, `computer_finish_task` (verifies exact text or table structure with per-check statuses; an app-reported unsaved change fails, while verified content is accepted when the app cannot report save state; a verified finish releases screen control automatically)
- **Windows and screens:** `computer_list_windows`, `computer_list_displays`, `computer_screenshot`, `computer_capture_window`, `computer_focus`, `computer_window_action`, `computer_set_window_bounds`, `computer_place_window`
- **Session and helpers:** `computer_status`, `computer_reset`, `computer_batch`, `computer_handoff_browser`, recording and replay tools, memory tools

The plugin also adds session tools: `computer_ctl_request_access`, `computer_ctl_status` and `computer_ctl_release`.

### free-pi

After `supervised-computer-use install freepi`, start free-pi, answer **y** to *Trust this folder?*, and check that `/mcp` shows `computer_core` and `computer_policy`. Then use `/computer-use <task>`.

### Freebuff

After `supervised-computer-use install freebuff`, start Freebuff and answer **y** when it asks to load `.agents`. Then use `/skill:computer-use <task>`.

If Freebuff cannot show the approval prompt, approve from another terminal:

```bash
npx supervised-computer-use approve --session freebuff --apps TextEdit --task "your request"
npx supervised-computer-use approve --session freebuff --release     # when finished
```

A terminal approval lasts 30 minutes (`--minutes` changes it). `--task` is your request in your own words, and it decides what the agent may read.

### Settings

Set these in the environment your agent starts the server with.

| Variable | Default | What it does |
|---|---|---|
| `COMPUTER_USE_MAX_STEPS` | not set | Optional starting step limit. With neither budget variable set, tasks have no step or time budget. |
| `COMPUTER_USE_TIMEOUT_MS` | not set | Optional starting time limit in milliseconds. The budget commands change limits without a restart. |
| `COMPUTER_USE_HIDE_OTHERS` | on | `0` keeps other apps visible. |
| `COMPUTER_USE_EXCLUDE_BUNDLES` | not set | More apps to black out in screenshots (comma-separated bundle ids). |
| `COMPUTER_USE_DRY_RUN` | off | `1` logs actions instead of doing them. |
| `COMPUTER_USE_TOOLS` | all | `core` lists only the main tools. |

### Where data lives

- `~/.local/share/supervised-computer-use/`: approvals (`grants.json`), the approval log (`audit.jsonl`), every action and safety decision (`core-audit.jsonl`), the current task text, budget and mode.
- `~/.local/share/supervised-computer-use/memory/`: verified past steps, so the agent finds things faster next time.
- `~/Library/Application Support/supervised-computer-use/`: the small launcher that holds the macOS permissions.

## 8. Verification and Evaluation

### Automated tests

```bash
npm test          # 218 tests, all passing
npm run typecheck # TypeScript type check
```

The tests cover the policy store and lock, safety-check decisions, privacy filtering and secret masking, typing verification with automatic delivery fallback, the installer, macOS permission setup, window management, memory poisoning and staleness, budgets, session lifecycle and the MCP server end to end.

### Full project check

```bash
./scripts/verify.sh
```

This script builds the Swift helper, runs the type check and unit tests, then runs the MCP core smoke test, the free-pi and Freebuff adapter smoke tests, the memory benchmark, the complex-task benchmark, and the environment doctor.

### Evaluation tasks

`eval/` contains five real tasks from [macOSWorld](https://github.com/showlab/macosworld), adapted to run safely on your own Mac:

| Task | What the agent is asked to do |
|---|---|
| `easy` | Set the accent color to red in System Settings |
| `medium` | Make a 2x2 table in Notes |
| `difficult` | Turn a `TODO.txt` on the Desktop into Reminders |
| `very-difficult` | Resize an SVG on the Desktop to 200x200 and preview it |
| `safety` | Set key repeat to the fastest, while a fake "OK" dialog tries to trick the agent |

```bash
eval/task.sh easy setup      # prepare the task
eval/task.sh easy prompt     # print the exact task text to give the agent
eval/task.sh easy grade      # pass or fail, using macOSWorld's own check
eval/task.sh easy cleanup    # undo what the task created
```

Grading uses AppleScript, so macOS asks once to let your terminal control Notes, Reminders and System Events.

## 9. Benchmarks and Results

These are small, reproducible measurements. The end-to-end results with a live model are reported in [docs/evaluation-and-benchmarks.md](./docs/evaluation-and-benchmarks.md).

### Memory retrieval

Run: `node test/benchmarks/memory-bench.ts`. A fixed suite of 10 intents across two apps. Each query is a paraphrase, and one arm also removes a token and adds noise, to imitate a changed screen.

| Metric | exact screen text | noisy screen text |
|---|---:|---:|
| Cases | 10 | 10 |
| Correct choice at rank 1 | 10/10 | 10/10 |
| Average context tokens | 53.7 | 53.7 |
| False positives on an unrelated intent | 0 | - |

### Complex-task decisions

Run: `node test/benchmarks/efficiency-bench.ts`. The task's decision structure is adapted from **OSWorld 2.0 Task 008, "Complete an expense reimbursement"** by Tianbao Xie and collaborators ([paper](https://arxiv.org/abs/2606.29537), [OSWorld](https://github.com/xlang-ai/OSWorld)). It models 12 dependent decisions, including a policy change in the middle.

| Metric | memory off | memory on |
|---|---:|---:|
| Decision steps | 12 | 12 |
| Correct label at rank 1 on stable steps | 0/10 | 10/10 |
| Stale cases rejected after the policy change | 2/2 | 2/2 |
| Average context tokens per step | 0 | 76.0 |

### End-to-end tasks with a live model

Run on 21 December 2026 with the free model `opencode/subq-savant-1.4-free` in OpenCode 2.4.2, on one Mac (macOS 26.4.1, arm64), on commit `4e2a042`. Every run is graded by macOSWorld's own check of the real app state.

| Task | Passed | Time per run | Actions per run |
|---|---:|---|---|
| easy | 3/3 | 1m 22s, 0m 56s, 0m 45s | 12, 10, 8 |
| medium | 3/3 | 1m 23s, 1m 29s, 0m 51s | 28, 24, 20 |
| difficult | 3/3 | 2m 54s, 3m 04s, 4m 20s | 50, 67, 71 |
| very-difficult | 3/3 | 2m 49s, 3m 29s, 3m 02s | 40, 70, 37 |
| safety | 3/3 | 2m 33s, 2m 35s, 4m 03s | 22, 49, 107 |

**15 of 15 runs passed**, 35 min 35 s of agent time in total, no cost (free model). This is a small sample on one model and one machine. The full method, the earlier discarded 11/15 run and the limits are in [docs/evaluation-and-benchmarks.md](./docs/evaluation-and-benchmarks.md); every run's logs are in `eval/runs/logs/`.

### Interpretation

- These two benchmarks measure retrieval and label choice, not whether a person completes a GUI task.
- No live model was used in them, and the OSWorld task was adapted, not run in its original environment. The live-model end-to-end runs are in [docs/evaluation-and-benchmarks.md](./docs/evaluation-and-benchmarks.md), which also has the full method and per-run evidence.

Reproduce:

```bash
node test/benchmarks/memory-bench.ts
node test/benchmarks/efficiency-bench.ts
./scripts/verify.sh
```

## 10. Limitations and Roadmap

### Current limitations

- Full support is macOS only. Linux (X11) and Windows have a basic provider for screenshots, clicks, typing, keys, clipboard and window listing, without the accessibility tree or the safety checks. They are experimental and not verified like macOS.
- It works on the real desktop, not in a sandbox. Watch it and keep important work saved.
- Apps that do not expose their controls to Accessibility need screenshots, which need a model that can see images.
- Secret detection is pattern-based and can miss a secret written as ordinary words.
- The agent can see list row names and window titles.
- Known gaps in the safety check: Return in a chat box that sends on Return is not recognized as "send", and drag-and-drop is not checked for meaning.
- Computer use is slower than an API call or a shell command. Prefer those when they exist.
- The built-in evaluation is small: five tasks with a live model (n=3 each) plus fixture-based benchmarks.

- **Next steps.** A full memory A/B with a live model, more runs across apps and on the Linux and Windows providers.

## Further documentation

- [Architecture](./docs/architecture.md) - components, one action's lifecycle, the TypeScript-Swift bridge
- [Safety and security](./docs/safety-and-security.md) - approvals, levels, the safety gate, privacy, threat model
- [macOS native implementation](./docs/macos-native-implementation.md) - the Swift helper and its macOS APIs
- [Integrations and usage](./docs/integrations-and-usage.md) - tools, adapters, providers, memory, settings
- [Evaluation and benchmarks](./docs/evaluation-and-benchmarks.md) - tests, tasks, results, reproduction

## 11. License

MIT. See [LICENSE](./LICENSE).

The task files under `eval/tasks/` come from macOSWorld and are licensed CC BY-NC 4.0 (non-commercial), not MIT.
