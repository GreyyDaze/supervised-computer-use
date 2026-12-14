/** Shared result shapes for the tool modules. */

/** An item the agent is about to act on, checked again inside the input request. */
export type ExpectedItem = { stateId: string; ref: string; name: string }

export type TextResult = { content: Array<{ type: "text"; text: string }> }
export type ErrorResult = TextResult & { isError: true }
