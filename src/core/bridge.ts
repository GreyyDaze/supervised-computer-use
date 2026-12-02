import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import { NATIVE_BINARY, providerCommand } from "../providers/index.ts"

export { NATIVE_BINARY }

export class NativeTimeoutError extends Error {
  constructor(method: string, timeoutMs: number) {
    super(`Native call ${method} timed out after ${timeoutMs}ms.`)
    this.name = "NativeTimeoutError"
  }
}

export interface NativeError {
  code: string
  message: string
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

/** Owns one long-lived Swift helper and multiplexes JSON requests over stdio. */
export class NativeBridge {
  private child?: ChildProcess
  private pending = new Map<number, Pending>()
  private buffer = ""
  private nextID = 1
  private stderr = ""
  /** Unsolicited helper events, e.g. { event: "user_stop" } when the user presses Esc. */
  onEvent?: (event: Record<string, unknown>) => void

  get running(): boolean {
    return this.child !== undefined && this.child.exitCode === null
  }

  private dispatch(line: string): void {
    let message: { id?: number; ok?: boolean; result?: unknown; error?: NativeError; event?: unknown }
    try {
      message = JSON.parse(line) as typeof message
    } catch {
      return
    }
    if (typeof message.event === "string") {
      this.onEvent?.(message as Record<string, unknown>)
      return
    }
    if (typeof message.id !== "number") return
    const pending = this.pending.get(message.id)
    if (!pending) return
    if (message.ok && message.result !== undefined) {
      pending.resolve(message.result)
    } else {
      const error = message.error
      pending.reject(new Error(error ? `${error.code}: ${error.message}` : "Native helper returned an error"))
    }
  }

  private disconnect(child: ChildProcess, error: Error): void {
    if (this.child !== child) return
    this.child = undefined
    this.buffer = ""
    this.stderr = ""
    for (const pending of this.pending.values()) pending.reject(error)
  }

  private start(): void {
    if (this.child) return
    const command = providerCommand()
    if (!fs.existsSync(command.command)) return
    const child = spawn(command.command, command.args, { stdio: ["pipe", "pipe", "pipe"] })
    child.stdout?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      if (this.child !== child) return
      this.buffer += chunk
      let index: number
      while ((index = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, index)
        this.buffer = this.buffer.slice(index + 1)
        if (line.trim()) this.dispatch(line)
      }
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      if (this.child === child) this.stderr = (this.stderr + chunk.toString()).slice(-4000)
    })
    child.on("error", (error) => this.disconnect(child, error))
    child.stdin?.on("error", (error) => this.disconnect(child, error))
    child.on("close", () => this.disconnect(child, new Error(`Native helper exited. stderr: ${this.stderr}`)))
    this.child = child
  }

  async call<T>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs: number | null = 60_000,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted()
    const command = providerCommand()
    if (!fs.existsSync(command.command)) {
      throw new Error(
        `Provider executable not found at ${command.command}. On macOS run \`npm run build:native\` first.`,
      )
    }
    this.start()
    const child = this.child
    if (!child?.stdin) throw new Error("Could not start the native helper.")

    const id = this.nextID++
    return new Promise<T>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", abort)
        this.pending.delete(id)
      }
      const pending: Pending = {
        resolve: (value) => {
          cleanup()
          resolve(value as T)
        },
        reject: (error) => {
          cleanup()
          reject(error)
        },
      }
      const abort = () => pending.reject(signal?.reason)
      const timer = timeoutMs === null ? undefined : setTimeout(() => {
        pending.reject(new NativeTimeoutError(method, timeoutMs))
      }, timeoutMs)
      this.pending.set(id, pending)
      signal?.addEventListener("abort", abort, { once: true })
      child.stdin!.write(`${JSON.stringify({ id, method, params })}\n`, (error) => {
        if (error) pending.reject(error)
      })
    })
  }

  close(terminate = false): void {
    const child = this.child
    if (!child) return
    this.disconnect(child, new Error("Native helper connection closed."))
    child.stdin?.end()
    if (terminate) child.kill()
  }
}
