#!/usr/bin/env bash
# Prepares one manual, recorded eval run.
#
#   eval/record-task.sh <easy|medium|difficult|very-difficult|safety>
#   eval/record-task.sh restore
#
# "open" hides every app except Terminal, keeps Terminal on the left half,
# keeps the agent's app on the right half, sets the task up, and prints the
# task text to paste into OpenCode. It never touches your files except the
# test leftovers of the difficult tasks (see below). Start OBS recording after
# it prints the task, and run "restore" when you are done.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STATE="/tmp/record-task-state"
PLACER="$STATE/place-app.sh"

restore() {
  if [ -f "$STATE/place-app.pid" ]; then
    kill "$(cat "$STATE/place-app.pid")" 2>/dev/null
    rm -f "$STATE/place-app.pid"
  fi
  osascript -e 'tell application "System Events" to set visible of (every process whose background only is false) to true' 2>/dev/null
  defaults write com.apple.dock autohide -bool false 2>/dev/null && killall Dock
  echo "screen restored"
}

open_task() {
  local task="${1:?usage: eval/record-task.sh <task>|restore}"
  case "$task" in easy|medium|difficult|very-difficult|safety) ;; *) echo "unknown task: $task" >&2; exit 2 ;; esac
  mkdir -p "$STATE"

  # 1. Clean screen: Dock auto-hides, every app except Terminal is hidden.
  defaults write com.apple.dock autohide -bool true && killall Dock
  osascript -e 'tell application "System Events" to set visible of (every process whose background only is false and name is not "Terminal") to false'

  # 2. Terminal on the left half.
  osascript -e 'tell application "Terminal" to set bounds of front window to {0, 25, 720, 900}'

  # 3. Keep whatever the agent opens on the right half.
  cat >"$PLACER" <<'EOF'
#!/usr/bin/env bash
while sleep 2; do
  osascript \
    -e 'tell application "System Events"' \
    -e 'set frontApp to first application process whose frontmost is true' \
    -e 'if name of frontApp is not "Terminal" then' \
    -e 'try' \
    -e 'set position of window 1 of frontApp to {730, 30}' \
    -e 'set size of window 1 of frontApp to {690, 860}' \
    -e 'end try' \
    -e 'end if' \
    -e 'end tell' 2>/dev/null
done
EOF
  chmod +x "$PLACER"
  "$PLACER" &
  echo $! >"$STATE/place-app.pid"

  # 4. Task setup. The two difficult tasks refuse to start if a previous
  #    run left their Desktop file behind, and you clean up by hand.
  case "$task" in
    difficult) rm -f "$HOME/Desktop/TODO.txt" ;;
    very-difficult) rm -f "$HOME/Desktop/black.svg" ;;
  esac
  "$ROOT/eval/task.sh" "$task" setup

  # 5. The exact text to give the agent.
  echo
  echo "=== paste this in OpenCode (after /supervised-computer-use) ==="
  "$ROOT/eval/task.sh" "$task" prompt
  echo "================================================================"
  echo "Next: start OBS recording, run 'cd eval/workspace && opencode', paste the text."
  echo "When you are done: eval/record-task.sh restore"
}

case "${1:-}" in
  restore) restore ;;
  open|"") echo "usage: eval/record-task.sh <task>|restore" >&2; exit 2 ;;
  *) open_task "$1" ;;
esac
