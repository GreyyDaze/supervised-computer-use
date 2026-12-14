#!/usr/bin/env bash
# Full project verification. Run from anywhere.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

step() { echo; echo "===== $1 ====="; }
fail=0
run() {
  if "$@"; then echo "PASS: $*"; else echo "FAIL: $*"; fail=1; fi
}

step "Swift native core"
run bash -c "cd src/native && swift build -c release"

step "TypeScript typecheck"
run npm run typecheck

step "Unit tests"
run npm test

step "MCP core smoke (all tools)"
run node test/core/mcp-smoke.ts

step "free-pi adapter smoke"
run node test/adapters/freepi-smoke.ts

step "Freebuff adapter smoke"
run node test/adapters/freebuff-smoke.ts

step "Memory retrieval benchmark"
run node test/benchmarks/memory-bench.ts

step "OSWorld Task 008 complex-task benchmark"
run node test/benchmarks/efficiency-bench.ts

step "Environment doctor (exit 1 expected until Accessibility is granted)"
if npm run doctor; then
  echo "PASS: doctor (all permissions granted)"
elif [ "$?" -eq 1 ]; then
  echo "PASS: doctor reported expected permission gap (Accessibility not granted on this machine)"
else
  echo "FAIL: doctor crashed unexpectedly"
  fail=1
fi

echo
if [ "$fail" -eq 0 ]; then
  echo "ALL CHECKS COMPLETED SUCCESSFULLY"
else
  echo "SOME CHECKS FAILED — see output above"
fi
exit "$fail"
