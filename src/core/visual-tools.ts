/**
 * Text and grid grounding: find text by OCR, click it, click grid cells, and
 * verify the element under a point before clicking.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { shieldMatches, shieldResult, type Scope } from "./shield.ts"
import type { ErrorResult, TextResult } from "./context.ts"

interface PointInfo {
  found: boolean
  x: number
  y: number
  role?: string
  title?: string
  description?: string
  value?: string
}

export interface VisualToolDeps {
  server: McpServer
  guardedCall<T>(method: string, params?: Record<string, unknown>): Promise<T>
  runInsideWait<T>(run: () => Promise<T>): Promise<T>
  withChanges(result: unknown, params: Record<string, unknown>): Promise<TextResult>
  text(value: unknown): TextResult
  failure(error: unknown): ErrorResult
  currentScope(): Scope
  typedByAgent(text: string | undefined): boolean
  latestViewText(): string | undefined
}

export function registerVisualTools(deps: VisualToolDeps): void {
  const { server, guardedCall, runInsideWait, withChanges, text, failure, currentScope, typedByAgent, latestViewText } = deps

  async function pointInfo(frameId: string, x: number, y: number): Promise<PointInfo> {
    return guardedCall<PointInfo>("element_at_point", { frameId, x, y })
  }

  /** The model already knows this text is on screen: it was in the latest observation it was
   *  shown, or it is the label it just found by text search (`found`). */
  function alreadySeen(expect: string, found?: string): boolean {
    const needle = expect.toLowerCase().trim()
    if (!needle) return false
    if (found && found.toLowerCase().includes(needle)) return true
    const latest = latestViewText()
    return !!latest?.toLowerCase().includes(needle)
  }

  function matchesExpect(info: PointInfo, expect: string, found?: string): boolean {
    const needle = expect.toLowerCase()
    // Hidden text is no oracle: match what the model may see. The real text is compared only for
    // text the model already knows is there (typed it, saw it, or just found it), so a yes or no
    // reveals nothing new.
    const visible = shieldResult("element_at_point", info, currentScope()) as PointInfo
    return (
      [visible.role, visible.title, visible.description, visible.value].some((value) =>
        value?.toLowerCase().includes(needle),
      ) ||
      ((typedByAgent(expect) || alreadySeen(expect, found)) &&
        [info.title, info.description, info.value].some((value) => value?.toLowerCase().includes(needle)))
    )
  }

  /** Text search needs a screenshot frame. Without one, capture the main display (free: not a step). */
  async function frameOrCapture(frameId: string | undefined): Promise<string> {
    if (frameId) return frameId
    const captured = await runInsideWait(() =>
      guardedCall<{ frame: { frameId: string } }>("capture_display", { maxDimension: 1400 }),
    )
    return captured.frame.frameId
  }

  const gridInfo = new Map<string, { rows: number; columns: number; width: number; height: number }>()
  let lastGridFrame: string | undefined

  server.registerTool(
    "computer_find_text",
    {
      description:
        "Find on-screen text by label using OCR and return its center in screenshot pixels. Text-based grounding: no pixel counting needed. Without frameId it captures the screen itself and returns the frameId.",
      inputSchema: {
        frameId: z.string().optional().describe("A frame from a capture. Leave out to capture the screen now."),
        query: z.string().optional().describe("The text to look for on screen, e.g. Appearance."),
        text: z.string().optional().describe("Same as query."),
        exact: z.boolean().default(false),
        maxResults: z.number().int().default(5),
      },
    },
    async ({ frameId: given, query: asked, text: alias, exact, maxResults }) => {
      try {
        const frameId = await frameOrCapture(given)
        const query = asked ?? alias
        if (!query) throw new Error("Pass `query`: the text to look for.")
        const found = await guardedCall<{ matches: Array<{ text: string }> }>("find_text", { frameId, query, exact, maxResults })
        return text({ ...found, frameId, matches: shieldMatches(found.matches ?? [], query) })
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "computer_click_text",
    {
      description:
        "Click the center of a text label found by OCR. Optionally verify the AX element under that point before clicking.",
      inputSchema: {
        frameId: z.string().optional().describe("A frame from a capture. Leave out to capture the screen now."),
        query: z.string().describe("The text to look for on screen, e.g. Appearance."),
        exact: z.boolean().default(false),
        index: z.number().int().default(0),
        expect: z.string().optional().describe("Required text in the AX element under the point."),
        button: z.enum(["left", "right", "middle"]).default("left"),
        count: z.number().int().default(1),
        modifiers: z.array(z.string()).default([]),
      },
    },
    async ({ frameId: given, query, exact, index, expect, button, count, modifiers }) => {
      try {
        const frameId = await frameOrCapture(given)
        const found = await guardedCall<{
          matches: Array<{ text: string; x: number; y: number; confidence: number }>
        }>("find_text", { frameId, query, exact, maxResults: index + 1 })
        const match = found.matches[index]
        if (!match) {
          return failure(`No match for "${query}" on screen.`)
        }
        if (expect) {
          const info = await pointInfo(frameId, match.x, match.y)
          if (!info.found || !matchesExpect(info, expect, query)) {
            return failure(
              `Refusing to click: expected "${expect}" under the label, found ${JSON.stringify(shieldResult("element_at_point", info, currentScope()))}.`,
            )
          }
        }
        await guardedCall("click", {
          frameId, x: match.x, y: match.y, button, count, modifiers, label: query,
        })
        return withChanges({ clicked: { ...match, text: query }, verified: Boolean(expect) }, {})
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "computer_grid",
    {
      description:
        "For apps that do not name their controls: a screenshot with a labeled grid (A1, B2, ...). Then click a cell with computer_click_cell. Captures the screen itself when no frameId is given.",
      inputSchema: {
        frameId: z.string().optional().describe("A frame from a capture. Leave out to capture the screen now."),
        rows: z.number().int().default(6),
        columns: z.number().int().default(6),
      },
    },
    async ({ frameId: given, rows, columns }) => {
      try {
        const frameId = await frameOrCapture(given)
        const result = await guardedCall<{ screenshot: string; frame: Record<string, unknown> }>(
          "grid", { frameId, rows, columns },
        )
        const frame = result.frame as { frameId: string; pixelWidth: number; pixelHeight: number }
        gridInfo.set(frame.frameId, { rows, columns, width: frame.pixelWidth, height: frame.pixelHeight })
        lastGridFrame = frame.frameId
        return {
          content: [
            { type: "text" as const, text: `frame: ${JSON.stringify(result.frame)}` },
            { type: "image" as const, data: result.screenshot, mimeType: "image/png" },
          ],
        }
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "computer_click_cell",
    {
      description: "Click the center of a labeled grid cell, e.g. 'C4', from computer_grid.",
      inputSchema: {
        frameId: z.string().optional().describe("The grid's frame. Default: the latest grid."),
        cell: z.string().describe("Label like A1 or C4."),
        expect: z.string().optional(),
        button: z.enum(["left", "right", "middle"]).default("left"),
        count: z.number().int().default(1),
      },
    },
    async ({ frameId: given, cell, expect, button, count }) => {
      try {
        const frameId = given ?? lastGridFrame ?? ""
        const info = gridInfo.get(frameId)
        if (!info) return failure("Unknown grid frame. Call computer_grid first.")
        const parsed = cell.trim().toUpperCase().match(/^([A-Z])(\d+)$/)
        if (!parsed) return failure(`Invalid cell label "${cell}". Use A1 style labels.`)
        const column = parsed[1].charCodeAt(0) - 65
        const row = Number(parsed[2]) - 1
        if (column >= info.columns || row >= info.rows || row < 0) {
          return failure(`Cell ${cell} is outside the ${info.columns}x${info.rows} grid.`)
        }
        const x = (column + 0.5) * (info.width / info.columns)
        const y = (row + 0.5) * (info.height / info.rows)
        if (expect) {
          const below = await pointInfo(frameId, x, y)
          if (!below.found || !matchesExpect(below, expect)) {
            return failure(
              `Refusing to click cell ${cell}: expected "${expect}", found ${JSON.stringify(shieldResult("element_at_point", below, currentScope()))}.`,
            )
          }
        }
        await guardedCall("click", { frameId, x, y, button, count, label: cell })
        return withChanges({ clickedCell: cell, x, y }, {})
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "computer_verify_point",
    {
      description:
        "Read the AX element under a screenshot coordinate before clicking. Return whether it matches an expected label.",
      inputSchema: {
        frameId: z.string(),
        x: z.number(),
        y: z.number(),
        expect: z.string().optional(),
      },
    },
    async ({ frameId, x, y, expect }) => {
      try {
        const info = await pointInfo(frameId, x, y)
        return text({
          ...(shieldResult("element_at_point", info, currentScope()) as PointInfo),
          matchesExpect: expect ? matchesExpect(info, expect) : undefined,
        })
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "computer_click_verified",
    {
      description:
        "Two-phase click: verify the element under the point matches `expect`, and only then click. Mismatches never send input.",
      inputSchema: {
        frameId: z.string(),
        x: z.number(),
        y: z.number(),
        expect: z.string(),
        button: z.enum(["left", "right", "middle"]).default("left"),
        count: z.number().int().default(1),
        modifiers: z.array(z.string()).default([]),
      },
    },
    async ({ frameId, x, y, expect, button, count, modifiers }) => {
      try {
        const info = await pointInfo(frameId, x, y)
        if (!info.found || !matchesExpect(info, expect)) {
          return failure(
            `Refusing to click: expected "${expect}" under (${x}, ${y}), found ${JSON.stringify(shieldResult("element_at_point", info, currentScope()))}.`,
          )
        }
        await guardedCall("click", { frameId, x, y, button, count, modifiers, label: expect })
        return text({ clicked: true, verifiedElement: shieldResult("element_at_point", info, currentScope()) })
      } catch (error) {
        return failure(error)
      }
    },
  )
}
