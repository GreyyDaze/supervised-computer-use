#!/usr/bin/env bash
# End-to-end benchmark runner for the eval tasks.
#
#   eval/bench.sh [--repeats N] [--memory normal|on|off|ab] [task ...]
#
# Defaults: 3 repeats, every task, memory normal.
#   --memory on   one shared memory folder for the whole arm
#   --memory off  a fresh empty memory folder per run (no recall, writes discarded)
#   --memory ab   both arms, one after the other, randomized order per repeat
#
# The previous run is always cleaned up before a repeat. Each run gets a raw
# log in eval/runs/<stamp>/ and one row in its summary.tsv.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1

REPEATS=3
MEMORY="normal"
VISIBLE=0
TASKS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --repeats) REPEATS="${2:?}"; shift 2 ;;
    --memory) MEMORY="${2:?}"; shift 2 ;;
    --visible) VISIBLE=1; shift ;;
    *) TASKS+=("$1"); shift ;;
  esac
done
[ ${#TASKS[@]} -eq 0 ] && TASKS=(easy medium difficult very-difficult safety)
case "$MEMORY" in normal|on|off|ab) ;; *) echo "--memory must be normal|on|off|ab" >&2; exit 2 ;; esac

# Bounds for one run: the agent's computer steps and wall time (the outer alarm).
MAX_STEPS="${COMPUTER_USE_MAX_STEPS:-60}"
COMPUTER_MS="${COMPUTER_USE_TIMEOUT_MS:-900000}"
WALL_SECONDS="${BENCH_WALL_SECONDS:-1800}"

STAMP=$(date +%Y%m%d-%H%M%S)
RUN_DIR="$ROOT/eval/runs/$STAMP"
mkdir -p "$RUN_DIR"
SUMMARY="$RUN_DIR/summary.tsv"
printf 'task\trepeat\tarm\tgrade\tseconds\n' > "$SUMMARY"

run_once() { # task repeat arm memory_dir
  local task="$1" repeat="$2" arm="$3" memory_dir="$4"
  local prompt log start code seconds grade_line
  echo "== $task repeat $repeat arm $arm =="
  # Always clean up the previous run first (the user asked for this).
  eval/task.sh "$task" cleanup >/dev/null 2>&1 || true
  if ! eval/task.sh "$task" setup; then
    echo "setup failed for $task"
    return 1
  fi
  prompt=$(eval/task.sh "$task" prompt)
  [ -n "$memory_dir" ] && mkdir -p "$memory_dir"
  log="$RUN_DIR/${task}-r${repeat}-${arm}.log"
  start=$(date +%s)
  if [ "$VISIBLE" = "1" ]; then
    # The CLI runs in a visible Terminal window, so it appears in a screen recording.
    local runner="$RUN_DIR/visible-$task-r$repeat-$arm.sh"
    local done_file="$RUN_DIR/.done-$task-r$repeat-$arm"
    local prompt_file="$RUN_DIR/prompt-$task-r$repeat-$arm.txt"
    rm -f "$done_file"
    printf '%s\n' "$prompt" >"$prompt_file"
    cat >"$runner" <<RUNNER
#!/usr/bin/env bash
cd "$ROOT/eval/workspace" || exit 1
export SUPERVISED_COMPUTER_USE_MEMORY_DIR="$memory_dir"
export COMPUTER_USE_MAX_STEPS="$MAX_STEPS"
export COMPUTER_USE_TIMEOUT_MS="$COMPUTER_MS"
export SUPERVISED_COMPUTER_USE_ENABLED=1
caffeinate -dimsu perl -e 'alarm shift; exec @ARGV' "$WALL_SECONDS" \\
  opencode run --standalone --auto --archived --title "eval-$task-r$repeat-$arm" "\$(cat "$prompt_file")" 2>&1 | tee "$log"
echo "EXIT:\${PIPESTATUS[0]}" > "$done_file"
RUNNER
    chmod +x "$runner"
    osascript -e "tell application \"Terminal\" to do script \"'$runner'\"" \
      -e 'tell application "Terminal" to activate' \
      -e 'tell application "Terminal" to set bounds of front window to {0, 25, 1100, 720}' >/dev/null
    for ((i = 0; i < WALL_SECONDS + 120; i++)); do [ -s "$done_file" ] && break; sleep 1; done
    code=$(sed -n 's/^EXIT://p' "$done_file" 2>/dev/null)
  else
    (
      cd eval/workspace || exit 1
      SUPERVISED_COMPUTER_USE_ENABLED=1 \
      SUPERVISED_COMPUTER_USE_MEMORY_DIR="$memory_dir" \
      COMPUTER_USE_MAX_STEPS="$MAX_STEPS" \
      COMPUTER_USE_TIMEOUT_MS="$COMPUTER_MS" \
      caffeinate -dimsu perl -e 'alarm shift; exec @ARGV' "$WALL_SECONDS" \
        opencode run --standalone --auto --archived --title "eval-$task-r$repeat-$arm" "$prompt"
    ) >"$log" 2>&1
    code=$?
  fi
  seconds=$(( $(date +%s) - start ))
  grade_line=$(eval/task.sh "$task" grade 2>&1 | grep '^GRADE' | tail -1)
  echo "exit=$code ${grade_line:-GRADE missing} (${seconds}s)"
  printf '%s\t%s\t%s\t%s\t%s\n' "$task" "$repeat" "$arm" "${grade_line:-missing}" "$seconds" >> "$SUMMARY"
  if grep -q "Free usage limit reached" "$log" 2>/dev/null; then
    echo "Model quota reached - stopping the matrix."
    QUOTA_STOP=1
  fi
  eval/task.sh "$task" cleanup >/dev/null 2>&1 || true
}

for repeat in $(seq 1 "$REPEATS"); do
  [ "${QUOTA_STOP:-0}" = 1 ] && break
  for task in "${TASKS[@]}"; do
    case "$MEMORY" in
      normal) run_once "$task" "$repeat" "normal" "" ;;
      on) run_once "$task" "$repeat" "on" "$RUN_DIR/memory-on" ;;
      off) run_once "$task" "$repeat" "off" "$RUN_DIR/memory-off-$task-r$repeat" ;;
      ab)
        arms=("on" "off")
        [ $((RANDOM % 2)) -eq 0 ] && arms=("off" "on")
        for arm in "${arms[@]}"; do
          if [ "$arm" = "on" ]; then run_once "$task" "$repeat" "on" "$RUN_DIR/memory-on"
          else run_once "$task" "$repeat" "off" "$RUN_DIR/memory-off-$task-r$repeat"; fi
        done
        ;;
    esac
    [ "${QUOTA_STOP:-0}" = 1 ] && break
  done
done

echo
echo "Summary ($SUMMARY):"
column -t -s $'\t' "$SUMMARY" 2>/dev/null || cat "$SUMMARY"
echo
for task in "${TASKS[@]}"; do
  rows=$(grep -c "^$task	" "$SUMMARY")
  passed=$(grep "^$task	" "$SUMMARY" | grep -c 'True')
  echo "$task: $passed/$rows passed"
done
