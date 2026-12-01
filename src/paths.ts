import path from "node:path"
import { fileURLToPath } from "node:url"

/**
 * Where this package lives, and which files to run.
 *
 * From a clone, Node runs the `.ts` sources directly. Node refuses to do that inside
 * `node_modules`, so an installed package runs the compiled `dist/*.js` instead
 * (built by `npm run build`, which `npm pack` / `npm publish` run first).
 */
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

export function isInstalledPackage(root: string = PACKAGE_ROOT): boolean {
  return root.split(path.sep).includes("node_modules")
}

/** A script to start in its own process, e.g. runnable("core/index"). */
export function runnable(relative: string, root: string = PACKAGE_ROOT): string {
  return isInstalledPackage(root)
    ? path.join(root, "dist", `${relative}.js`)
    : path.join(root, "src", `${relative}.ts`)
}

/** Non-code files (skills, prompts, the Swift sources) always ship under src/. */
export function sourcePath(...parts: string[]): string {
  return path.join(PACKAGE_ROOT, "src", ...parts)
}
