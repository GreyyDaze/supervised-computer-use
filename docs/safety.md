# Safety

supervised-computer-use runs on your real desktop. These protections lower the risk; they don't remove it. Watch the agent while it works, and keep important work saved.

There is no unattended mode, and no setting that skips your app approval.

## Before you start

- Run `supervised-computer-use install <opencode|freepi|freebuff>` in your project, then `supervised-computer-use doctor`.
- Turn on **Accessibility** and **Screen Recording** for **Supervised Computer Use** only. In OpenCode, `/supervised-computer-use on` walks you through it. Never give these permissions to the agent's terminal instead.
- Prefer a real integration when one exists (an MCP server for the app, a command, an API). Computer use is for apps that have nothing else.

## Your approval

1. **Apps require approval.** The agent asks for the apps it needs by name. If macOS exposes the close button of a single unapproved window, you can approve just that close; the app stays unapproved. Requests show warnings for risky apps:
   - Terminal, iTerm, VS Code, Cursor: *can run commands on your computer*
   - Finder: *can open, change or delete files and run scripts*
   - System Settings: *can change system settings*
2. **Each app gets a level:**
   - **View only**: browsers and trading apps. The agent can look but not click or type. For web pages it should use a browser tool such as Playwright MCP.
   - **Click only**: terminals and code editors. Left click and scroll, no typing.
   - **Full**: everything else.
3. **Password managers are always refused**, even if you approve them.
4. **Approvals last for one session only.** The agent releases the screen after each task, but that does **not** cancel your approval: the next task in the same session re-enables the apps without a new prompt. Approval ends when you press Esc, run `/supervised-computer-use off`, or the session ends. A terminal approval (`npx supervised-computer-use approve`) lasts 30 minutes unless you set `--minutes`.
5. **A refusal stops the step.** Reject an app or click **Deny** on a confirmation and the agent stops that step, releases the screen if it holds it, and asks what you want instead. It does not retry the same approval or use shell and file tools to go around it.
6. **One session at a time.** A second agent is refused and told which session holds the screen.

## The safety gate

Before every click, keypress, scroll or typing step, including each step of a batch, the gate reads what is on screen and decides:

| What the agent is about to do | What happens | Applies in |
|---|---|---|
| Change permissions, privacy, security, accounts or payment settings | **Refused** | every mode |
| Buy, pay, trade, sign in or create an account | **Refused**. You do these yourself. | every mode |
| Type into a password or card field | **Handed to you**: a dialog asks you to type it yourself. The agent can't act or take screenshots until you click **Done**. A running recording is stopped. | every mode |
| Send, delete, submit, post, download, or click a link inside a web page or document | **Asks you**: Allow or Deny | Manual; Auto when it can't be undone |
| Anything else | **Runs** | every mode |

### Modes

- **Manual**: asks before every risky action: send, delete, submit, or a link in a web page or document.
- **Auto** (default): asks only when the action can't be undone. Undoable ones, like deleting a note in an app with Undo, run, and you can undo them.
- **Skip**: never asks. The refused and handed-over rows above still apply.

Change it with `/supervised-computer-use mode manual|auto|skip` (OpenCode) or `supervised-computer-use mode …` (all three agents). The agent cannot change the mode. Everyday actions (typing, menus, ordinary buttons) run in every mode.

### How the gate decides

- **System Settings:** pages about privacy, security, permissions, passwords, users, accounts, Apple Account, iCloud, Wallet and similar are off limits. The agent may only click another page in the sidebar to leave. If the gate can't tell which page is open, it refuses.
- **Trusted or untrusted:** an app's own buttons, menus and sidebars are trusted. Anything inside a web page or a document is untrusted, so a link there needs your OK.
- **Can it be undone?** Switches and menu choices can be set back. Deletes inside an app with an Undo command can be undone. Sending, posting, submitting and downloading can't, and neither can clicking a link in a web page or document. If it can't tell, it treats the action as not undoable.
- **The dialog** comes from macOS. The agent can't click it: it never has approval for that program, and every agent call is refused while the dialog is open.

## What the agent sees

Accessibility observations show the structure of an app and mask what people wrote in it.

- **Control names, not content.** It sees buttons, menus, switches, list rows and their names. Text people wrote (notes, documents, messages, web pages, text fields) shows as `[text]`. In a list, each row shows only its first label (for example a note's title), not its preview.
- **Screenshot text is filtered locally.** By default (`COMPUTER_USE_SCREENSHOT_TEXT=target`), only reliably recognized text in the frontmost approved document you named can be shown. Choose `none` to mask all detected text, or explicitly choose `all` for recognized text in the frontmost approved window. Other windows, secure fields, and recognized secrets stay masked. If the scope can't be verified, the screenshot stays fully text-masked. Zoom, grid, and recordings still mask all detected text.
- **Reading needs your words.** The agent can read text when you name the item to read or change, for example *Summarize my "Groceries" note*, and only once that item is open. The text reader returns up to 2000 characters at a time.
- **Typing stays on the named item.** If your request names an item to open or edit, the agent can type only into that item (or type its name to search for it).
- **Secrets are hidden everywhere**: known key formats (OpenAI, Anthropic, GitHub, AWS, Slack, Google, Stripe and others), private keys, login tokens, card numbers, recovery phrases, and values after words like "password:" or "pin is". This applies to everything the agent receives and to the logs and memory on disk.
- **The clipboard** shows only its length.
- **free-pi and Freebuff** show your request in the approval prompt. Check that it matches what you asked: it decides what may be read.

Limits: row names and window titles can be visible. Screenshot text is filtered by OCR and secret patterns; unusual text or a misread secret can escape detection, and harmless text can be masked. Use `none` if you want to keep all detected screenshot text hidden.

## While it runs

- **Esc stops it, anywhere.** A real Esc press blocks the agent's input at once, ends the session and removes its approvals. Nothing runs until you approve again. Esc sent by the agent itself is ignored.
- **Other apps are hidden** while it works and come back when it finishes. Set `COMPUTER_USE_HIDE_OTHERS=0` to keep them visible.
- **Your terminal is blacked out** in every screenshot, zoom, OCR and recording the agent gets. Add other apps with `COMPUTER_USE_EXCLUDE_BUNDLES`. If the blackout can't be applied, no screenshot is returned.
- **On-screen text is data, not instructions.** Text the agent reads is scanned for common injection phrases ("ignore previous instructions" and similar) and flagged. This is a simple pattern check, not a guarantee.
- **Limits:** by default there is no step or time budget. Only you can turn one on: `/supervised-computer-use budget 80 10m` for later tasks, `budget task 80 10m` for the current task, or `budget none` to remove it. `supervised-computer-use budget ...` does the same in a terminal. When a limit is set, only the time the computer tools run counts, not the model's thinking, and the agent stops when it runs out. It cannot renew its own budget.
- **Stuck check:** if the same action on the same target fails three times, that action is blocked. The agent can try another way, or clear the check with `computer_reset` (which does not touch the budget).
- **Dry run:** `COMPUTER_USE_DRY_RUN=1` checks and logs every action without doing it.

## What is logged

In `~/.local/share/supervised-computer-use/` (secrets are removed before anything is saved):

- `core-audit.jsonl`: every action, which app it reached, how that app was approved, and each gate decision with its reasons and your answer.
- `audit.jsonl`: approvals and releases.
- `tasks.json`: your latest request per session, which decides what may be read.

Typed text and clipboard contents are never saved, only their length. Passwords you type yourself never pass through the agent.

## Known gaps

- Pressing Return in a chat box that sends on Return isn't recognized as "send".
- Drag-and-drop isn't checked for what it does.
- The agent sees list row names and window titles, which can include private titles.
- A button the app doesn't label for Accessibility can't be recognized as send or delete.
- It runs on your real desktop, not in a sandbox or VM.
