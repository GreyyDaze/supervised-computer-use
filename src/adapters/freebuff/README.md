# Using supervised-computer-use with Freebuff

## Set up

```bash
npm install -g supervised-computer-use
cd /path/to/your/project
supervised-computer-use install freebuff
```

This adds `.agents/mcp.json` (the `computer_core` and `computer_policy` servers), `.agents/skills/computer-use/SKILL.md`, and a marked section in `AGENTS.md`.

Turn on **Accessibility** and **Screen Recording** for **Supervised Computer Use** in System Settings → Privacy & Security. Check with `supervised-computer-use doctor`.

## Use it

1. Start Freebuff and answer **y** to *Load and run these?* for `.agents`.
2. Type `/skill:computer-use <task>`.
3. When the agent asks to use an app, approve it in the terminal.

If Freebuff can't show the approval prompt, the agent tells you. Approve from another terminal instead:

```bash
npx supervised-computer-use approve --session freebuff --apps TextEdit,Finder --task "your request"
npx supervised-computer-use approve --session freebuff --release     # when finished
```

A terminal approval lasts 30 minutes (`--minutes` to change it). Nothing runs until you approve.

Press **Esc** any time to stop it. To change how often the safety gate asks you, run `supervised-computer-use mode manual|auto|skip`. See the main [README](../../../README.md).
