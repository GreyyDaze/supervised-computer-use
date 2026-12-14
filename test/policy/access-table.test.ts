// The access table: browsers and trading apps view only, terminals and editors click only,
// Finder and System Settings full with a warning, every other app full, password managers refused.
import test from "node:test"
import assert from "node:assert/strict"
import { classifyApp, deniedAppReason, levelForApp } from "../../src/policy/permissions.ts"
import { decide } from "../../src/core/security.ts"

test("browsers, trading and broker apps are view only, by name or bundle id", () => {
  for (const app of ["Safari", "Google Chrome", "Chromium", "Arc", "Opera", "Vivaldi", "Microsoft Edge", "com.microsoft.edgemac", "Robinhood", "Interactive Brokers", "TradingView", "Coinbase"]) {
    assert.equal(classifyApp(app).level, "view", app)
  }
})

test("terminals and code editors are click only, by name or bundle id", () => {
  for (const app of ["Terminal", "iTerm2", "Warp", "Ghostty", "Visual Studio Code", "Code", "com.microsoft.VSCode", "Cursor", "Xcode", "PyCharm", "Zed"]) {
    assert.equal(classifyApp(app).level, "click", app)
  }
})

test("Finder and System Settings are full with a warning; other apps full with none", () => {
  assert.deepEqual(classifyApp("Finder"), { level: "full", sentinel: "Can open, change, or delete any file, and run apps and scripts" })
  assert.deepEqual(classifyApp("System Settings"), { level: "full", sentinel: "Can change system settings" })
  for (const app of ["Notes", "Reminders", "TextEdit", "Preview"]) assert.deepEqual(classifyApp(app), { level: "full" }, app)
})

test("password managers are always refused, by name or bundle id", () => {
  for (const app of ["1Password 7", "com.agilebits.onepassword7", "Bitwarden", "Keychain Access", "com.apple.keychainaccess", "Passwords", "com.apple.Passwords"]) {
    assert.ok(deniedAppReason(app), app)
  }
  assert.equal(deniedAppReason("Notes"), undefined)
})

test("the running app's own level wins over the name that was approved", () => {
  assert.equal(levelForApp({ name: "Code", bundleId: "com.microsoft.VSCode" }), "click")
  const grants = [{ app: "MyEditor", level: "full" as const, extras: [], grantedAt: "", sessionID: "s" }]
  // A full grant under another name cannot type into VS Code.
  const typed = decide("type_text", { text: "rm -rf ~" }, [{ name: "MyEditor", bundleId: "com.microsoft.VSCode" }], { grants })
  assert.equal(typed.ok, false)
  assert.equal(!typed.ok && typed.reason, "click_only")
  // A plain left click is still allowed there.
  assert.equal(decide("click", { button: "left" }, [{ name: "MyEditor", bundleId: "com.microsoft.VSCode" }], { grants }).ok, true)
})
