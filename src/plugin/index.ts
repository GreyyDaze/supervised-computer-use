import { readFileSync } from "node:fs"
import { Plugin, Skill } from "@opencode/plugin"
import { trace } from "./trace.ts"
trace("module:loaded")
import {
  APP_ACCESS_ACTION,
  mcpServerConfig,
  OPENCODE_COMMAND,
  resolveOptions,
  SERVER_NAME,
  NAMESPACE,
  type Options,
} from "./config.ts"
import { accessStatus, accessSummary, createTools, hasPendingAppApproval, releaseComputerUse, setComputerToolPermission, type CtxLike } from "./tools.ts"
import { APP_APPROVAL_BLOCKER, DESKTOP_REQUEST_INSTRUCTION, safetyInstructions } from "./safety.ts"
import { COMPUTER_USE_NOTICE, COMPUTER_USE_REQUEST, isDesktopRequest, updateTaskFromMessages } from "./intent.ts"
import { sourcePath } from "../paths.ts"
import { loadMode, saveMode, MODES, type Mode } from "../core/gate.ts"
import {
  budgetFor, checkAccess, clearStaleSession, clearTaskBudget, describeBudget, markTaskReleased,
  parseBudgetArgs, policyStatus, revokeSession, setBudget, startNewBudget, taskStateFor,
} from "../policy/index.ts"
import { active as activeLock } from "../policy/lock.ts"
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
const desktopSkillID = Skill.ID.make("supervised-computer-use")

async function setupPlugin(ctx: SetupContext) {
    const options = resolveOptions((ctx as unknown as { options?: unknown }).options)
    const state: MutableState = { enabled: options.enabled }
    const holdsScreen = (sessionID: string) => state.enabled && activeLock()?.sessionID === sessionID
    clearStaleSession()
    trace("setup:options", { enabled: options.enabled, profile: options.profile })

    // 1. Register our MCP server. By default it connects when the user enables it or submits a desktop task.
    // The transform itself applies the registration. Calling ctx.mcp.reload() here,
    // inside setup, waits on plugin loading that is waiting on this setup (a hang).
    const mcpRegistration = await ctx.mcp.transform((editor) => {
      editor.set(SERVER_NAME, configFor(options, state) as never)
    })

    // OpenCode's chat shows a synthetic message only through its `description` (no description:
    // hidden). `resume: false` keeps the agent asleep, so these never trigger an agent reply.
    const post = async (sessionID: string, text: string) => {
      await ctx.session.synthetic({ sessionID, text, description: text, metadata: { [COMPUTER_USE_NOTICE]: true }, resume: false })
    }
    const cancelAppApproval = async (sessionID: string) => {
      try {
        // This runs only for the user's release/off command. Interrupting the
        // session alone can leave OpenCode waiting for the permission reply.
        const pending = (await ctx.permission.list({ sessionID })).find(({ action }) => action === APP_ACCESS_ACTION)
        if (pending) await ctx.permission.reply({ sessionID, requestID: pending.id, decision: "reject" })
      } catch (error) {
        trace("approval:cancel error", error)
      }
    }
    // Setup progress also goes to a macOS notification, visible on top of System Settings.
    const progress = async (sessionID: string, text: string) => {
      showNotification("Computer use setup", forScreen(text))
      await post(sessionID, text)
    }

    // Permission check + guided setup. Runs the real helper, so it sees exactly the
    // permissions the computer_core server will have (terminal, or OpenCode's service).
    let permissionGuide: { sessionID: string; controller: AbortController; ready: Promise<boolean> } | undefined
    let pendingTask: { sessionID: string } | undefined
    const stopPermissionGuide = () => {
      permissionGuide?.controller.abort()
      permissionGuide = undefined
      pendingTask = undefined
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
      for (const name of [OPENCODE_COMMAND, "computer-use"]) editor.add({
        name,
        description: name === OPENCODE_COMMAND
          ? "Submit a supervised desktop task, or use on, off, release, status, reset, or budget"
          : `Alias for /${OPENCODE_COMMAND}`,
        execute: async ({ sessionID, prompt, delivery }) => {
          const raw = prompt.text.trim()
          const action = raw.toLowerCase() || "status"
          let text: string

          // The safety gate mode is the user's choice, set only here and from the CLI.
          if (action === "mode" || action.startsWith("mode ")) {
            const wanted = action.slice(4).trim()
            if (!wanted) text = `Safety gate mode: ${loadMode()}. Change with /${OPENCODE_COMMAND} mode manual | auto | skip.`
            else if (!MODES.includes(wanted as Mode)) text = `Usage: /${OPENCODE_COMMAND} mode manual | auto | skip`
            else {
              saveMode(wanted as Mode)
              text = `Safety gate mode: ${wanted}. Permission changes, purchases and passwords stay blocked in every mode.`
            }
            await post(sessionID, `/${name} ${action}\n${text}`)
            return
          }

          if (action === "budget" || action.startsWith("budget ")) {
            // Only the user can change limits; neither the model nor a tool can reach this.
            try {
              const words = raw.slice(6).trim().split(/\s+/).filter(Boolean)
              if (!words.length) text = describeBudget(sessionID)
              else {
                const args = parseBudgetArgs(words)
                if (args.scope === "clear") {
                  clearTaskBudget(sessionID)
                  text = `Task budget override cleared.\n${describeBudget(sessionID)}`
                } else {
                  setBudget(args.scope, sessionID, args.steps, args.seconds, args.off)
                  startNewBudget(args.scope === "global" ? undefined : sessionID)
                  const label = args.scope === "task" ? "Task" : "Global"
                  text = args.off ? `${label} budget turned off.\n${describeBudget(sessionID)}` :
                    `${label} budget set to ${args.steps} steps / ${Math.round(args.seconds ?? 0)}s.\n${describeBudget(sessionID)}`
                }
              }
            } catch (error) {
              text = error instanceof Error ? error.message : String(error)
            }
            await post(sessionID, `/${name} ${action}\n${text}`)
            return
          }

          switch (action) {
            case "on": {
              state.enabled = true
              await ctx.mcp.reload()
              if (!state.enabled) return
              void checkPermissions(sessionID, (status) => post(sessionID, [
                `/${name} on`,
                "Computer use is on. Screen control requires macOS permissions and app approval.",
                accessSummary(accessStatus(sessionID)),
                status,
              ].filter(Boolean).join("\n")), true).catch((error) => trace("permissions:notice error", error))
              return
            }
            case "off": {
              state.enabled = false
              const wasGuiding = !!permissionGuide
              stopPermissionGuide()
              // Turning the whole feature off ends the session approval, unlike a per-task release.
              markTaskReleased(sessionID)
              revokeSession(sessionID)
              if (hasPendingAppApproval(sessionID)) await cancelAppApproval(sessionID)
              await ctx.mcp.reload()
              await setComputerToolPermission(ctx, sessionID, false)
              text = wasGuiding
                ? "Computer-use MCP server disconnected. Permission setup stopped."
                : "Computer-use MCP server disconnected."
              break
            }
            case "release": {
              const waitingForPermissions = pendingTask?.sessionID === sessionID
              if (waitingForPermissions) pendingTask = undefined
              const hasScreen = activeLock()?.sessionID === sessionID
              if (!hasPendingAppApproval(sessionID) && !hasScreen) {
                if (taskStateFor(sessionID)) markTaskReleased(sessionID)
                text = waitingForPermissions ? "Pending computer-use task canceled." : "This session is not using the screen."
                break
              }
              // Mark the turn and drop its lock before waiting for the interruption.
              await Promise.all([
                releaseComputerUse(ctx, sessionID),
                cancelAppApproval(sessionID),
                ctx.session.interrupt({ sessionID, resume: false }),
              ])
              text = hasScreen ? "Screen released. Your app approvals are kept for this session." : "Pending app approval canceled."
              break
            }
            case "reset":
              // The user's own command: a new step and time budget for this session's task.
              startNewBudget(sessionID || undefined)
              text = "New computer-use budget started for this session. Tell the agent to continue."
              break
            case "status":
              text = `Computer use is ${state.enabled ? "on" : "off"}. Profile: ${options.profile}. Safety gate mode: ${loadMode()}.\n${accessSummary(accessStatus(sessionID))}`
              break
            case "check":
            case "doctor":
              void checkPermissions(sessionID, (status) => post(sessionID,
                `/${name} ${action}\n${status || "Permission check is only needed on macOS."}`), true)
                .catch((error) => trace("permissions:notice error", error))
              return
            default: {
              const task = { sessionID }
              pendingTask = task
              const start = async () => {
                const ready = await checkPermissions(sessionID, (status) =>
                  post(sessionID, `${status}\nYour task will continue after permission setup.`))
                if (!ready || pendingTask !== task) return
                if (!state.enabled) {
                  state.enabled = true
                  await ctx.mcp.reload()
                }
                const { data: servers } = await ctx.mcp.list()
                if (!state.enabled || pendingTask !== task) return
                if (servers.find(({ name }) => name === SERVER_NAME)?.status.status !== "connected") {
                  await post(sessionID, "The computer-use tools did not connect, so the task did not start.")
                  return
                }
                await ctx.session.prompt({ ...prompt, sessionID, delivery, metadata: { [COMPUTER_USE_REQUEST]: true } })
              }
              void start().catch(async (error) => {
                trace("task:start error", error)
                if (pendingTask === task) {
                  await post(sessionID, "The computer-use task could not start.").catch((postError) => trace("task:notice error", postError))
                }
              }).finally(() => {
                if (pendingTask === task) pendingTask = undefined
              })
              return
            }
          }

          // OpenCode does not show the typed slash command, so the reply names it.
          await post(sessionID, `/${name} ${action}\n${text}`)
        },
      })
    })

    trace("setup:command registered")
    // 3. Plugin tools: request_access / status / release.
    const permissionRegistration = await ctx.permission.hook("evaluate", (event) => {
      // OpenCode defaults to allow. App grants still require a human decision when
      // this plugin is loaded without an ask rule, or an old approval was saved.
      if (event.action === APP_ACCESS_ACTION) {
        const task = taskStateFor(event.sessionID)
        if (task?.released) {
          event.effect = "deny"
          event.message = task.approvalBlocked ? APP_APPROVAL_BLOCKER : "Screen control was released for this turn."
        } else if (event.effect === "allow") {
          event.effect = "ask"
        }
      }
      if (event.action.startsWith(`${SERVER_NAME}_`) && event.effect !== "deny" &&
          (!holdsScreen(event.sessionID) || taskStateFor(event.sessionID)?.released)) {
        event.effect = "deny"
        event.message = "Request app approval and acquire screen control before using desktop tools."
      }
    })
    const toolRegistration = await ctx.tool.transform((editor) => {
      editor.namespace({
        name: NAMESPACE,
        description: "Supervised computer-use session control",
      })
      for (const tool of createTools(ctx as unknown as CtxLike, () => state.enabled, post)) {
        editor.add(tool as never)
      }
      // Pin the common action and verification tools so the agent does not spend turns searching
      // for them. OpenCode can still find the remaining schemas on demand.
      for (const name of [
        "computer_launch_app", "computer_observe", "computer_press", "computer_click_ref", "computer_click",
        "computer_type", "computer_key", "computer_clipboard_write", "computer_clipboard_read",
        "computer_batch", "computer_expect", "computer_read_text", "computer_focus", "computer_finish_task",
      ]) {
        editor.update(`${SERVER_NAME}_${name}`, (tool) => {
          const codemode = tool.options?.codemode
          if (!codemode) return
          tool.options = { ...tool.options, codemode: { ...(typeof codemode === "object" ? codemode : {}), pinned: true } }
        })
      }
    })

    trace("setup:tools registered")
    const skillPath = sourcePath("plugin", "skills", desktopSkillID, "SKILL.md")
    const desktopSkill = {
      id: desktopSkillID,
      name: Skill.Name.make(desktopSkillID),
      description: "Use Supervised Computer Use for native macOS tasks in OpenCode. Request app approval, work within the user's scope, and verify the result.",
      autoinvoke: false,
      path: Skill.Info.fields.path.make(skillPath),
      content: readFileSync(skillPath, "utf8"),
    }
    const skillRegistration = await ctx.skill.transform((editor) => editor.add(desktopSkill))
    const promptRegistration = await ctx.session.hook("prompt", (event) => {
      const explicit = event.metadata?.[COMPUTER_USE_REQUEST] === true
      if (!explicit && !(state.enabled && isDesktopRequest(event.prompt.text))) return

      event.metadata = { ...event.metadata, [COMPUTER_USE_REQUEST]: true }
      const skills = event.prompt.skills ?? []
      if (!skills.some(({ id }) => id === desktopSkillID)) {
        event.prompt.skills = [...skills, { id: desktopSkillID }]
      }
    })
    // 4. Safety instructions + retrieved verified memory on every agent-loop call.
    const memoryCache = new Map<string, { key: string; text: string }>()
    const hookRegistration = await ctx.session.hook("context", async (event) => {
      const { sessionID } = event
      const intent = updateTaskFromMessages(sessionID, event.messages)
      const task = taskStateFor(sessionID)
      if (task?.approvalBlocked) {
        // A permission error with feedback can leave OpenCode running. This
        // turn may report the blocker, but it cannot route around the approval.
        for (const id of Object.keys(event.tools)) delete event.tools[id]
        event.system.push({ type: "text", text: `${APP_APPROVAL_BLOCKER} Report this blocker and wait for a new user message.` })
        return
      }
      const released = task?.released === true
      const desktopTask = task?.computerUse === true
      if (desktopTask && !released) {
        // Slash commands are stripped from the submitted text. Attach the route to the model's
        // copy of the task, leaving the user's stored text and allowed item names intact.
        for (let index = event.messages.length - 1; index >= 0; index--) {
          const message = event.messages[index]
          if (message.role !== "user" || message.metadata?.[COMPUTER_USE_NOTICE] === true) continue
          event.messages[index] = {
            ...message,
            content: [...message.content, { type: "text", text: `<system-reminder>${DESKTOP_REQUEST_INSTRUCTION}</system-reminder>` }],
          }
          break
        }
      }
      const hasScreen = !released && holdsScreen(sessionID)
      const tools = new Map<string, string>()
      for (const id of Object.keys(event.tools)) {
        if (id.startsWith(`${SERVER_NAME}_`) && !hasScreen) delete event.tools[id]
        else if (id.startsWith(`${NAMESPACE}_`) || id.startsWith(`${SERVER_NAME}_`)) tools.set(id, id)
      }
      const catalog = Object.hasOwn(event.tools, "execute") ? await ctx.tool.list() : []
      for (const tool of catalog) {
        const namespace = tool.options?.namespace
        if (tool.options?.codemode && (namespace === NAMESPACE || hasScreen && namespace === SERVER_NAME) && !tools.has(tool.id)) {
          tools.set(tool.id, `tools.${namespace}.${tool.name}`)
        }
      }
      const limits = budgetFor(sessionID)
      event.system.push({ type: "text", text: safetyInstructions({
        ...options, enabled: state.enabled,
        maxSteps: limits?.steps ?? Infinity, timeoutMs: limits ? limits.seconds * 1000 : Infinity,
      }, tools, released, desktopTask) })

      if (!intent || !hasScreen) return
      try {
        const grants = policyStatus(sessionID).grants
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

    // Release even if the model errors, is interrupted, or forgets to call release.
    const lifecycle = new AbortController()
    const watchSessions = async () => {
      for await (const event of ctx.event.subscribe({
        types: [
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.deleted",
        ],
        signal: lifecycle.signal,
      })) {
        const { sessionID } = event.data
        try {
          const lock = activeLock()
          if (event.type === "session.deleted") {
            if (permissionGuide?.sessionID === sessionID) stopPermissionGuide()
            if (pendingTask?.sessionID === sessionID) pendingTask = undefined
            memoryCache.delete(sessionID)
            if (lock?.sessionID === sessionID || checkAccess({ sessionID, apps: [] }).alreadyGranted.length) {
              revokeSession(sessionID)
            }
          } else if (lock?.sessionID === sessionID && Date.parse(lock.acquiredAt) <= event.created) {
            await releaseComputerUse(ctx, sessionID)
          }
        } catch (error) {
          trace("session:release error", error)
        }
      }
    }
    void watchSessions().catch((error) => {
      if (!lifecycle.signal.aborted) trace("session:watch error", error)
    })

    trace("setup:done")
    return async () => {
      stopPermissionGuide()
      lifecycle.abort()
      await hookRegistration.dispose()
      await promptRegistration.dispose()
      await skillRegistration.dispose()
      await toolRegistration.dispose()
      await permissionRegistration.dispose()
      await commandRegistration.dispose()
      await mcpRegistration.dispose()
    }
}
