#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
/**
 * Windows computer-use provider.
 *
 * Speaks the same newline-delimited JSON protocol as src/native/SupervisedComputerUse.
 * Everything is driven through PowerShell (System.Drawing, SendKeys and a
 * small user32 Add-Type block). Only Node builtins are used.
 */

import { spawnSync } from "node:child_process"
import fs from "node:fs"
import { pathToFileURL } from "node:url"

import {
  FrameStore,
  PORTABLE_METHODS,
  ProviderError,
  asArray,
  capturedAtNow,
  frameMetadata,
  intParam,
  newFrameId,
  pngBase64,
  pointFor,
  readPngDimensions,
  removeFile,
  requireBinary,
  requireDouble,
  requireInt,
  requireString,
  resolveBinary,
  serve,
  stringArrayParam,
  stringParam,
  tempPng,
  textLength,
  type Frame,
  type Params,
} from "./protocol.ts"

const frames = new FrameStore()
const JSON_MARKER = "__CU_JSON__"

/* ------------------------------------------------------------ PowerShell */

function requirePowerShell(): string {
  return requireBinary("powershell.exe", "Windows automation")
}

function toBase64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64")
}

function decodeExpression(base64: string): string {
  return `[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${base64}'))`
}

function psQuote(value: string): string {
  return value.replace(/'/g, "''")
}

/** Run a script through `powershell.exe -NoProfile -NonInteractive -Command -`. */
function ps(body: string): string {
  const binary = requirePowerShell()
  const script = `$ErrorActionPreference = 'Stop'\n${body}`
  const result = spawnSync(
    binary,
    ["-NoProfile", "-NonInteractive", "-Command", "-"],
    { input: script, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  )
  if (result.error) {
    throw new ProviderError("failed", `PowerShell failed to start: ${result.error.message}`)
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim().slice(0, 2000)
    throw new ProviderError("failed", `PowerShell exited ${result.status}: ${detail}`)
  }
  return result.stdout ?? ""
}

function psJson<T>(body: string): T {
  const output = ps(body)
  const line = output
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith(JSON_MARKER))
  if (!line) {
    throw new ProviderError(
      "failed",
      `PowerShell did not return ${JSON_MARKER}. Output: ${output.trim().slice(0, 1000)}`,
    )
  }
  try {
    return JSON.parse(line.slice(JSON_MARKER.length)) as T
  } catch {
    throw new ProviderError("failed", "Could not parse PowerShell JSON output.")
  }
}

const WIN32_TYPE = `Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CUWin32 {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, int data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
'@
[void][CUWin32]::SetProcessDPIAware()
`

/* ---------------------------------------------------------------- images */

interface ScreenInfo {
  displayId: number
  pixelWidth: number
  pixelHeight: number
  pointWidth: number
  pointHeight: number
  originX: number
  originY: number
  isMain: boolean
}

function cropScalePng(
  source: string,
  out: string,
  sourceX: number,
  sourceY: number,
  sourceWidth: number,
  sourceHeight: number,
  targetWidth: number,
  targetHeight: number,
): void {
  const script = `Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile('${psQuote(source)}')
$bmp = New-Object System.Drawing.Bitmap(${targetWidth}, ${targetHeight})
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$destination = New-Object System.Drawing.Rectangle(0, 0, ${targetWidth}, ${targetHeight})
$crop = New-Object System.Drawing.Rectangle(${sourceX}, ${sourceY}, ${sourceWidth}, ${sourceHeight})
$g.DrawImage($src, $destination, $crop, [System.Drawing.GraphicsUnit]::Pixel)
$bmp.Save('${psQuote(out)}', [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose()
$bmp.Dispose()
$src.Dispose()
`
  ps(script)
}

function maybeScale(
  source: string,
  maxDimension: number | undefined,
): { file: string; width: number; height: number; temporary: boolean } {
  const dimensions = readPngDimensions(source)
  if (
    maxDimension === undefined ||
    maxDimension <= 0 ||
    Math.max(dimensions.width, dimensions.height) <= maxDimension
  ) {
    return { file: source, width: dimensions.width, height: dimensions.height, temporary: false }
  }
  const scale = maxDimension / Math.max(dimensions.width, dimensions.height)
  const width = Math.max(1, Math.round(dimensions.width * scale))
  const height = Math.max(1, Math.round(dimensions.height * scale))
  const out = tempPng("scaled")
  cropScalePng(source, out, 0, 0, dimensions.width, dimensions.height, width, height)
  return { file: out, width, height, temporary: true }
}

/* ---------------------------------------------------------------- screens */

function screenList(): ScreenInfo[] {
  const script = `Add-Type -AssemblyName System.Windows.Forms
$rows = @()
$index = 0
$primary = [System.Windows.Forms.Screen]::PrimaryScreen
foreach ($screen in [System.Windows.Forms.Screen]::AllScreens) {
  $bounds = $screen.Bounds
  $rows += @{
    displayId = $index
    pixelWidth = $bounds.Width
    pixelHeight = $bounds.Height
    pointWidth = $bounds.Width
    pointHeight = $bounds.Height
    originX = $bounds.X
    originY = $bounds.Y
    isMain = ($screen.DeviceName -eq $primary.DeviceName)
  }
  $index++
}
'${JSON_MARKER}' + (ConvertTo-Json -InputObject $rows -Compress -Depth 5)
`
  return asArray(psJson<ScreenInfo | ScreenInfo[]>(script))
}

function listDisplays(): Record<string, unknown> {
  return { displays: screenList() }
}

function captureDisplay(
  displayId: number | undefined,
  maxDimension: number | undefined,
): { screenshot: string; frame: Record<string, unknown> } {
  const screens = screenList()
  if (screens.length === 0) {
    throw new ProviderError("failed", "No Windows display is available.")
  }
  const info =
    displayId === undefined
      ? (screens.find((screen) => screen.isMain) ?? screens[0])
      : screens.find((screen) => screen.displayId === displayId)
  if (!info) throw new ProviderError("not_found", `Display ${displayId} is not available.`)

  const out = tempPng("capture")
  const script = `Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap(${info.pixelWidth}, ${info.pixelHeight})
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen(${info.originX}, ${info.originY}, 0, 0, $bmp.Size)
$bmp.Save('${psQuote(out)}', [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose()
$bmp.Dispose()
`
  try {
    ps(script)
  } catch (error) {
    removeFile(out)
    if (error instanceof ProviderError && error.code === "missing_binary") throw error
    throw new ProviderError(
      "permission_missing",
      `Screenshot capture failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  const scaled = maybeScale(out, maxDimension)
  const screenshot = pngBase64(scaled.file)
  if (scaled.temporary) removeFile(scaled.file)

  const frame: Frame = {
    frameId: newFrameId(),
    displayId: info.displayId,
    pixelWidth: scaled.width,
    pixelHeight: scaled.height,
    pointWidth: info.pointWidth,
    pointHeight: info.pointHeight,
    pixelsPerPoint: info.pointWidth > 0 ? scaled.width / info.pointWidth : 1,
    originX: info.originX,
    originY: info.originY,
    capturedAt: capturedAtNow(),
    sourcePath: out,
  }
  frames.put(frame)
  return { screenshot, frame: frameMetadata(frame) }
}

function zoom(
  frameId: string,
  x: number,
  y: number,
  width: number,
  height: number,
  maxDimension: number | undefined,
): { screenshot: string; frame: Record<string, unknown> } {
  const frame = frames.require(frameId)
  if (
    width <= 0 ||
    height <= 0 ||
    x < 0 ||
    y < 0 ||
    x + width > frame.pixelWidth ||
    y + height > frame.pixelHeight
  ) {
    throw new ProviderError(
      "bad_request",
      `Zoom region must be inside frame ${frame.frameId} (${frame.pixelWidth}x${frame.pixelHeight}).`,
    )
  }
  if (!frame.sourcePath || !fs.existsSync(frame.sourcePath)) {
    throw new ProviderError("not_found", "The source image for this frame is no longer available.")
  }

  const sourceDimensions = readPngDimensions(frame.sourcePath)
  const scaleX = sourceDimensions.width / frame.pixelWidth
  const scaleY = sourceDimensions.height / frame.pixelHeight
  const cropX = Math.max(0, Math.round(x * scaleX))
  const cropY = Math.max(0, Math.round(y * scaleY))
  const cropWidth = Math.max(1, Math.min(sourceDimensions.width - cropX, Math.round(width * scaleX)))
  const cropHeight = Math.max(1, Math.min(sourceDimensions.height - cropY, Math.round(height * scaleY)))

  const cropped = tempPng("zoom")
  cropScalePng(frame.sourcePath, cropped, cropX, cropY, cropWidth, cropHeight, cropWidth, cropHeight)
  const scaled = maybeScale(cropped, maxDimension)
  const screenshot = pngBase64(scaled.file)
  if (scaled.temporary) removeFile(scaled.file)

  const pointWidth = frame.pointWidth * (width / frame.pixelWidth)
  const pointHeight = frame.pointHeight * (height / frame.pixelHeight)
  const next: Frame = {
    frameId: newFrameId(),
    displayId: frame.displayId,
    pixelWidth: scaled.width,
    pixelHeight: scaled.height,
    pointWidth,
    pointHeight,
    pixelsPerPoint: pointWidth > 0 ? scaled.width / pointWidth : 1,
    originX: frame.originX + x / frame.pixelsPerPoint,
    originY: frame.originY + y / frame.pixelsPerPoint,
    capturedAt: capturedAtNow(),
    sourcePath: cropped,
  }
  frames.put(next)
  return { screenshot, frame: frameMetadata(next) }
}

/* ------------------------------------------------------------------- input */

function windowsModifier(name: string): number {
  const value = name.toLowerCase()
  if (value === "shift") return 0x10
  if (["ctrl", "control", "cmd", "command"].includes(value)) return 0x11
  if (["alt", "option"].includes(value)) return 0x12
  if (["super", "meta", "win"].includes(value)) return 0x5b
  throw new ProviderError("bad_request", `Unknown modifier '${name}'.`)
}

function windowsKey(part: string): string {
  const value = part.trim().toLowerCase()
  const named: Record<string, string> = {
    cmd: "^",
    command: "^",
    ctrl: "^",
    control: "^",
    shift: "+",
    alt: "%",
    option: "%",
    return: "{ENTER}",
    enter: "{ENTER}",
    tab: "{TAB}",
    space: " ",
    delete: "{DELETE}",
    backspace: "{BACKSPACE}",
    escape: "{ESC}",
    esc: "{ESC}",
    up: "{UP}",
    down: "{DOWN}",
    left: "{LEFT}",
    right: "{RIGHT}",
    home: "{HOME}",
    end: "{END}",
    pageup: "{PGUP}",
    pagedown: "{PGDN}",
  }
  const mapped = named[value]
  if (mapped) return mapped
  if (/^[a-z0-9]$/.test(value) || value.length === 1) return value
  throw new ProviderError("bad_request", `Unknown key '${part}'.`)
}

function sendKeysEscape(text: string): string {
  let output = ""
  for (const character of text) {
    if (character === "\n") output += "{ENTER}"
    else if (character === "\r") continue
    else if (character === "\t") output += "{TAB}"
    else if ("+^%~(){}[]".includes(character)) output += `{${character}}`
    else output += character
  }
  return output
}

function click(params: Params): Record<string, unknown> {
  const frameId = requireString(params, "frameId", "click requires `frameId`, `x`, and `y`.")
  const x = requireDouble(params, "x", "click requires `frameId`, `x`, and `y`.")
  const y = requireDouble(params, "y", "click requires `frameId`, `x`, and `y`.")
  const point = pointFor(frames.require(frameId), x, y)
  const button = stringParam(params, "button") ?? "left"
  const count = Math.max(1, Math.min(intParam(params, "count") ?? 1, 3))
  const modifiers = stringArrayParam(params, "modifiers").map(windowsModifier)

  const downFlag = button === "right" ? "0x0008" : button === "middle" ? "0x0020" : "0x0002"
  const upFlag = button === "right" ? "0x0010" : button === "middle" ? "0x0040" : "0x0004"
  const script = `${WIN32_TYPE}
$modifiers = @(${modifiers.join(", ")})
foreach ($modifier in $modifiers) { [CUWin32]::keybd_event([byte]$modifier, 0, 0, [UIntPtr]::Zero) }
for ($index = 0; $index -lt ${count}; $index++) {
  [void][CUWin32]::SetCursorPos(${Math.round(point.x)}, ${Math.round(point.y)})
  [CUWin32]::mouse_event(${downFlag}, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 40
  [CUWin32]::mouse_event(${upFlag}, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 40
}
[array]::Reverse($modifiers)
foreach ($modifier in $modifiers) { [CUWin32]::keybd_event([byte]$modifier, 0, 2, [UIntPtr]::Zero) }
`
  ps(script)
  return { ok: true, frameId, x: point.x, y: point.y }
}

function drag(params: Params): Record<string, unknown> {
  const missing = "drag requires `frameId`, `x1`, `y1`, `x2`, `y2`."
  const frameId = requireString(params, "frameId", missing)
  const x1 = requireDouble(params, "x1", missing)
  const y1 = requireDouble(params, "y1", missing)
  const x2 = requireDouble(params, "x2", missing)
  const y2 = requireDouble(params, "y2", missing)
  const frame = frames.require(frameId)
  const start = pointFor(frame, x1, y1)
  const end = pointFor(frame, x2, y2)

  let moves = ""
  for (let step = 1; step <= 12; step++) {
    const fraction = step / 12
    const x = Math.round(start.x + (end.x - start.x) * fraction)
    const y = Math.round(start.y + (end.y - start.y) * fraction)
    moves += `  [void][CUWin32]::SetCursorPos(${x}, ${y})\n  Start-Sleep -Milliseconds 16\n`
  }
  const script = `${WIN32_TYPE}
[void][CUWin32]::SetCursorPos(${Math.round(start.x)}, ${Math.round(start.y)})
[CUWin32]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 30
${moves}[CUWin32]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
`
  ps(script)
  return { ok: true }
}

function typeText(params: Params): Record<string, unknown> {
  const text = requireString(params, "text", "type_text requires a `text` string.")
  if (text.length > 0) {
    const unicode = /[^\x20-\x7e\r\n\t]/.test(text)
    const payload = unicode ? text : sendKeysEscape(text)
    const keys = unicode ? "'^v'" : "$text"
    const script = `Add-Type -AssemblyName System.Windows.Forms
$text = ${decodeExpression(toBase64(payload))}
${unicode ? "Set-Clipboard -Value $text\n" : ""}[System.Windows.Forms.SendKeys]::SendWait(${keys})
`
    ps(script)
  }
  return { ok: true, length: textLength(text) }
}

function pressKey(params: Params): Record<string, unknown> {
  const combo = requireString(params, "key", "press_key requires a `key` string, e.g. ctrl+s.")
  const parts = combo.split("+").map((part) => part.trim()).filter(Boolean)
  if (parts.length === 0) throw new ProviderError("bad_request", "Empty key combination.")
  const keys = parts.map(windowsKey).join("")
  const script = `Add-Type -AssemblyName System.Windows.Forms
$keys = ${decodeExpression(toBase64(keys))}
[System.Windows.Forms.SendKeys]::SendWait($keys)
`
  ps(script)
  return { ok: true, key: combo }
}

function scroll(params: Params): Record<string, unknown> {
  const delta = requireInt(params, "delta", "scroll requires an integer `delta`.")
  if (delta !== 0) {
    ps(`${WIN32_TYPE}
[CUWin32]::mouse_event(0x0800, 0, 0, ${delta}, [UIntPtr]::Zero)
`)
  }
  return { ok: true, delta }
}

function cursorPosition(): Record<string, unknown> {
  const result = psJson<{ x: number; y: number }>(`Add-Type -AssemblyName System.Windows.Forms
$position = [System.Windows.Forms.Cursor]::Position
'${JSON_MARKER}' + (@{ x = $position.X; y = $position.Y } | ConvertTo-Json -Compress)
`)
  return { x: Number(result.x), y: Number(result.y) }
}

/* --------------------------------------------------------------- clipboard */

function clipboardRead(): Record<string, unknown> {
  const result = psJson<{ text: string }>(`$text = [string](Get-Clipboard -Raw)
'${JSON_MARKER}' + (@{ text = $text } | ConvertTo-Json -Compress)
`)
  const text = typeof result.text === "string" ? result.text : ""
  return { text, length: textLength(text) }
}

function clipboardWrite(params: Params): Record<string, unknown> {
  const text = requireString(params, "text", "clipboard_write requires `text`.")
  ps(`$text = ${decodeExpression(toBase64(text))}
Set-Clipboard -Value $text
`)
  return { ok: true, length: textLength(text) }
}

/* ------------------------------------------------------------------ windows */

interface AppRow {
  name: string
  pid: number
  bundleId: string
}

interface WindowRow {
  windowId: number
  pid: number
  owner: string
  title: string
  x: number
  y: number
  width: number
  height: number
}

function listApps(): Record<string, unknown> {
  const rows = psJson<AppRow | AppRow[]>(`$rows = @(Get-Process | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } | ForEach-Object {
  @{ name = [string]$_.ProcessName; pid = [int]$_.Id; bundleId = '' }
})
'${JSON_MARKER}' + (ConvertTo-Json -InputObject $rows -Compress -Depth 5)
`)
  const apps = asArray(rows)
    .map((row) => ({ name: String(row.name ?? ""), pid: Number(row.pid) || 0, bundleId: "" }))
    .sort((a, b) => a.name.localeCompare(b.name))
  return { apps }
}

function listWindows(): Record<string, unknown> {
  const rows = psJson<WindowRow | WindowRow[]>(`${WIN32_TYPE}
$rows = @()
Get-Process | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } | ForEach-Object {
  $rectangle = New-Object CUWin32+RECT
  [void][CUWin32]::GetWindowRect($_.MainWindowHandle, [ref]$rectangle)
  $rows += @{
    windowId = [int64]$_.MainWindowHandle
    pid = [int]$_.Id
    owner = [string]$_.ProcessName
    title = [string]$_.MainWindowTitle
    x = $rectangle.Left
    y = $rectangle.Top
    width = ($rectangle.Right - $rectangle.Left)
    height = ($rectangle.Bottom - $rectangle.Top)
  }
}
'${JSON_MARKER}' + (ConvertTo-Json -InputObject $rows -Compress -Depth 5)
`)
  return { windows: asArray(rows) }
}

function activateApp(params: Params): Record<string, unknown> {
  const pid = requireInt(params, "pid", "activate_app requires `pid`.")
  const result = psJson<{ activated: boolean; pid: number }>(`${WIN32_TYPE}
$process = Get-Process -Id ${pid} -ErrorAction SilentlyContinue
$activated = $false
if ($process -and $process.MainWindowHandle -ne [IntPtr]::Zero) {
  $activated = [CUWin32]::SetForegroundWindow($process.MainWindowHandle)
}
'${JSON_MARKER}' + (@{ activated = [bool]$activated; pid = ${pid} } | ConvertTo-Json -Compress)
`)
  return { activated: Boolean(result.activated), pid }
}

function launchApp(params: Params): Record<string, unknown> {
  const identifier = requireString(params, "identifier", "launch_app requires `identifier`.")
  try {
    ps(`$target = ${decodeExpression(toBase64(identifier))}
[void](Start-Process -FilePath $target -PassThru -ErrorAction Stop)
`)
  } catch (error) {
    throw new ProviderError(
      "not_found",
      `Could not launch '${identifier}': ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return { launched: identifier }
}

function frontmostApp(): Record<string, unknown> {
  const result = psJson<{ name: string; pid: number; bundleId: string }>(`${WIN32_TYPE}
$handle = [CUWin32]::GetForegroundWindow()
$targetPid = [uint32]0
[void][CUWin32]::GetWindowThreadProcessId($handle, [ref]$targetPid)
$process = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
$name = if ($process) { [string]$process.ProcessName } else { '' }
'${JSON_MARKER}' + (@{ name = $name; pid = [int]$targetPid; bundleId = '' } | ConvertTo-Json -Compress)
`)
  return { name: String(result.name ?? ""), pid: Number(result.pid) || 0, bundleId: "" }
}

/* ---------------------------------------------------------------- dispatch */

function dispatch(method: string, params: Params): Record<string, unknown> {
  switch (method) {
    case "permissions":
      return { axTrusted: false, screenRecordingAvailable: Boolean(resolveBinary("powershell.exe")) }
    case "list_apps":
      return listApps()
    case "list_displays":
      return listDisplays()
    case "capture_display":
      return captureDisplay(intParam(params, "displayId"), intParam(params, "maxDimension"))
    case "click":
      return click(params)
    case "drag":
      return drag(params)
    case "type_text":
      return typeText(params)
    case "press_key":
      return pressKey(params)
    case "scroll":
      return scroll(params)
    case "cursor_position":
      return cursorPosition()
    case "clipboard_read":
      return clipboardRead()
    case "clipboard_write":
      return clipboardWrite(params)
    case "list_windows":
      return listWindows()
    case "activate_app":
      return activateApp(params)
    case "launch_app":
      return launchApp(params)
    case "zoom": {
      const missing = "zoom requires `frameId`, `x`, `y`, `width`, `height`."
      return zoom(
        requireString(params, "frameId", missing),
        requireDouble(params, "x", missing),
        requireDouble(params, "y", missing),
        requireDouble(params, "width", missing),
        requireDouble(params, "height", missing),
        intParam(params, "maxDimension"),
      )
    }
    case "prune_frames":
      return { removed: frames.prune(intParam(params, "keepRecent") ?? 3) }
    case "frontmost_app":
      return frontmostApp()
    default:
      throw new ProviderError("unsupported_method", `Method '${method}' is not supported by this provider.`)
  }
}

export { dispatch }

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  serve(PORTABLE_METHODS, dispatch)
}
