# Safety and security

This project assumes the AI agent may be wrong, may be tricked by text on screen, and may try the wrong thing. The user is trusted. The agent is not. Every rule below follows from that.

## Before you start

- Run `supervised-computer-use install <opencode|freepi|freebuff>` in your project, then `supervised-computer-use doctor`.
- Turn on **Accessibility** and **Screen Recording** for **Supervised Computer Use** only. Never give these permissions to the agent's terminal instead.
- Prefer a real integration when one exists (an MCP server for the app, a command, an API). Computer use is for apps that have nothing else.

There is no unattended mode, and no setting that skips your app approval.

## 1. The policy engine

`src/policy/` is the shared rulebook and record book. It knows nothing about any agent, so OpenCode, free-pi and Freebuff all get the same behavior.

| File | Holds |
|---|---|
| `grants.json` | Approved apps, their level, the session that approved them, and how |
| `session.lock` | Which session currently controls the screen |
| `tasks.json` | The user's current request per session, named items, turn, release flag |
| `budget.json` | Step and time limits (global or per session) |
| `gate-mode.json` | The chosen mode: `manual`, `auto` or `skip` |
| `audit.jsonl` | Approval decisions, grants, refusals, lock events |

State lives in files, not in one process, because the agent plugin, the computer server and the command line are separate programs. A lock file plus a write-with-exclusive-create prevents two sessions from both winning.

## 2. Approval workflow

1. The user submits a request. The agent adapter stores it as the task (masked for secrets, last 400 characters).
2. The agent asks for named apps with `computer_ctl_request_access` (OpenCode) or `computer_policy_request_access` (free-pi, Freebuff).
3. The user is asked: an OpenCode permission dialog for the `computer_use` action, or a terminal prompt in the other adapters.
4. If the user allows, `grantAccess` takes the exclusive lock and saves a grant per app for this session.
5. Only then does the agent's tool permission switch to allow for `computer_core_*`.

Refusal is final for that turn: the agent is told not to find another route, and the screen is released.

Approvals last for one session. A per-task release frees the screen but keeps the app approvals, so a later task can silently re-take the lock. Pressing Esc, turning the feature off, or ending the session removes them.

## 3. Permission levels

Every app is classified by name and bundle id (the stricter result wins):

| App class | Level | What the agent may do |
|---|---|---|
| Browsers | `view` (for now) | Look only today. Web work goes to a browser tool; guarded browser actions are planned |
| Trading/broker apps | `view` | Look only. Money and trading stay with the user |
| Terminals, code editors, IDEs | `click` | Left click, scroll and simple press |
| Finder, System Settings, most apps | `full` | Type, keys, edits, plus the checks below |
| Password managers | refused | Never approved |

The level applies to the app actually reached, not just the name the agent asked for.

The approval request shows warnings for risky apps: a terminal or editor *can run commands on your computer*, Finder *can open, change or delete files and run scripts*, and System Settings *can change system settings*.

## 4. The safety gate

Before every input action (click, key, typing, edit, window change), `src/core/gate.ts` decides from facts gathered live from the screen: the element's role, label, parent roles, whether it is a secure field, the window's default button, the menu item a shortcut triggers, and whether Undo is available.

Three fixed word groups drive it, with no per-app or per-page name lists:

- **Never** - permission, privacy, security, account and payment settings; buy, pay, trade, sign in, create account.
- **Secret** - password, card, PIN, token and similar fields.
- **Commit** - send, delete, submit, post, download, replace, and similar.

Verdicts:

- Permission and money/account actions: **refused in every mode**.
- Secret fields: **handed to the user** - the agent is paused while the human types it.
- Commit actions: **ask** in `manual`; in `auto`, run only if reversible, otherwise ask; in `skip`, run.
- Everything else: run.

The mode can only be changed by the user (OpenCode command or the CLI). A tool exists for the agent to read it, not to write it.

The dialog comes from macOS itself. The agent cannot click it: it never has approval for that program, and every agent call is refused while the dialog is open.

## 5. Protected settings

System Settings is the highest-risk app, so it has its own rules:

- A page whose name, heading or selected sidebar row contains permission words (privacy, security, accessibility, screen recording, passwords, ...) is off limits.
- An unreadable or unknown page counts as protected (fail closed).
- The only allowed move on a protected page is navigating away through the sidebar - and never to another protected page.
- The same applies to switches that grant access elsewhere, and to payment or account actions.

## 6. Privacy: what the agent may see

Observations show normal app content — refs, roles, states, control names and text — so the agent can act and verify its own work. Secrets and password fields are still masked.

- Document, web, field and table text is visible; `computer_read_text` reads any non-secret element in chunks of 2000 characters.
- Password fields (`AXSecureTextField`) are never shown or read.
- Detected secrets (keys, tokens, cards, labelled passwords) are masked before any tool result, audit line or memory record leaves the server.
- Task item scope and the safety gate still restrict which apps, list items and actions the agent may touch.

Screenshots show normal app content; host-terminal windows and `COMPUTER_USE_EXCLUDE_BUNDLES` apps are still painted over so the agent cannot see its own terminal or excluded apps.

Table verification normalizes the table shapes an app may expose through Accessibility (row-major, column-major and duplicated cell/row representations) before comparing, so a correct table is not reported as a mismatch while wrong placement still fails. Target selection is explicit: pressing a name that matches controls of different roles returns the candidates instead of silently choosing one, and menu bar items are searchable like window controls.

Before a task is reported finished, `computer_finish_task` verifies the bound result window's actual content (`includes` and/or exact `table` rows/cells) and saved state. Document verification is bound to the window ID/token, so untitled documents such as a new Notes note work without matching a title. Each check reports its own status (`verified`, `failed`, or `unknown`); an unreadable check (for example cell text not exposed as plain text) never fails or downgrades a check that passed. An app-reported unsaved change fails; when the app cannot report save state (autosaved or untitled documents), verified content is accepted. A verified finish marks the task released and frees the screen lock automatically; a failed finish keeps control held.

## 7. Secret handling

Recognized before anything reaches the model, memory or a log:

- Known key formats (private keys, OpenAI/Anthropic/Stripe-style keys, GitHub tokens, AWS keys, Slack, Google, GitLab, npm, JWTs).
- Values after labels such as "password:", "api key =", "pin is".
- Card numbers that pass the Luhn check.
- Long random-looking tokens, except identifier fields.
- Recovery-phrase-shaped runs of words when a hint word is nearby.

Typed text and clipboard contents are never written to disk, only their length. Password fields are never read, and targeted edits cannot change them.

## 8. Item scope

The user's own sentence decides what may be touched. `taskScope` extracts named items from quotes, filenames and phrases like "the TODO file". The agent cannot add an item the user did not name. Before clicking, selecting, opening, typing into or reading a list item, the code checks that the item is named (or is a new empty field, or holds text the agent itself typed).

## 9. Threat model

Defended against:

- **A mistaken or over-eager model** - approvals, levels, scope, protected settings, budgets, verification.
- **Prompt injection from screen content** - text on screen is treated as data and injection phrases are flagged.
- **Secret leaks to the model or logs** - masking at every exit point (tool results, audit, memory).
- **Concurrent use of the screen** - one session lock, stale locks cleaned up.
- **Runaway loops** - step/time budgets, a stuck detector, Esc.

Not defended against:

- A malicious app that you approved (it can show misleading content).
- A compromised operating system, or code that runs with your own user privileges outside this tool.
- A user who approves a dangerous app on purpose.
- Perfect secret detection: patterns can miss a secret written as ordinary words.
- Perfect screen understanding: the gate uses heuristics (for example, Return in a chat box that sends is not recognized as "send", and drag-and-drop is not checked for meaning).
- The Linux and Windows providers, which have no accessibility tree or gate-level checks.

It reduces risk. It is not a sandbox.

## 10. Audit logs

- `audit.jsonl` - approvals, denials, grants, lock and release events.
- `core-audit.jsonl` - every tool action (typed text redacted to its length), every gate verdict with its reason, refusals, injection warnings, verified results.
- Memory files - only verified successes and failures, with frame ids, text and secret-named parameters removed.

Logs are appended under the policy data folder, and every line passes the secret filter before it is written.

## 11. Emergency stop

While a session is armed, the Swift helper watches the keyboard for a real Esc. It consumes the key, blocks input immediately, and tells the server. The server ends the session and revokes approvals. Nothing runs again until the user approves a new session. Input methods also check the stop flag before every action.
