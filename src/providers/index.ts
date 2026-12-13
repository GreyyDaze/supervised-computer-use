/**
 * Provider selection for the computer-use stdio stack.
 *
 * macOS keeps using the existing Swift helper. Linux and Windows run the
 * dependency-free TypeScript providers in this directory with the current Node
 * executable (Node 24+ strips TypeScript types natively).
 */

import path from "node:path"
import { runnable, sourcePath } from "../paths.ts"

import { NATIVE_METHODS, PORTABLE_METHODS } from "./protocol.ts"

export type ProviderPlatform = "darwin" | "linux" | "win32"

export interface ProviderCommand {
  command: string
  args: string[]
}


export const NATIVE_BINARY =
  process.env.SUPERVISED_COMPUTER_USE_NATIVE ??
  sourcePath("native", ".build", "release", "SupervisedComputerUse")

/** The command that speaks the newline-delimited JSON protocol on stdio. */
export function providerCommand(platform: NodeJS.Platform = process.platform): ProviderCommand {
  if (platform === "darwin") {
    return { command: NATIVE_BINARY, args: [] }
  }
  if (platform === "linux") {
    return { command: process.execPath, args: [runnable("providers/linux")] }
  }
  if (platform === "win32") {
    return { command: process.execPath, args: [runnable("providers/windows")] }
  }
  throw new Error(`No computer-use provider for platform '${platform}'.`)
}

/** Methods each provider supports, keyed by platform. */
export const PROVIDER_METHODS: Record<ProviderPlatform, readonly string[]> = {
  darwin: NATIVE_METHODS,
  linux: PORTABLE_METHODS,
  win32: PORTABLE_METHODS,
}

/** Convenience lookup for the current (or a named) platform. */
export function supportedMethods(platform: NodeJS.Platform = process.platform): readonly string[] {
  if (platform === "darwin") return PROVIDER_METHODS.darwin
  if (platform === "linux") return PROVIDER_METHODS.linux
  if (platform === "win32") return PROVIDER_METHODS.win32
  return []
}

export { NATIVE_METHODS, PORTABLE_METHODS }
