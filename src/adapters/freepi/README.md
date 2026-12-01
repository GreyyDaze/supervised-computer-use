# Using supervised-computer-use with free-pi

## Set up

```bash
npm install -g supervised-computer-use
cd /path/to/your/project
supervised-computer-use install freepi
```

This adds to your project:

| File | What it is |
|---|---|
| `.pi/mcp.json` | Two servers: `computer_core` (sees and controls apps) and `computer_policy` (asks for your approval) |
| `.pi/prompts/computer-use.md` | The `/computer-use <task>` command |
| `.agents/skills/computer-use/SKILL.md` | The rules the agent follows |

Turn on **Accessibility** and **Screen Recording** for **Supervised Computer Use** in System Settings → Privacy & Security. Check with `supervised-computer-use doctor`.

## Use it

1. Start free-pi and answer **y** to *Trust this folder?*.
2. Check `/mcp` shows `computer_core` and `computer_policy` as connected.
3. Type `/computer-use <task>`.
4. When the agent asks to use an app, approve it in the terminal.

Press **Esc** any time to stop it. To change how often the safety gate asks you, run `supervised-computer-use mode manual|auto|skip` in a terminal. See the main [README](../../../README.md).
