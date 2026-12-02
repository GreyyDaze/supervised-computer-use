#!/usr/bin/env node
/**
 * supervised-computer-use                     run the MCP server (what agents start)
 * supervised-computer-use install <agent>     set up opencode | freepi | freebuff in this folder
 * supervised-computer-use doctor              check the macOS helper and permissions
 * supervised-computer-use approve ...         approve apps from your terminal (Freebuff fallback)
 * supervised-computer-use reset [--session <agent>]  start a new step and time budget
 * supervised-computer-use budget [task|global] <steps> <time>   set step and time limits
 * supervised-computer-use mode [manual|auto|skip]   how often the safety gate asks you
 */
import { install, parseInstallArgs, report } from "./install/index.ts"

const USAGE = `Usage:
  supervised-computer-use install <opencode|freepi|freebuff> [--dir <project>] [--no-build]
  supervised-computer-use doctor
  supervised-computer-use approve --session <agent> --apps <App,App> [--task "<your request>"] [--release]
  supervised-computer-use reset [--session <agent>]   start a new step and time budget (all sessions if none given)
  supervised-computer-use budget [task|global] <steps> <time> | none   (e.g. budget task 80 10m;
                                                                plain numbers are seconds; 'none' removes limits;
                                                                'budget clear' removes this session's override)
  supervised-computer-use mode [manual|auto|skip]   (manual: ask before every send/delete/submit;
                                                     auto: ask only when it can't be undone;
                                                     skip: never ask. Permission changes, purchases and
                                                     passwords stay blocked in every mode.)
  supervised-computer-use            (no command: the MCP server; your agent starts this, not you)`

const [command, ...rest] = process.argv.slice(2)

switch (command) {
  case undefined:
  case "serve":
    await import("./core/index.ts")
    break
  case "install":
    try {
      const args = parseInstallArgs(rest)
      const result = install(args)
      console.log(report(args.target, args.projectDir, result))
      if (result.manual.length) process.exitCode = 1
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      console.error(`\n${USAGE}`)
      process.exitCode = 2
    }
    break
  case "doctor":
    await import("./core/doctor.ts")
    break
  case "approve":
    await import("./policy/cli.ts")
    break
  case "reset": {
    const { startNewBudget } = await import("./policy/index.ts")
    const at = rest.indexOf("--session")
    const session = at >= 0 ? rest[at + 1] : rest.find((value) => value.startsWith("--session="))?.slice(10)
    const count = startNewBudget(session)
    console.log(count ? "New computer-use budget started. Tell the agent to continue." : "No session found to reset.")
    break
  }
  case "budget": {
    const { clearTaskBudget, describeBudget, parseBudgetArgs, setBudget, startNewBudget } = await import("./policy/index.ts")
    const at = rest.indexOf("--session")
    const session = at >= 0 ? rest[at + 1] : rest.find((value) => value.startsWith("--session="))?.slice(10)
    const args = rest.filter((value, index) => value !== "--session" && (at < 0 || index !== at + 1) && !value.startsWith("--session="))
    try {
      if (!args.length) {
        console.log(describeBudget(session))
        break
      }
      const parsed = parseBudgetArgs(args)
      if (parsed.scope === "clear") {
        if (!session) throw new Error("`budget clear` needs --session <agent>.")
        clearTaskBudget(session)
      } else {
        setBudget(parsed.scope, session, parsed.steps, parsed.seconds, parsed.off)
        startNewBudget(parsed.scope === "global" ? undefined : session)
      }
      console.log(describeBudget(session))
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 2
    }
    break
  }
  case "mode": {
    const { loadMode, saveMode, MODES } = await import("./core/gate.ts")
    const wanted = rest[0]
    if (!wanted) {
      console.log(`Safety gate mode: ${loadMode()}`)
      break
    }
    if (!MODES.includes(wanted as never)) {
      console.error(`Mode must be one of: ${MODES.join(", ")}.`)
      process.exitCode = 2
      break
    }
    saveMode(wanted as never)
    console.log(`Safety gate mode: ${wanted}.`)
    break
  }
  case "help":
  case "--help":
  case "-h":
    console.log(USAGE)
    break
  default:
    console.error(`Unknown command: ${command}\n\n${USAGE}`)
    process.exitCode = 2
}
