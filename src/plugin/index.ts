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
import { extractIntent, latestUserTurn } from "./intent.ts"
import { loadMode, saveMode, MODES, type Mode } from "../core/gate.ts"
import { clearStaleSession, policyStatus, setTask, startNewBudget } from "../policy/index.ts"
import { describe, forScreen, guideSetup, missingSteps, readPermissions, showNotification } from "../core/permission-setup.ts"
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
      await post(sessionID, forScreen(text))
    }

    // Permission check + guided setup. Runs the real helper, so it sees exactly the
    // permissions the computer_core server will have (terminal, or OpenCode's service).
    let guiding = false
    let setupStopped = false
    const checkPermissions = async (sessionID: string): Promise<string> => {
      if (process.platform !== "darwin") return ""
      let report
      try {
        report = await readPermissions()
      } catch (error) {
        return `Permission check failed: ${error instanceof Error ? error.message : String(error)}`
      }
      if (missingSteps(report).length > 0 && !guiding) {
        guiding = true
        setupStopped = false
        void guideSetup({
          check: () => readPermissions(),
          notify: (text) => progress(sessionID, text),
          cancelled: () => setupStopped,
        })
          .catch((error) => trace("permissions:guide error", error))
          .finally(() => {
            guiding = false
          })
      }
      return describe(report)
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
            case "on":
              state.enabled = true
              await ctx.mcp.reload()
              // List the tools from the first turn. Execution stays gated by the core
              // gate until an app is approved, so this only removes discovery searches.
              await ctx.session.update({
                sessionID,
                permissions: [{ action: TOOL_PREFIX, resource: "*", effect: "allow" }],
              })
              text = [
                "Computer-use MCP server connected. Still gated: call computer_ctl_request_access before using any computer tool.",
                await checkPermissions(sessionID),
              ]
                .filter(Boolean)
                .join("\n")
              break
            case "off":
              state.enabled = false
              await ctx.mcp.reload()
              await ctx.session.update({
                sessionID,
                permissions: [{ action: TOOL_PREFIX, resource: "*", effect: "deny" }],
              })
              text = guiding
                ? "Computer-use MCP server disconnected. Permission setup stopped: nothing was changed."
                : "Computer-use MCP server disconnected."
              setupStopped = true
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
              text = (await checkPermissions(sessionID)) || "Permission check is only needed on macOS."
              break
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
        const intent = extractIntent(hookEvent.messages)
        if (!intent) return
        // The user's own latest message decides what text the model may read.
        // A new user message is a new task, with a new step and time budget.
        if (sessionID) setTask(sessionID, intent, latestUserTurn(hookEvent.messages))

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
      await hookRegistration.dispose()
      await toolRegistration.dispose()
      await commandRegistration.dispose()
      await mcpRegistration.dispose()
    }
}
