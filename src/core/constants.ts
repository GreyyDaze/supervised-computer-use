/** Shared limits and defaults, so repeated numbers have one meaning. */

/** Kept screens and raw trees in memory (older ones are dropped). */
export const MAX_SNAPSHOTS = 40
export const MAX_RAW_STATES = 20
export const MAX_STATE_REFS = 20
export const MAX_STATE_APPS = 100
/** Text the agent typed this session, remembered so it can be checked later. */
export const MAX_TYPED_TEXTS = 200
/** A screen with fewer meaningful elements also gets a screenshot. */
export const FEW_ELEMENTS = 8
/** This many controls without a name means a picture helps. */
export const UNNAMED_FOR_PICTURE = 3
/** Longest wait any wait tool accepts, in milliseconds. */
export const MAX_WAIT_MS = 30_000
/** Default observation size, and the deeper one used for Finder and retries. */
export const DEFAULT_OBSERVE = { maxDepth: 10, maxNodes: 400 }
export const DEEP_OBSERVE = { maxDepth: 12, maxNodes: 800 }
/** How much text one computer_read_text chunk returns. */
export const READ_CHUNK = 2000
/** After an action, wait briefly for the app to settle before diffing. */
export const SETTLE_MS = [150, 350]
export const MAX_CHANGE_LINES = 40
