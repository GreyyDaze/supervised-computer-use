/**
 * Shared scaffolding for the cross-platform computer-use providers.
 *
 * The wire format is intentionally identical to the Swift helper in
 * src/native/Sources/SupervisedComputerUse: one JSON object per line on stdin, one JSON
 * object per line on stdout.
 *
 *   in:  {"id":1,"method":"capture_display","params":{"maxDimension":1200}}
 *   out: {"id":1,"ok":true,"result":{...}}
 *   out: {"id":1,"ok":false,"error":{"code":"failed","message":"..."}}
 *
 * No third-party dependencies: Node builtins only.
 */

import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import readline from "node:readline"

export type ProviderErrorCode =
  | "bad_request"
  | "permission_missing"
  | "not_found"
  | "failed"
  | "unsupported_method"
  | "missing_binary"
export class ProviderError extends Error {
  code: ProviderErrorCode

  constructor(code: ProviderErrorCode, message: string) {
    super(message)
    this.name = "ProviderError"
    this.code = code
  }
}

export type Params = Record<string, unknown>

interface WireError {
  code: string
  message: string
}

interface WireReply {
  id: number
  ok: boolean
  result?: Record<string, unknown>
  error?: WireError
}

export { NATIVE_METHODS, PORTABLE_METHODS } from "./methods.ts"


/* ------------------------------------------------------------------ params */

export function stringParam(params: Params, key: string): string | undefined {
  const value = params[key]
  return typeof value === "string" ? value : undefined
}

export function intParam(params: Params, key: string): number | undefined {
  const value = params[key]
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : undefined
}

export function doubleParam(params: Params, key: string): number | undefined {
  const value = params[key]
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

export function boolParam(params: Params, key: string, defaultValue = false): boolean {
  const value = params[key]
  return typeof value === "boolean" ? value : defaultValue
}

export function stringArrayParam(params: Params, key: string): string[] {
  const value = params[key]
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.length > 0)
    : []
}

export function requireString(params: Params, key: string, message: string): string {
  const value = stringParam(params, key)
  if (value === undefined) throw new ProviderError("bad_request", message)
  return value
}

export function requireInt(params: Params, key: string, message: string): number {
  const value = intParam(params, key)
  if (value === undefined) throw new ProviderError("bad_request", message)
  return value
}

export function requireDouble(params: Params, key: string, message: string): number {
  const value = doubleParam(params, key)
  if (value === undefined) throw new ProviderError("bad_request", message)
  return value
}

/* ------------------------------------------------------------------ frames */

export interface Frame {
  frameId: string
  displayId: number
  pixelWidth: number
  pixelHeight: number
  pointWidth: number
  pointHeight: number
  pixelsPerPoint: number
  originX: number
  originY: number
  capturedAt: string
  /** Full-resolution PNG on disk, kept so `zoom` can crop without recapturing. */
  sourcePath?: string
}

export function frameMetadata(frame: Frame): Record<string, unknown> {
  return {
    frameId: frame.frameId,
    displayId: frame.displayId,
    pixelWidth: frame.pixelWidth,
    pixelHeight: frame.pixelHeight,
    pointWidth: frame.pointWidth,
    pointHeight: frame.pointHeight,
    pixelsPerPoint: frame.pixelsPerPoint,
    originX: frame.originX,
    originY: frame.originY,
    capturedAt: frame.capturedAt,
  }
}

/** Matches the Swift FrameStore: frames expire after 8 captures. */
export class FrameStore {
  frames = new Map<string, Frame>()
  order: string[] = []

  put(frame: Frame): Frame {
    this.frames.set(frame.frameId, frame)
    this.order.push(frame.frameId)
    this.trim(8)
    return frame
  }

  get(frameId: string): Frame | undefined {
    return this.frames.get(frameId)
  }

  require(frameId: string): Frame {
    const frame = this.frames.get(frameId)
    if (!frame) {
      throw new ProviderError("not_found", `Unknown or expired frame ${frameId}. Capture a new screenshot first.`)
    }
    return frame
  }

  prune(keepRecent: number): number {
    const target = Math.max(1, Math.min(keepRecent, this.order.length))
    const removeCount = this.order.length - target
    if (removeCount <= 0) return 0
    const removed = this.order.slice(0, removeCount)
    this.order = this.order.slice(removeCount)
    for (const id of removed) {
      const frame = this.frames.get(id)
      if (frame?.sourcePath) removeFile(frame.sourcePath)
      this.frames.delete(id)
    }
    return removed.length
  }

  trim(count: number): void {
    while (this.order.length > count) {
      const id = this.order.shift()
      if (!id) break
      const frame = this.frames.get(id)
      if (frame?.sourcePath) removeFile(frame.sourcePath)
      this.frames.delete(id)
    }
  }
}

export function pointFor(frame: Frame, x: number, y: number): { x: number; y: number } {
  if (
    x < 0 ||
    y < 0 ||
    x > frame.pixelWidth ||
    y > frame.pixelHeight ||
    frame.pixelsPerPoint <= 0
  ) {
    throw new ProviderError(
      "bad_request",
      `Coordinate (${x}, ${y}) is outside frame ${frame.frameId} (${frame.pixelWidth}x${frame.pixelHeight}).`,
    )
  }
  return {
    x: frame.originX + x / frame.pixelsPerPoint,
    y: frame.originY + y / frame.pixelsPerPoint,
  }
}

export function newFrameId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/** ISO-8601 UTC without milliseconds, like Swift's ISO8601DateFormatter. */
export function capturedAtNow(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z")
}

export function textLength(text: string): number {
  return [...text].length
}

/* ----------------------------------------------------------------- helpers */

let tempRoot: string | undefined

export function tempDir(): string {
  if (!tempRoot) tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-cu-"))
  return tempRoot
}

export function tempPng(label = "frame"): string {
  return path.join(
    tempDir(),
    `${label}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`,
  )
}

export function removeFile(file: string | undefined): void {
  if (!file) return
  try {
    fs.unlinkSync(file)
  } catch {
    // Best effort: temp files are harmless if they survive.
  }
}

export function pngDimensions(buffer: Buffer): { width: number; height: number } {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(signature)) {
    throw new ProviderError("failed", "Capture did not produce a valid PNG file.")
  }
  const width = buffer.readUInt32BE(16)
  const height = buffer.readUInt32BE(20)
  if (width <= 0 || height <= 0) {
    throw new ProviderError("failed", "Capture produced a PNG with invalid dimensions.")
  }
  return { width, height }
}

export function readPngDimensions(file: string): { width: number; height: number } {
  return pngDimensions(fs.readFileSync(file))
}

export function pngBase64(file: string): string {
  return fs.readFileSync(file).toString("base64")
}

/** Fit an image inside maxDimension, keeping its aspect ratio. Shared by the providers. */
export function scaledSize(
  width: number,
  height: number,
  maxDimension: number | undefined,
): { width: number; height: number; scaled: boolean } {
  if (maxDimension === undefined || maxDimension <= 0 || Math.max(width, height) <= maxDimension) {
    return { width, height, scaled: false }
  }
  const scale = maxDimension / Math.max(width, height)
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    scaled: true,
  }
}

/** Crop geometry and coordinate metadata for zooming into a captured frame. */
export interface ZoomPlan {
  crop: { x: number; y: number; width: number; height: number }
  pointWidth: number
  pointHeight: number
  originX: number
  originY: number
}

export function planZoom(frame: Frame, x: number, y: number, width: number, height: number): ZoomPlan {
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
  const source = readPngDimensions(frame.sourcePath)
  const scaleX = source.width / frame.pixelWidth
  const scaleY = source.height / frame.pixelHeight
  const cropX = Math.max(0, Math.round(x * scaleX))
  const cropY = Math.max(0, Math.round(y * scaleY))
  return {
    crop: {
      x: cropX,
      y: cropY,
      width: Math.max(1, Math.min(source.width - cropX, Math.round(width * scaleX))),
      height: Math.max(1, Math.min(source.height - cropY, Math.round(height * scaleY))),
    },
    pointWidth: frame.pointWidth * (width / frame.pixelWidth),
    pointHeight: frame.pointHeight * (height / frame.pixelHeight),
    originX: frame.originX + x / frame.pixelsPerPoint,
    originY: frame.originY + y / frame.pixelsPerPoint,
  }
}

/** The new frame produced by a zoom, once the provider has cropped and scaled the image. */
export function zoomedFrame(
  frame: Frame,
  plan: ZoomPlan,
  scaled: { width: number; height: number },
  sourcePath: string,
): Frame {
  return {
    frameId: newFrameId(),
    displayId: frame.displayId,
    pixelWidth: scaled.width,
    pixelHeight: scaled.height,
    pointWidth: plan.pointWidth,
    pointHeight: plan.pointHeight,
    pixelsPerPoint: plan.pointWidth > 0 ? scaled.width / plan.pointWidth : 1,
    originX: plan.originX,
    originY: plan.originY,
    capturedAt: capturedAtNow(),
    sourcePath,
  }
}

export function resolveBinary(name: string): string | undefined {
  if (name.includes("/") || name.includes(path.sep)) {
    try {
      fs.accessSync(name, fs.constants.X_OK)
      return name
    } catch {
      return undefined
    }
  }
  const extensions =
    process.platform === "win32"
      ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .map((value) => value.toLowerCase())
      : [""]
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!directory) continue
    for (const extension of extensions) {
      const candidate = path.join(directory, name + extension)
      try {
        fs.accessSync(candidate, fs.constants.X_OK)
        return candidate
      } catch {
        // Keep looking.
      }
    }
  }
  return undefined
}

export function requireBinary(name: string, purpose: string): string {
  const binary = resolveBinary(name)
  if (!binary) {
    throw new ProviderError(
      "missing_binary",
      `Required binary '${name}' for ${purpose} was not found in PATH.`,
    )
  }
  return binary
}

export function runChecked(
  binary: string,
  args: string[],
  purpose: string,
  input?: string,
): string {
  const result = spawnSync(binary, args, {
    input,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  })
  if (result.error) {
    throw new ProviderError("failed", `Failed to run ${binary}: ${result.error.message}`)
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim().slice(0, 2000)
    throw new ProviderError("failed", `${purpose} failed (${binary} exited ${result.status}): ${detail}`)
  }
  return result.stdout ?? ""
}

export function asArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined || value === null) return []
  return Array.isArray(value) ? value : [value]
}

/* -------------------------------------------------------------- stdio loop */

function emit(reply: WireReply): void {
  process.stdout.write(`${JSON.stringify(reply)}\n`)
}

export type Dispatch = (
  method: string,
  params: Params,
) => Record<string, unknown> | Promise<Record<string, unknown>>

/** Read newline-delimited requests and answer each one, matching the Swift helper. */
export function serve(supported: readonly string[], dispatch: Dispatch): void {
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

  void (async () => {
    for await (const line of input) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let id = -1
      try {
        let parsed: unknown
        try {
          parsed = JSON.parse(trimmed)
        } catch {
          throw new ProviderError("bad_request", "Invalid JSON request.")
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw new ProviderError(
            "bad_request",
            'Expected {"id": Int, "method": String, "params": Object}.',
          )
        }
        const request = parsed as { id?: unknown; method?: unknown; params?: unknown }
        if (typeof request.id !== "number" || !Number.isFinite(request.id)) {
          throw new ProviderError(
            "bad_request",
            'Expected {"id": Int, "method": String, "params": Object}.',
          )
        }
        id = Math.trunc(request.id)
        if (typeof request.method !== "string" || request.method.length === 0) {
          throw new ProviderError("bad_request", "Request requires a `method` string.")
        }
        const params: Params =
          typeof request.params === "object" && request.params !== null && !Array.isArray(request.params)
            ? (request.params as Params)
            : {}
        if (!supported.includes(request.method)) {
          throw new ProviderError(
            "unsupported_method",
            `Method '${request.method}' is not supported by this provider.`,
          )
        }
        const result = await dispatch(request.method, params)
        emit({ id, ok: true, result: result ?? {} })
      } catch (error) {
        const providerError =
          error instanceof ProviderError
            ? error
            : new ProviderError(
                "failed",
                error instanceof Error ? error.message : String(error),
              )
        emit({ id, ok: false, error: { code: providerError.code, message: providerError.message } })
      }
    }
  })()
}
