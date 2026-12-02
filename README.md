# supervised-computer-use

Let your coding agent use the apps on your Mac, with you in control.

- **You approve each app** before the agent can touch it.
- **A safety gate checks every action.** It asks you before the agent sends, deletes or submits something, refuses to change permissions or make purchases, and hands password fields to you.
- **It sees structure, not your writing.** Notes, documents and messages show as `[text]`, screenshots have text blacked out, and secrets are hidden. It reads an item only when you ask it to by name.
- **Every decision is logged**, and **Esc stops it** at any time.

It supports three coding agents: **OpenCode**, **free-pi** and **Freebuff**, each set up with one command.
It reduces risk; it does not eliminate it. Watch it while it works.

## Requirements

- macOS (Apple silicon or Intel)
- Node.js 24 or newer
- Xcode Command Line Tools (`xcode-select --install`), to build the small macOS helper on your Mac
- OpenCode 2.4.2 or newer, if you use OpenCode

## Install

```bash
npm install -g supervised-computer-use
cd /path/to/your/project
supervised-computer-use install opencode    # or: freepi, freebuff
```

The installer builds the macOS helper if needed, adds only its own config entries, and prints what to do next. For OpenCode, it adds the app approval rule to `~/.config/opencode/opencode.json(c)` (or `$XDG_CONFIG_HOME/opencode`) and sets up the plugin and tool block in your project. It preserves comments in OpenCode JSONC files and prints the exact rule to add if it can't update a config safely. Running it twice changes nothing.

Check your setup any time:

```bash
supervised-computer-use doctor
```

## Grant macOS permissions (once)

The agent needs two macOS permissions, both for one program called **Supervised Computer Use**:

- **Accessibility**: to click and type
- **Screen Recording**: to see the screen

In OpenCode, `/supervised-computer-use on` opens each required **System Settings** page in order. Turn on the switch for **Supervised Computer Use**. Setup waits for macOS to confirm each grant. If you submitted a computer-use task, it continues after setup. In free-pi and Freebuff, turn both on in **System Settings → Privacy & Security**.

If setup finds an old permission entry from before the launcher update, it asks you to remove that entry with the minus (−) button. Setup then asks macOS to add the current launcher. Turn on the new switch when it appears. Later helper rebuilds reuse that grant.

## Use it

### OpenCode

1. Submit a task, e.g. `/supervised-computer-use In TextEdit, make a new document that says hello`. Once macOS permissions are set up, this works in a new session without `/supervised-computer-use on`.
2. OpenCode lists the apps that still need approval above **Allow once** and **Reject** in the terminal. One request can list several apps. After approval, the desktop tools are available in Code Mode. Launch, observe, and press are pinned; other schemas can be looked up as needed.
3. When a task is done, the agent releases the screen. App approval lasts for the session, so a later task in that session can reuse it. Press **Esc** any time to stop it fully.

Commands:

| Command | What it does |
|---|---|
| `/supervised-computer-use <task>` | Submit a supervised desktop task and request app approval as needed |
| `/supervised-computer-use on` | Turn computer use on and check permissions |
| `/supervised-computer-use off` | Turn it off |
| `/supervised-computer-use release` | Stop the current computer task and free the screen, keeping this session's app approvals |
| `/supervised-computer-use check` | Check permissions again and request the next missing permission |
| `/supervised-computer-use status` | Show whether it's on and the current mode |
| `/supervised-computer-use mode manual\|auto\|skip` | How often the safety gate asks you (see below) |
| `/supervised-computer-use budget [task\|global] <steps> <time>` | Set limits, e.g. `budget task 80 10m`; `budget none` removes them; `budget` shows them |

`/computer-use` still works as an alias in OpenCode. If you reject an app or a confirmation, the agent stops that step, releases the screen, and asks what you want instead. It does not route around the denial with shell or file tools.

For a named file, `computer_open_item({ name, mode })` can open its source in a text editor (`edit`), show it in Quick Look (`preview`), or use another app with `appName`. It verifies the item and waits for the destination window before the agent continues.

For window management, `computer_list_windows` shows window IDs and includes minimized windows of approved apps. Use an ID with `computer_window_action` (focus, minimize, restore, maximize, full screen, close), `computer_set_window_bounds` (move or resize), or `computer_place_window` (tile, center, or place on another display). Results show the actual window state. If closing presents a save dialog, the user decides what to do.

### free-pi

After `supervised-computer-use install freepi`, start free-pi, answer **y** to *Trust this folder?*, and check `/mcp` shows `computer_core` and `computer_policy`. Then use `/computer-use <task>`. You approve apps in the terminal when the agent asks.

### Freebuff

After `supervised-computer-use install freebuff`, start Freebuff and answer **y** when it asks to load `.agents`. Then use `/skill:computer-use <task>`.

If Freebuff can't show the approval prompt, approve from another terminal:

```bash
npx supervised-computer-use approve --session freebuff --apps TextEdit --task "your request"
npx supervised-computer-use approve --session freebuff --release     # when finished
```

A terminal approval lasts 30 minutes (`--minutes` to change it). `--task` is your request in your own words: it decides what the agent may read.

## The safety gate

Before every click, keypress or typing step, the gate looks at what is actually on screen and decides. It works the same whatever model your agent uses:

| What the agent is about to do | What happens |
|---|---|
| Change permissions, privacy, security, accounts or payment settings | **Refused**, always |
| Buy, pay, trade, sign in or create an account | **Refused**, always. You do these yourself. |
| Type into a password or card field | **Handed to you.** A dialog asks you to type it yourself; the agent can't act or see the screen until you click **Done**. |
| Send, delete, submit, post, download, or click a link inside a web page or document | **Asks you** in a dialog (Allow or Deny), depending on the mode below |
| Anything else (typing text, ordinary buttons, menus, switches) | **Runs** |

**Modes** decide how often it asks you about risky actions. Everyday actions (typing, menus, ordinary buttons) run in every mode, and the first three rows above apply in every mode.

| Mode | Asks you |
|---|---|
| `manual` | Before every risky action: send, delete, submit, or a link in a web page or document |
| `auto` (default) | Only when the action can't be undone. Undoable ones (like deleting a note) run, and you can undo them. |
| `skip` | Never |

Set the mode with `/supervised-computer-use mode …` in OpenCode, or `supervised-computer-use mode …` in a terminal (all three agents). Only you can change it; the agent can't.

Other protections:

- **Your text stays private by default.** The agent sees control names, not what you wrote. It reads a note or document only when your request names it ("Summarize my \"Groceries\" note"). Keys, tokens, card numbers and passwords are hidden from it and from the logs.
- **Only the apps you approve.** Nothing runs before you approve an app, approvals end with the session, and only one session can control the screen at a time.
- **Browsers are view-only.** For web pages the agent should use a browser tool such as Playwright MCP.
- **Terminals and code editors are click-only**, so the agent can't type commands into them.
- **Password managers are always refused.**
- **Other apps are hidden** while it works and come back afterwards.
- **Your terminal is blacked out** in every screenshot the agent sees.
- **On-screen text is treated as data, not instructions**, and common injection phrases are flagged.
- **Step and time limits**, and it stops after three identical failures.

More detail: [docs/safety.md](./docs/safety.md).

## Settings

Set these in the environment your agent starts the server with.

| Variable | Default | What it does |
|---|---|---|
| `COMPUTER_USE_MAX_STEPS` | not set | Optional starting step limit; with neither variable set, tasks have no step or time budget |
| `COMPUTER_USE_TIMEOUT_MS` | not set | Optional starting time limit in milliseconds. `/supervised-computer-use budget 80 10m`, `budget task 80 10m`, and `budget none` change limits without a restart |
| `COMPUTER_USE_HIDE_OTHERS` | on | `0` keeps other apps visible |
| `COMPUTER_USE_EXCLUDE_BUNDLES` | not set | More apps to black out in screenshots (comma-separated bundle ids) |
| `COMPUTER_USE_DRY_RUN` | off | `1` logs actions instead of doing them |
| `COMPUTER_USE_TOOLS` | all | `core` lists the main tools, including window management on macOS |

## What gets logged, and where

- `~/.local/share/supervised-computer-use/`: your approvals (`grants.json`), the approval log (`audit.jsonl`), every action and gate decision (`core-audit.jsonl`), and the mode. Typed text is never saved, only its length.
- `~/.local/share/opencode/computer-use/memory/`: steps that worked before, so the agent finds things faster next time.
- `~/Library/Application Support/supervised-computer-use/`: the helper program that holds the macOS permissions.

## Uninstall

```bash
npm uninstall -g supervised-computer-use
```

Then remove what `install` added to your project (`.opencode/plugins/computer-use/` and the `computer_core_*` rule in `opencode.json` or `opencode.jsonc`; or `computer_core` / `computer_policy` in `.pi/mcp.json` or `.agents/mcp.json`, and the marked section in `AGENTS.md`). If you're removing computer use from OpenCode entirely, also remove the `computer_use` rule the installer added to your global OpenCode config. Delete the three folders above. Finally, remove "Supervised Computer Use" from **Accessibility** and **Screen Recording** in System Settings.

## Limits

- macOS only.
- It works through the real desktop, not a sandbox. Watch it, and keep important work saved.
- Apps that don't expose their controls to Accessibility need screenshots, which need a vision-capable model.
- The agent sees list row names and window titles. Secret patterns can miss a secret written as normal words.
- Known gaps in the gate: pressing Return in a chat box that sends on Return isn't recognized as "send", and drag-and-drop isn't checked for meaning.
- Computer use is slower than an API or a command. Prefer those when they exist.

## Develop

```bash
git clone <this repo> && cd supervised-computer-use
npm install && npm run build:native
npm test
node src/cli.ts install opencode --dir /path/to/test-project
```

## License

MIT
