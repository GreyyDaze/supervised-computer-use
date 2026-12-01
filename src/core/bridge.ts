import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import { NATIVE_BINARY, providerCommand } from "../providers/index.ts"

export { NATIVE_BINARY }

export interface NativeError {
  code: string
  message: string
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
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
    clearTimeout(pending.timer)
    this.pending.delete(message.id)
    if (message.ok && message.result !== undefined) {
      pending.resolve(message.result)
    } else {
      const error = message.error
      pending.reject(new Error(error ? `${error.code}: ${error.message}` : "Native helper returned an error"))
    }
  }

  private start(): void {
    if (this.child) return
    const command = providerCommand()
    if (!fs.existsSync(command.command)) return
    const child = spawn(command.command, command.args, { stdio: ["pipe", "pipe", "pipe"] })
    child.stdout?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      this.buffer += chunk
      let index: number
      while ((index = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, index)
        this.buffer = this.buffer.slice(index + 1)
        if (line.trim()) this.dispatch(line)
      }
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-4000)
    })
    child.on("exit", () => {
      for (const [, pending] of this.pending) {
        clearTimeout(pending.timer)
        pending.reject(new Error(`Native helper exited. stderr: ${this.stderr}`))
      }
      this.pending.clear()
      this.child = undefined
    })
    this.child = child
  }

  async call<T>(method: string, params: Record<string, unknown> = {}, timeoutMs = 60_000): Promise<T> {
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
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Native call ${method} timed out after ${timeoutMs}ms.`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      })
      child.stdin!.write(`${JSON.stringify({ id, method, params })}\n`, (error) => {
        if (error) {
          clearTimeout(timer)
          this.pending.delete(id)
          reject(error)
        }
      })
    })
  }

  close(): void {
    this.child?.stdin?.end()
    this.child = undefined
  }
}
