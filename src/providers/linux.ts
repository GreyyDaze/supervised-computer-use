#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
/**
 * Linux (X11) computer-use provider.
 *
 * Speaks the same newline-delimited JSON protocol as src/native/SupervisedComputerUse.
 * Uses only external X11 CLIs and Node builtins; no npm dependencies and no
 * native addons. Wayland is intentionally not supported.
 */

import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import { pathToFileURL } from "node:url"

import {
  FrameStore,
  PORTABLE_METHODS,
  ProviderError,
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
  runChecked,
  serve,
  stringArrayParam,
  stringParam,
  tempPng,
  textLength,
  type Frame,
  type Params,
} from "./protocol.ts"

const frames = new FrameStore()

/* ------------------------------------------------------------ tool lookup */

interface CaptureTool {
  binary: string
  args: (out: string) => string[]
}

function findCaptureTool(): CaptureTool | undefined {
  const candidates: CaptureTool[] = [
    { binary: "import", args: (out) => ["-window", "root", "-silent", out] },
    { binary: "scrot", args: (out) => ["-o", out] },
    { binary: "gnome-screenshot", args: (out) => ["-f", out] },
  ]
  for (const candidate of candidates) {
    const binary = resolveBinary(candidate.binary)
    if (binary) return { binary, args: candidate.args }
  }
  return undefined
}

function requireCaptureTool(): CaptureTool {
  const tool = findCaptureTool()
  if (!tool) {
    throw new ProviderError(
      "missing_binary",
      "Screenshot capture requires ImageMagick 'import', 'scrot', or 'gnome-screenshot'.",
    )
  }
  return tool
}

function convertTool(): { binary: string; prefix: string[] } {
  const magick = resolveBinary("magick")
  if (magick) return { binary: magick, prefix: ["convert"] }
  const convert = resolveBinary("convert")
  if (convert) return { binary: convert, prefix: [] }
  throw new ProviderError(
    "missing_binary",
    "ImageMagick 'convert' is required to crop or downscale images.",
  )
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
  const { binary, prefix } = convertTool()
  runChecked(binary, [...prefix, source, "-resize", `${width}x${height}!`, out], "scaling image")
  return { file: out, width, height, temporary: true }
}

function cropPng(
  source: string,
  out: string,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  const { binary, prefix } = convertTool()
  runChecked(
    binary,
    [...prefix, source, "-crop", `${width}x${height}+${x}+${y}`, "+repage", out],
    "cropping image",
  )
}

/* ---------------------------------------------------------------- displays */

interface DisplayInfo {
  displayId: number
  pixelWidth: number
  pixelHeight: number
  pointWidth: number
  pointHeight: number
  originX: number
  originY: number
  isMain: boolean
}

function xrandrDisplays(): DisplayInfo[] {
  const xrandr = resolveBinary("xrandr")
  if (!xrandr) return []
  let output: string
  try {
    output = runChecked(xrandr, ["--query"], "listing X11 displays")
  } catch {
    return []
  }
  const displays: DisplayInfo[] = []
  const pattern = /^(\S+)\s+connected\s+(primary\s+)?(\d+)x(\d+)\+(-?\d+)\+(-?\d+)/m
  for (const line of output.split("\n")) {
    const match = line.match(pattern)
    if (!match) continue
    const pixelWidth = Number(match[3])
    const pixelHeight = Number(match[4])
    displays.push({
      displayId: displays.length,
      pixelWidth,
      pixelHeight,
      pointWidth: pixelWidth,
      pointHeight: pixelHeight,
      originX: Number(match[5]),
      originY: Number(match[6]),
      isMain: Boolean(match[2]),
    })
  }
  if (displays.length > 0 && !displays.some((display) => display.isMain)) {
    displays[0].isMain = true
  }
  return displays
}

function rootDimensions(): { width: number; height: number } {
  const xdpyinfo = resolveBinary("xdpyinfo")
  if (xdpyinfo) {
    try {
      const output = runChecked(xdpyinfo, [], "querying the X display")
      const match = output.match(/dimensions:\s+(\d+)x(\d+)/)
      if (match) return { width: Number(match[1]), height: Number(match[2]) }
    } catch {
      // Fall through to a real capture.
    }
  }
  const tool = findCaptureTool()
  if (!tool) return { width: 0, height: 0 }
  const file = tempPng("probe")
  try {
    runChecked(tool.binary, tool.args(file), "probing display size")
    return readPngDimensions(file)
  } catch {
    return { width: 0, height: 0 }
  } finally {
    removeFile(file)
  }
}

function listDisplays(): Record<string, unknown> {
  const displays = xrandrDisplays()
  if (displays.length > 0) return { displays }
  const dimensions = rootDimensions()
  return {
    displays: [
      {
        displayId: 0,
        pixelWidth: dimensions.width,
        pixelHeight: dimensions.height,
        pointWidth: dimensions.width,
        pointHeight: dimensions.height,
        originX: 0,
        originY: 0,
        isMain: true,
      },
    ],
  }
}

/* ----------------------------------------------------------------- capture */

function captureDisplay(displayId: number | undefined, maxDimension: number | undefined): {
  screenshot: string
  frame: Record<string, unknown>
} {
  const tool = requireCaptureTool()
  let source = tempPng("capture")
  runChecked(tool.binary, tool.args(source), "capturing the display")
  let dimensions = readPngDimensions(source)

  let chosenId = displayId ?? 0
  let originX = 0
  let originY = 0
  let pointWidth = dimensions.width
  let pointHeight = dimensions.height

  const displays = xrandrDisplays()
  if (displays.length > 0) {
    const info =
      displayId === undefined
        ? (displays.find((display) => display.isMain) ?? displays[0])
        : displays.find((display) => display.displayId === displayId)
    if (!info) {
      removeFile(source)
      throw new ProviderError("not_found", `Display ${displayId} is not available.`)
    }
    const cropX = Math.max(0, Math.min(info.originX, dimensions.width - 1))
    const cropY = Math.max(0, Math.min(info.originY, dimensions.height - 1))
    const cropWidth = Math.min(info.pixelWidth, dimensions.width - cropX)
    const cropHeight = Math.min(info.pixelHeight, dimensions.height - cropY)
    if (
      cropWidth > 0 &&
      cropHeight > 0 &&
      (cropX !== 0 || cropY !== 0 || cropWidth !== dimensions.width || cropHeight !== dimensions.height)
    ) {
      const cropped = tempPng("display")
      cropPng(source, cropped, cropX, cropY, cropWidth, cropHeight)
      removeFile(source)
      source = cropped
      dimensions = readPngDimensions(source)
    }
    chosenId = info.displayId
    originX = info.originX
    originY = info.originY
    pointWidth = info.pixelWidth
    pointHeight = info.pixelHeight
  } else if (displayId !== undefined && displayId !== 0) {
    removeFile(source)
    throw new ProviderError(
      "not_found",
      "Multiple X11 displays could not be enumerated (xrandr is unavailable). Only displayId 0 is supported.",
    )
  }

  const scaled = maybeScale(source, maxDimension)
  const screenshot = pngBase64(scaled.file)
  if (scaled.temporary) removeFile(scaled.file)

  const frame: Frame = {
    frameId: newFrameId(),
    displayId: chosenId,
    pixelWidth: scaled.width,
    pixelHeight: scaled.height,
    pointWidth,
    pointHeight,
    pixelsPerPoint: pointWidth > 0 ? scaled.width / pointWidth : 1,
    originX,
    originY,
    capturedAt: capturedAtNow(),
    sourcePath: source,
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
  cropPng(frame.sourcePath, cropped, cropX, cropY, cropWidth, cropHeight)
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

function x11Modifier(name: string): string {
  const value = name.toLowerCase()
  if (value === "shift") return "shift"
  if (value === "ctrl" || value === "control") return "ctrl"
  if (value === "alt" || value === "option") return "alt"
  if (["cmd", "command", "super", "meta", "win"].includes(value)) return "super"
  throw new ProviderError("bad_request", `Unknown modifier '${name}'.`)
}

function x11Key(part: string): string {
  const value = part.trim().toLowerCase()
  const named: Record<string, string> = {
    return: "Return",
    enter: "Return",
    tab: "Tab",
    space: "space",
    delete: "Delete",
    backspace: "BackSpace",
    escape: "Escape",
    esc: "Escape",
    up: "Up",
    down: "Down",
    left: "Left",
    right: "Right",
    home: "Home",
    end: "End",
    pageup: "Page_Up",
    pagedown: "Page_Down",
    cmd: "super",
    command: "super",
    super: "super",
    meta: "super",
    win: "super",
    ctrl: "ctrl",
    control: "ctrl",
    alt: "alt",
    option: "alt",
    shift: "shift",
  }
  const mapped = named[value]
  if (mapped) return mapped
  if (/^[a-z0-9]$/.test(value) || value.length === 1) return value
  throw new ProviderError("bad_request", `Unknown key '${part}'.`)
}

function click(params: Params): Record<string, unknown> {
  const frameId = requireString(params, "frameId", "click requires `frameId`, `x`, and `y`.")
  const x = requireDouble(params, "x", "click requires `frameId`, `x`, and `y`.")
  const y = requireDouble(params, "y", "click requires `frameId`, `x`, and `y`.")
  const point = pointFor(frames.require(frameId), x, y)
  const button = stringParam(params, "button") ?? "left"
  const count = intParam(params, "count") ?? 1
  const modifiers = stringArrayParam(params, "modifiers").map(x11Modifier)

  const xdotool = requireBinary("xdotool", "mouse input")
  const buttonNumber = button === "right" ? 3 : button === "middle" ? 2 : 1
  const args: string[] = []
  for (const modifier of modifiers) args.push("keydown", modifier)
  args.push("mousemove", String(Math.round(point.x)), String(Math.round(point.y)))
  args.push(
    "click",
    "--repeat",
    String(Math.max(1, Math.min(count, 3))),
    "--delay",
    "120",
    String(buttonNumber),
  )
  for (const modifier of [...modifiers].reverse()) args.push("keyup", modifier)
  runChecked(xdotool, args, "clicking")
  return { ok: true, frameId, x: point.x, y: point.y }
}

function drag(params: Params): Record<string, unknown> {
  const frameId = requireString(params, "frameId", "drag requires `frameId`, `x1`, `y1`, `x2`, `y2`.")
  const missing = "drag requires `frameId`, `x1`, `y1`, `x2`, `y2`."
  const x1 = requireDouble(params, "x1", missing)
  const y1 = requireDouble(params, "y1", missing)
  const x2 = requireDouble(params, "x2", missing)
  const y2 = requireDouble(params, "y2", missing)
  const frame = frames.require(frameId)
  const start = pointFor(frame, x1, y1)
  const end = pointFor(frame, x2, y2)

  const xdotool = requireBinary("xdotool", "dragging")
  const args: string[] = [
    "mousemove",
    String(Math.round(start.x)),
    String(Math.round(start.y)),
    "mousedown",
    "1",
    "sleep",
    "0.03",
  ]
  for (let step = 1; step <= 12; step++) {
    const fraction = step / 12
    args.push(
      "mousemove",
      String(Math.round(start.x + (end.x - start.x) * fraction)),
      String(Math.round(start.y + (end.y - start.y) * fraction)),
      "sleep",
      "0.016",
    )
  }
  args.push("mouseup", "1")
  runChecked(xdotool, args, "dragging")
  return { ok: true }
}

function typeText(params: Params): Record<string, unknown> {
  const text = requireString(params, "text", "type_text requires a `text` string.")
  if (text.length > 0) {
    const xdotool = requireBinary("xdotool", "typing text")
    runChecked(xdotool, ["type", "--clearmodifiers", "--delay", "12", "--", text], "typing text")
  }
  return { ok: true, length: textLength(text) }
}

function pressKey(params: Params): Record<string, unknown> {
  const combo = requireString(params, "key", "press_key requires a `key` string, e.g. ctrl+s.")
  const parts = combo.split("+").map((part) => part.trim()).filter(Boolean)
  if (parts.length === 0) throw new ProviderError("bad_request", "Empty key combination.")
  const xdotool = requireBinary("xdotool", "key presses")
  runChecked(
    xdotool,
    ["key", "--clearmodifiers", ...parts.map(x11Key)],
    "pressing key",
  )
  return { ok: true, key: combo }
}

function scroll(params: Params): Record<string, unknown> {
  const delta = requireInt(params, "delta", "scroll requires an integer `delta`.")
  const xdotool = requireBinary("xdotool", "scrolling")
  if (delta !== 0) {
    // Positive wheel events scroll up on X11; negative scroll down.
    const repeats = Math.max(1, Math.min(Math.abs(delta), 50))
    runChecked(xdotool, ["click", "--repeat", String(repeats), "--delay", "30", delta > 0 ? "4" : "5"], "scrolling")
  }
  return { ok: true, delta }
}

function cursorPosition(): Record<string, unknown> {
  const xdotool = requireBinary("xdotool", "reading the cursor position")
  const output = runChecked(xdotool, ["getmouselocation", "--shell"], "reading the cursor position")
  const values = new Map<string, number>()
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^([A-Z]+)=(-?\d+(?:\.\d+)?)$/)
    if (match) values.set(match[1], Number(match[2]))
  }
  const x = values.get("X")
  const y = values.get("Y")
  if (x === undefined || y === undefined) {
    throw new ProviderError("failed", "Could not read the X11 cursor position.")
  }
  return { x, y }
}

/* --------------------------------------------------------------- clipboard */

function clipboardRead(): Record<string, unknown> {
  const xclip = resolveBinary("xclip")
  if (xclip) {
    const result = spawnSync(xclip, ["-selection", "clipboard", "-o"], { encoding: "utf8" })
    if (!result.error && result.status === 0) {
      const text = result.stdout ?? ""
      return { text, length: textLength(text) }
    }
  }
  const xsel = resolveBinary("xsel")
  if (xsel) {
    const result = spawnSync(xsel, ["--clipboard", "--output"], { encoding: "utf8" })
    if (!result.error && result.status === 0) {
      const text = result.stdout ?? ""
      return { text, length: textLength(text) }
    }
  }
  throw new ProviderError("missing_binary", "Clipboard access requires 'xclip' or 'xsel'.")
}

function clipboardWrite(params: Params): Record<string, unknown> {
  const text = requireString(params, "text", "clipboard_write requires `text`.")
  const xclip = resolveBinary("xclip")
  if (xclip) {
    const result = spawnSync(xclip, ["-selection", "clipboard", "-i"], { input: text, encoding: "utf8" })
    if (!result.error && result.status === 0) return { ok: true, length: textLength(text) }
  }
  const xsel = resolveBinary("xsel")
  if (xsel) {
    const result = spawnSync(xsel, ["--clipboard", "--input"], { input: text, encoding: "utf8" })
    if (!result.error && result.status === 0) return { ok: true, length: textLength(text) }
  }
  throw new ProviderError("missing_binary", "Clipboard access requires 'xclip' or 'xsel'.")
}

/* ------------------------------------------------------------------ windows */

function processName(pid: number): string {
  const ps = resolveBinary("ps")
  if (!ps) return ""
  const result = spawnSync(ps, ["-p", String(pid), "-o", "comm="], { encoding: "utf8" })
  return result.error || result.status !== 0 ? "" : (result.stdout ?? "").trim()
}

function listApps(): Record<string, unknown> {
  const byPID = new Map<number, string>()
  const wmctrl = resolveBinary("wmctrl")
  if (wmctrl) {
    const output = runChecked(wmctrl, ["-lp"], "listing X11 applications")
    for (const line of output.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/)
      const pid = Number(parts[2])
      if (!Number.isFinite(pid)) continue
      const title = parts.slice(4).join(" ").trim()
      byPID.set(pid, title || processName(pid))
    }
  } else {
    const xdotool = requireBinary("xdotool", "listing applications")
    const output = runChecked(xdotool, ["search", "--onlyvisible", "--name", "."], "listing applications")
    for (const line of output.split(/\r?\n/)) {
      const id = line.trim()
      if (!id) continue
      const pidResult = spawnSync(xdotool, ["getwindowpid", id], { encoding: "utf8" })
      const pid = Number((pidResult.stdout ?? "").trim())
      if (!Number.isFinite(pid)) continue
      const nameResult = spawnSync(xdotool, ["getwindowname", id], { encoding: "utf8" })
      byPID.set(pid, (nameResult.stdout ?? "").trim() || processName(pid))
    }
  }
  const apps = [...byPID.entries()]
    .map(([pid, name]) => ({ name, pid, bundleId: "" }))
    .sort((a, b) => a.name.localeCompare(b.name))
  return { apps }
}

function listWindows(): Record<string, unknown> {
  const windows: Record<string, unknown>[] = []
  const wmctrl = resolveBinary("wmctrl")
  if (wmctrl) {
    const output = runChecked(wmctrl, ["-lGp"], "listing X11 windows")
    for (const line of output.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/)
      if (parts.length < 8) continue
      const windowId = Number.parseInt(parts[0], 16)
      const x = Number(parts[2])
      const y = Number(parts[3])
      const width = Number(parts[4])
      const height = Number(parts[5])
      const pid = Number(parts[7])
      if (![windowId, x, y, width, height, pid].every(Number.isFinite)) continue
      windows.push({
        windowId,
        pid,
        owner: processName(pid),
        title: parts.slice(8).join(" "),
        x,
        y,
        width,
        height,
      })
    }
  } else {
    const xdotool = requireBinary("xdotool", "listing windows")
    const output = runChecked(xdotool, ["search", "--onlyvisible", "--name", "."], "listing windows")
    for (const line of output.split(/\r?\n/)) {
      const windowId = Number(line.trim())
      if (!Number.isFinite(windowId)) continue
      const geometry = runChecked(
        xdotool,
        ["getwindowgeometry", "--shell", String(windowId)],
        "reading window geometry",
      )
      const values = new Map<string, number>()
      for (const entry of geometry.split(/\r?\n/)) {
        const match = entry.match(/^([A-Z]+)=(-?\d+(?:\.\d+)?)$/)
        if (match) values.set(match[1], Number(match[2]))
      }
      const pidResult = spawnSync(xdotool, ["getwindowpid", String(windowId)], { encoding: "utf8" })
      const pid = Number((pidResult.stdout ?? "").trim()) || 0
      const titleResult = spawnSync(xdotool, ["getwindowname", String(windowId)], { encoding: "utf8" })
      windows.push({
        windowId,
        pid,
        owner: processName(pid),
        title: (titleResult.stdout ?? "").trim(),
        x: values.get("X") ?? 0,
        y: values.get("Y") ?? 0,
        width: values.get("WIDTH") ?? 0,
        height: values.get("HEIGHT") ?? 0,
      })
    }
  }
  return { windows }
}

function activateApp(params: Params): Record<string, unknown> {
  const pid = requireInt(params, "pid", "activate_app requires `pid`.")
  const xdotool = requireBinary("xdotool", "activating an application")
  const result = spawnSync(xdotool, ["search", "--pid", String(pid)], { encoding: "utf8" })
  const ids = (result.stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (ids.length === 0 || result.error || result.status !== 0) return { activated: false, pid }
  try {
    runChecked(xdotool, ["windowactivate", "--sync", ids[0]], "activating window")
    return { activated: true, pid }
  } catch {
    return { activated: false, pid }
  }
}

function launchApp(params: Params): Record<string, unknown> {
  const identifier = requireString(params, "identifier", "launch_app requires `identifier`.")
  const looksLikePathOrURL =
    identifier.startsWith("/") ||
    identifier.startsWith(".") ||
    /^[a-z][a-z0-9+.-]*:\/\//i.test(identifier)
  if (looksLikePathOrURL) {
    const opener = requireBinary("xdg-open", `opening ${identifier}`)
    const child = spawn(opener, [identifier], { detached: true, stdio: "ignore" })
    child.on("error", () => {})
    child.unref()
    return { launched: identifier }
  }
  const binary = resolveBinary(identifier)
  if (!binary) {
    throw new ProviderError("not_found", `Could not launch '${identifier}'. No executable found in PATH.`)
  }
  const child = spawn(binary, [], { detached: true, stdio: "ignore" })
  child.on("error", () => {})
  child.unref()
  return { launched: identifier }
}

function frontmostApp(): Record<string, unknown> {
  const xdotool = resolveBinary("xdotool")
  if (!xdotool) return { name: "", pid: 0, bundleId: "" }
  const window = spawnSync(xdotool, ["getactivewindow"], { encoding: "utf8" })
  if (window.error || window.status !== 0) return { name: "", pid: 0, bundleId: "" }
  const pidResult = spawnSync(
    xdotool,
    ["getwindowpid", (window.stdout ?? "").trim()],
    { encoding: "utf8" },
  )
  const pid = Number((pidResult.stdout ?? "").trim()) || 0
  return { name: pid ? processName(pid) : "", pid, bundleId: "" }
}

/* ---------------------------------------------------------------- dispatch */

function dispatch(method: string, params: Params): Record<string, unknown> {
  switch (method) {
    case "permissions":
      return { axTrusted: false, screenRecordingAvailable: Boolean(findCaptureTool()) }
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
      const frameId = requireString(params, "frameId", "zoom requires `frameId`, `x`, `y`, `width`, `height`.")
      const message = "zoom requires `frameId`, `x`, `y`, `width`, `height`."
      return zoom(
        frameId,
        requireDouble(params, "x", message),
        requireDouble(params, "y", message),
        requireDouble(params, "width", message),
        requireDouble(params, "height", message),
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

// Export the dispatch function for tests; `serve` starts only when run as a script.
export { dispatch }

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  serve(PORTABLE_METHODS, dispatch)
}
