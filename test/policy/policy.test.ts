import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Rule } from "../../src/plugin/tools.ts"

process.env.SUPERVISED_COMPUTER_USE_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "computer-use-policy-test-"),
)
process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "computer-use-policy-lock-test-"),
)

const policy = await import("../../src/policy/index.ts")
const { loadGrants, saveGrants } = await import("../../src/policy/permissions.ts")
const { readAudit } = await import("../../src/policy/audit.ts")
const { COMPUTER_USE_NOTICE, updateTaskFromMessages } = await import("../../src/plugin/intent.ts")
const { accessStatus, createTools, hasPendingAppApproval, releaseComputerUse } = await import("../../src/plugin/tools.ts")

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

test("a pending app approval cannot retake the screen after release", async () => {
  const sessionID = "release-during-approval"
  let showPrompt!: (resources: string[]) => void
  const prompted = new Promise<string[]>((resolve) => { showPrompt = resolve })
  let approve!: () => void
  const approval = new Promise<void>((resolve) => { approve = resolve })
  let permissions: Rule[] = []
  let requests = 0
  const ctx = {
    permission: {
      assert: async ({ resources }: { resources: string[] }) => {
        requests++
        showPrompt(resources)
        await approval
      },
    },
    session: {
      get: async () => ({ permissions }),
      update: async (input: { permissions: Rule[] }) => { permissions = input.permissions },
    },
  }
  const request = createTools(ctx, () => true, async () => {}).find((tool) => tool.name === "request_access")!
  const context = { sessionID, messageID: "first", id: "grant" }
  policy.setTask(sessionID, "Read TODO.txt and add its entries to Reminders", "first")
  policy.grantAccess({ sessionID, apps: ["Finder", "TextEdit"] })
  try {
    const pending = request.execute({ apps: ["Finder", "TextEdit", "Reminders"] }, context)
    assert.deepEqual(await prompted, ["Reminders"])
    assert.ok(hasPendingAppApproval(sessionID))
    const duplicate = await request.execute({ apps: ["Notes"] }, { ...context, id: "other" })
    assert.match(duplicate.content, /already pending/)
    assert.equal(requests, 1)
    await releaseComputerUse(ctx, sessionID)
    approve()
    assert.match((await pending).content, /Screen control was released/)
    assert.equal(hasPendingAppApproval(sessionID), false)
    assert.match((await request.execute({ apps: ["Finder"] }, context)).content, /Screen control was released/)
    assert.equal(policy.policyStatus().lock, null)
    assert.deepEqual(policy.checkAccess({ sessionID, apps: [] }).alreadyGranted, ["Finder", "TextEdit"])
    assert.equal(permissions.at(-1)?.effect, "deny")

    policy.setTask(sessionID, "Read TODO.txt", "later")
    const reused = await request.execute({ apps: ["Finder", "TextEdit"] }, { ...context, messageID: "later" })
    assert.match(reused.content, /Allowed items for this task: todo\.txt\./)
    assert.match(reused.content, /Screen control: held by this session/)
    assert.equal(permissions.at(-1)?.effect, "allow")
    assert.equal(requests, 1)
  } finally {
    approve()
    policy.revokeSession(sessionID)
  }
})

test("failed app approval blocks retries in the same turn and keeps grants for a user continuation", async () => {
  const sessionID = "failed-app-approval"
  const text = "Open fixture.svg in Finder and edit it in TextEdit"
  const messages = [{ role: "user", id: "first", content: text, metadata: { "supervised-computer-use": true } }]
  const context = { sessionID, messageID: "assistant-step", id: "grant" }
  const rejection = new Error("Tool.Error")
  const asserted: string[][] = []
  const notices: string[] = []
  let permissions: Rule[] = []
  const ctx = {
    permission: {
      assert: async ({ resources }: { resources: string[] }) => {
        asserted.push(resources)
        throw rejection
      },
    },
    session: {
      get: async () => ({ permissions }),
      update: async (input: { permissions: Rule[] }) => { permissions = input.permissions },
    },
  }
  const request = createTools(ctx, () => true, async (_, notice) => { notices.push(notice) }).find((tool) => tool.name === "request_access")!
  updateTaskFromMessages(sessionID, messages)
  policy.setTargets(sessionID, ["fixture.svg"])
  policy.grantAccess({ sessionID, apps: ["Finder"] })
  try {
    assert.equal(request.options.codemode, false)
    await assert.rejects(request.execute({ apps: ["Finder", "TextEdit"] }, context), (error) => error === rejection)
    assert.equal(hasPendingAppApproval(sessionID), false)
    assert.equal(permissions.at(-1)?.effect, "deny")
    assert.equal(accessStatus(sessionID).screenControl, "free")
    assert.match(accessStatus(sessionID).blocker ?? "", /App approval was not granted/)
    assert.deepEqual(accessStatus(sessionID).grants.map(({ app }) => app), ["Finder"])
    assert.equal(notices.length, 1)
    assert.match(notices[0], /App approval was not granted.*TextEdit/)
    const withNotice = [...messages, { role: "user", id: "notice", content: notices[0], metadata: { [COMPUTER_USE_NOTICE]: true } }]

    policy.startNewBudget(sessionID)
    assert.equal(updateTaskFromMessages(sessionID, withNotice), text)
    for (const app of ["Finder", "com.apple.TextEdit", "Preview"]) {
      const retry = await request.execute({ apps: [app] }, { ...context, messageID: "later-assistant-step", id: app })
      assert.match(retry.content, /App approval was not granted/)
    }
    assert.deepEqual(asserted, [["TextEdit"]])
    assert.deepEqual(readAudit().filter((event) => event.sessionID === sessionID && event.kind === "deny").map(({ detail }) => detail.reason), ["app_approval_not_granted"])

    assert.equal(updateTaskFromMessages(sessionID, [...withNotice, { role: "user", id: "continue", content: "continue" }]), text)
    const reused = await request.execute({ apps: ["Finder"] }, context)
    assert.match(reused.content, /Allowed items for this task: fixture\.svg/)
    assert.match(reused.content, /Screen control: held by this session/)
    assert.equal(accessStatus(sessionID).blocker, undefined)
    assert.equal(permissions.at(-1)?.effect, "allow")
    assert.deepEqual(asserted, [["TextEdit"]])
  } finally {
    policy.revokeSession(sessionID)
  }
})

test("an unsuccessful approval cannot release another session's screen lock", async () => {
  const sessionID = "failed-without-lock"
  const other = "other-approval-session"
  const rejection = new Error("Approval service unavailable")
  let reject!: (error: Error) => void
  const approval = new Promise<void>((_, fail) => { reject = fail })
  const ctx = {
    permission: { assert: () => approval },
    session: { get: async () => ({}), update: async () => {} },
  }
  const request = createTools(ctx, () => true, async () => {}).find((tool) => tool.name === "request_access")!
  policy.setTask(sessionID, "Open Notes", "first")
  try {
    const pending = request.execute({ apps: ["Notes"] }, { sessionID, messageID: "step", id: "grant" })
    const failed = assert.rejects(pending, (error) => error === rejection)
    assert.ok(hasPendingAppApproval(sessionID))
    policy.grantAccess({ sessionID: other, apps: ["TextEdit"] })
    reject(rejection)
    await failed
    assert.equal(policy.policyStatus().lock?.sessionID, other)
    assert.deepEqual(accessStatus(other).grants.map(({ app }) => app), ["TextEdit"])
    assert.match(accessStatus(sessionID).blocker ?? "", /App approval was not granted/)
    assert.deepEqual(readAudit().filter((event) => event.sessionID === sessionID).map(({ kind }) => kind), ["deny"])
  } finally {
    reject(rejection)
    policy.revokeSession(other)
  }
})

test("a refused lock writes no grants", () => {
  policy.grantAccess({ sessionID: "holder", apps: ["TextEdit"] })
  assert.throws(() => policy.grantAccess({ sessionID: "intruder", apps: ["Notes"] }), /session holder/)
  assert.deepEqual(policy.policyStatus("intruder").grants, [])
  policy.revokeSession("holder")
})

test("a stale lock takes its session's grants with it", () => {
  const lockDir = process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR as string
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
