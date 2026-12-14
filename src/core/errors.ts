/** Turn a low-level tool error into the next step the agent should take. */

export function actionableError(raw: string): string {
  if (/no position\/size attributes|has no position\/size/i.test(raw)) {
    return "The element exists but is off-screen, so it has no clickable position. Call computer_scroll_to({ ref }) to bring it into view, then re-observe and retry."
  }
  if (/no match for .* on screen|no match for/i.test(raw)) {
    return "The text is not in the current screenshot. The item may be off-screen: call computer_scroll_to({ ref }), re-observe, then try again."
  }
  if (/not inside a scroll area|no scrollable ancestor/i.test(raw)) {
    return "No scrollable container was found for that element. Use the app's own navigation (sidebar, menu or search), or re-observe and work from a visible control."
  }
  if (/stale state/i.test(raw)) {
    return "Stale state: the screen changed. Call computer_observe and use a fresh ref."
  }
  return raw
}
