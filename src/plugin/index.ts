import { Plugin } from "@opencode/plugin"
import { trace } from "./trace.ts"
trace("module:loaded")
import {
  mcpServerConfig,
  resolveOptions,
  SERVER_NAME,
  NAMESPACE,
  TOOL_PREFIX,
  type Options,
} from "./config.ts"
import { createTools, type CtxLike } from "./tools.ts"
import { safetyInstructions } from "./safety.ts"
import { updateTaskFromMessages } from "./intent.ts"
import { loadMode, saveMode, MODES, type Mode } from "../core/gate.ts"
import { clearStaleSession, policyStatus, startNewBudget } from "../policy/index.ts"
import { describe, describePermissionError, forScreen, guideSetup, missingSteps, readPermissions, showNotification } from "../core/permission-setup.ts"
import {
  getObservation,
  hash,
  loadExperiences,
  recall,
  summarize,
} from "../memory/index.ts"

interface MutableState {
  enabled: boolean
}

function configFor(options: Options, state: MutableState) {
  return mcpServerConfig({ ...options, enabled: state.enabled })
}

export default Plugin.define({
  id: "supervised-computer-use",

  async setup(ctx) {
    trace("setup:start")
    try {
      return await setupPlugin(ctx)
    } catch (error) {
      trace("setup:error", error)
      throw error
    }
  },
})

type SetupContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]

async function setupPlugin(ctx: SetupContext) {
    const options = resolveOptions((ctx as unknown as { options?: unknown }).options)
    const state: MutableState = { enabled: options.enabled }
    clearStaleSession()
    trace("setup:options", { enabled: options.enabled, profile: options.profile })

    // 1. Register our from-scratch MCP server. Disabled until /computer-use on.
    // The transform itself applies the registration. Calling ctx.mcp.reload() here,
    // inside setup, waits on plugin loading that is waiting on this setup (a hang).
    const mcpRegistration = await ctx.mcp.transform((editor) => {
      editor.set(SERVER_NAME, configFor(options, state) as never)
    })

    // OpenCode's chat shows a synthetic message only through its `description` (no description:
    // hidden). `resume: false` keeps the agent asleep, so these never trigger an agent reply.
    const post = async (sessionID: string, text: string) => {
      await ctx.session.synthetic({ sessionID, text, description: text, resume: false })
    }
    // Setup progress also goes to a macOS notification, visible on top of System Settings.
    const progress = async (sessionID: string, text: string) => {
      showNotification("Computer use setup", forScreen(text))
      await post(sessionID, text)
    }

    // Permission check + guided setup. Runs the real helper, so it sees exactly the
    // permissions the computer_core server will have (terminal, or OpenCode's service).
    let permissionGuide: { sessionID: string; controller: AbortController; ready: Promise<boolean> } | undefined
    const stopPermissionGuide = () => {
      permissionGuide?.controller.abort()
      permissionGuide = undefined
    }
    const checkPermissions = async (sessionID: string, status: (text: string) => Promise<void>, announceReady = false): Promise<boolean> => {
      if (process.platform !== "darwin") {
        if (announceReady) await status("")
        return true
      }
      if (permissionGuide) {
        const { ready } = permissionGuide
        await status("Permission setup is already in progress. Follow the current step in System Settings.")
        return ready
      }
      const controller = new AbortController()
      const { signal } = controller
      const ready = (async () => {
        try {
          const report = await readPermissions(signal)
          signal.throwIfAborted()
          const steps = missingSteps(report)
          if (steps.length || announceReady) await status(describe(report, steps))
          signal.throwIfAborted()
          if (!steps.length) return true
          const final = await guideSetup({ report, signal, notify: (text) => progress(sessionID, text) })
          return !signal.aborted && missingSteps(final).length === 0
        } catch (error) {
          if (!signal.aborted) {
            trace("permissions:guide error", error)
            await post(sessionID, describePermissionError(error)).catch((postError) => trace("permissions:notice error", postError))
          }
          return false
        }
      })()
      permissionGuide = { sessionID, controller, ready }
      return ready.finally(() => {
        if (permissionGuide?.controller === controller) permissionGuide = undefined
      })
    }

    // 2. Session control command.
    trace("setup:mcp registered")
    const commandRegistration = await ctx.command.transform((editor) => {
      editor.add({
        name: "computer-use",
        description: "Enable, disable, or inspect supervised computer use on macOS",
        execute: async ({ sessionID, prompt }) => {
          const action = prompt.text.trim().toLowerCase() || "status"
          let text: string

          // The safety gate mode is the user's choice, set only here and from the CLI.
          if (action === "mode" || action.startsWith("mode ")) {
            const wanted = action.slice(4).trim()
            if (!wanted) text = `Safety gate mode: ${loadMode()}. Change with /computer-use mode manual | auto | skip.`
            else if (!MODES.includes(wanted as Mode)) text = "Usage: /computer-use mode manual | auto | skip"
            else {
              saveMode(wanted as Mode)
              text = `Safety gate mode: ${wanted}. Permission changes, purchases and passwords stay blocked in every mode.`
            }
            await post(sessionID, `/computer-use ${action}\n${text}`)
            return
          }

          switch (action) {
            case "on": {
              state.enabled = true
              await ctx.mcp.reload()
              // List the tools from the first turn. Execution stays gated by the core
              // gate until an app is approved, so this only removes discovery searches.
              await ctx.session.update({
                sessionID,
                permissions: [{ action: TOOL_PREFIX, resource: "*", effect: "allow" }],
              })
              if (!state.enabled) return
              void checkPermissions(sessionID, (status) => post(sessionID, [
                "/computer-use on",
                "Computer use is on. Screen control requires macOS permissions and app approval.",
                status,
              ].filter(Boolean).join("\n")), true).catch((error) => trace("permissions:notice error", error))
              return
            }
            case "off":
              state.enabled = false
              const wasGuiding = !!permissionGuide
              stopPermissionGuide()
              await ctx.mcp.reload()
              await ctx.session.update({
                sessionID,
                permissions: [{ action: TOOL_PREFIX, resource: "*", effect: "deny" }],
              })
              text = wasGuiding
                ? "Computer-use MCP server disconnected. Permission setup stopped."
                : "Computer-use MCP server disconnected."
              break
            case "reset":
              // The user's own command: a new step and time budget for this session's task.
              startNewBudget(sessionID || undefined)
              text = "New computer-use budget started for this session. Tell the agent to continue."
              break
            case "status":
              text = `Computer-use server is ${state.enabled ? "connected" : "disconnected"}. Profile: ${options.profile}. Safety gate mode: ${loadMode()}. No unattended mode.`
              break
            case "check":
            case "doctor":
              void checkPermissions(sessionID, (status) => post(sessionID,
                `/computer-use ${action}\n${status || "Permission check is only needed on macOS."}`), true)
                .catch((error) => trace("permissions:notice error", error))
              return
            default:
              text = "Usage: /computer-use on | off | status | reset | check | mode [manual|auto|skip]"
          }

          // OpenCode does not show the typed slash command, so the reply names it.
          await post(sessionID, `/computer-use ${action}\n${text}`)
        },
      })
    })

    trace("setup:command registered")
    // 3. Plugin tools: request_access / status / release.
    const toolRegistration = await ctx.tool.transform((editor) => {
      editor.namespace({
        name: NAMESPACE,
        description: "Supervised computer-use session control",
      })
      for (const tool of createTools(ctx as unknown as CtxLike, options)) {
        editor.add(tool as never)
      }
    })

    trace("setup:tools registered")
    // 4. Safety instructions + retrieved verified memory on every agent-loop call.
    const memoryCache = new Map<string, { key: string; text: string }>()
    const hookRegistration = await ctx.session.hook("context", (event) => {
      event.system.push({ type: "text", text: safetyInstructions(options) })

      try {
        const hookEvent = event as unknown as { sessionID?: string; messages?: unknown }
        const sessionID = hookEvent.sessionID ?? ""
        const intent = updateTaskFromMessages(sessionID, hookEvent.messages)
        if (!intent) return

        const grants = policyStatus(sessionID || undefined).grants as Array<{ app: string }>
        const app = grants.at(-1)?.app
        const observed = getObservation(app)
        const fingerprint = {
          ocrText: observed?.fingerprint.ocrText,
          axSignature: observed?.fingerprint.axSignature,
          ocrHash: observed?.fingerprint.ocrHash,
        }
        const key = [
          app ?? "",
          hash(intent),
          fingerprint.ocrHash ?? fingerprint.axSignature ?? "",
        ].join("|")
        const cached = memoryCache.get(sessionID)
        if (!cached || cached.key !== key) {
          const cases = recall({ intent, app, fingerprint }, loadExperiences())
          memoryCache.set(sessionID, { key, text: summarize(cases) })
        }
        const text = memoryCache.get(sessionID)?.text
        if (text) event.system.push({ type: "text", text })
      } catch {
        // Memory is an aid; never break the model call because of it.
      }
    })

    trace("setup:done")
    // 5. Dispose registrations on unload. Sessions hold their own deny rule
    //    and lock via computer_ctl_release; no global state is mutated here.
    return async () => {
      stopPermissionGuide()
      await hookRegistration.dispose()
      await toolRegistration.dispose()
      await commandRegistration.dispose()
      await mcpRegistration.dispose()
    }
}
