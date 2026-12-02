#!/usr/bin/env node
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { NATIVE_BINARY, NativeBridge } from "./bridge.ts"

function signatureInfo(binary: string) {
  try {
    const result = spawnSync("codesign", ["-dv", "--verbose=4", binary], {
      encoding: "utf8",
    })
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`
    const field = (name: string) =>
      output.split("\n").find((line) => line.startsWith(`${name}=`))?.slice(name.length + 1) ?? ""
    const signature = field("Signature")
    return {
      signed: true,
      kind: signature === "adhoc" ? "adhoc" : "developer-id",
      signature,
      teamIdentifier: field("TeamIdentifier"),
      notarized: signature !== "adhoc" && field("TeamIdentifier").length > 0,
    }
  } catch {
    return { signed: false, kind: "none", signature: "", teamIdentifier: "", notarized: false }
  }
}

const bridge = new NativeBridge()
const built = fs.existsSync(NATIVE_BINARY)
const report: Record<string, unknown> = {
  nativeBinary: NATIVE_BINARY,
  built,
  platform: process.platform,
  signature: built ? signatureInfo(NATIVE_BINARY) : { signed: false },
}

if (!report.built) {
  report.nextStep = "The macOS helper is not built. Run `supervised-computer-use install <opencode|freepi|freebuff>` again (it builds it), or `npm run build:native` in a clone."
  console.log(JSON.stringify(report, null, 2))
  process.exitCode = 1
} else {
  try {
    report.permissions = await bridge.call("permissions")
    const apps = await bridge.call<{ apps: unknown[] }>("list_apps")
    report.runningApps = (apps.apps as Array<{ name: string }>).map((app) => app.name)

    const permissions = report.permissions as {
      axTrusted?: boolean
      screenRecordingAvailable?: boolean
      permissionHolder?: string
    }
    const holder = permissions.permissionHolder
      ? `"${path.basename(permissions.permissionHolder, ".app")}"`
      : "the app that runs this"
    const missing = [
      !permissions.axTrusted && "Accessibility",
      !permissions.screenRecordingAvailable && "Screen Recording",
    ].filter(Boolean)
    if (missing.length) {
      report.nextStep = `Turn on ${missing.join(" and ")} for ${holder} in System Settings > Privacy & Security. In OpenCode, /supervised-computer-use on walks you through it.`
      process.exitCode = 1
    }
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error)
    process.exitCode = 1
  } finally {
    bridge.close()
  }
  console.log(JSON.stringify(report, null, 2))
}
