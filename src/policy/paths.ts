import os from "node:os"
import path from "node:path"

/** Agent-neutral storage. No OpenCode imports anywhere under policy/. */
export const POLICY_DATA_DIR =
  process.env.SUPERVISED_COMPUTER_USE_DATA_DIR ??
  path.join(os.homedir(), ".local", "share", "supervised-computer-use")

export const POLICY_LOCK_DIR =
  process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR ??
  path.join(os.tmpdir(), "supervised-computer-use")

export const GRANTS_FILE = path.join(POLICY_DATA_DIR, "grants.json")
export const AUDIT_FILE = path.join(POLICY_DATA_DIR, "audit.jsonl")
export const LOCK_FILE = path.join(POLICY_LOCK_DIR, "session.lock")
