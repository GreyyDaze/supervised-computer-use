import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

process.env.OPENCODE_COMPUTER_USE_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "computer-use-policy-test-"),
)
process.env.OPENCODE_COMPUTER_USE_LOCK_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "computer-use-policy-lock-test-"),
)

const policy = await import("../src/policy/index.ts")
const { loadGrants, saveGrants } = await import("../src/policy/permissions.ts")

test("policy check reports missing apps and sentinel warnings", () => {
  const result = policy.checkAccess({ sessionID: "s1", apps: ["Finder", "TextEdit"] })
  assert.deepEqual(result.missing, ["Finder", "TextEdit"])
  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0], /delete any file/)
})

test("grant is session-scoped and acquires the lock", () => {
  policy.grantAccess({ sessionID: "s1", apps: ["TextEdit"] })
  const result = policy.checkAccess({ sessionID: "s1", apps: ["TextEdit"] })
  assert.deepEqual(result.missing, [])
  assert.equal(result.lock?.sessionID, "s1")

  const other = policy.checkAccess({ sessionID: "s2", apps: ["TextEdit"] })
  assert.deepEqual(other.missing, ["TextEdit"])
  policy.revokeSession("s1")
})

test("password managers are refused even when explicitly requested", () => {
  const result = policy.checkAccess({ sessionID: "s4", apps: ["1Password", "TextEdit"] })
  assert.equal(result.refused.length, 1)
  assert.match(result.refused[0].reason, /Password manager/)
  assert.throws(
    () => policy.grantAccess({ sessionID: "s4", apps: ["Bitwarden"] }),
    /Refused/,
  )
})

test("revoke clears grants and releases the lock", () => {
  policy.grantAccess({ sessionID: "s3", apps: ["Safari"] })
  policy.revokeSession("s3")
  const status = policy.policyStatus("s3")
  assert.deepEqual(status.grants, [])
  assert.equal(status.lock, null)
  assert.ok(status.auditCount > 0)
})

test("a per-task release keeps session approval but frees the screen lock", () => {
  policy.grantAccess({ sessionID: "s5", apps: ["Reminders"] })
  policy.revokeSession("s5", { keepGrants: true })
  const afterTask = policy.policyStatus("s5")
  assert.deepEqual(afterTask.grants.map((grant) => grant.app), ["Reminders"])
  assert.equal(afterTask.lock, null)

  // The next task re-takes the lock without a new grant.
  policy.grantAccess({ sessionID: "s5", apps: [], approvedVia: "session_reused" })
  assert.equal(policy.checkAccess({ sessionID: "s5", apps: ["Reminders"] }).lock?.sessionID, "s5")

  policy.revokeSession("s5")
  assert.deepEqual(policy.policyStatus("s5").grants, [])
})

test("a refused lock writes no grants", () => {
  policy.grantAccess({ sessionID: "holder", apps: ["TextEdit"] })
  assert.throws(() => policy.grantAccess({ sessionID: "intruder", apps: ["Notes"] }), /session holder/)
  assert.deepEqual(policy.policyStatus("intruder").grants, [])
  policy.revokeSession("holder")
})

test("a stale lock takes its session's grants with it", () => {
  const lockDir = process.env.OPENCODE_COMPUTER_USE_LOCK_DIR as string
  saveGrants([
    ...loadGrants(),
    { app: "TextEdit", level: "full", extras: [], grantedAt: "", sessionID: "dead" },
  ])
  fs.writeFileSync(
    path.join(lockDir, "session.lock"),
    JSON.stringify({ sessionID: "dead", pid: 999_999, acquiredAt: "" }),
  )
  assert.deepEqual(policy.clearStaleSession(), { cleared: true, sessionID: "dead" })
  assert.equal(loadGrants().some((grant) => grant.sessionID === "dead"), false)
  assert.equal(policy.policyStatus().lock, null)
})

test("CLI-style grants hold the lock without a live owner process", () => {
  const granted = policy.grantAccess({ sessionID: "cli", apps: ["TextEdit"] }, { pid: 0, ttlMs: 60_000 })
  assert.equal(granted.lock.pid, 0)
  assert.ok(granted.lock.expiresAt)
  assert.deepEqual(policy.clearStaleSession(), { cleared: false })
  assert.equal(policy.checkAccess({ sessionID: "other", apps: ["Notes"] }).lock?.sessionID, "cli")
  policy.revokeSession("cli")
})
