// Stretch item T1.10. NOT IMPLEMENTED.
//
// Goal: render a status pill while the session lock is held, e.g.
//   "computer use active · approved apps: TextEdit · Esc to stop"
// and clear it on `computer_ctl_release` or session exit.
//
// Before implementing, verify the exact `@opencode/plugin/tui` API in the
// installed OpenCode version. Until then, the
// universal stop is Ctrl+C in the terminal or `computer_ctl_release`.

export {}
