import { createHash } from "node:crypto"
import { ApiError, type StrataClient } from "@cloudcruise/strata"
import { waitForChange, type Wait } from "./common.js"

/** A builder turn's phase, as /turn-state reports it; `ended` only observe reports, for a gone conversation. */
export type Phase = "processing" | "awaiting-human-input" | "completed" | "agent-errored" | "idle" | "ended"

/** What /turn-state returns. */
export interface TurnState {
  phase: Phase
  /** The user message that opened the current turn; null before any turn. */
  turnId?: string | null
  /** True when the last turn was interrupted; only with `idle`, until the next turn starts. */
  interrupted?: true
  /** Set once the builder has created the workflow; missing from an API that predates the field. */
  workflowId?: string
  report?: string
  humanInput?: { messageId: string; prompt?: string; fields?: Record<string, unknown>[] }
}

export const GONE = "This conversation is gone: it was cleared or has expired."

/** How to stop a running turn and how to end a conversation, which the task tools don't do themselves. */
export const STOP =
  "To stop a running turn, use call with operation builder.interrupt and arguments { conversationId }; the conversation stays open for another message."
export const END =
  "When you're done, call builder.end the same way to close the conversation and its browser. Keep the workflow_id first: observe doesn't return it once the conversation has ended, and edits the builder hasn't saved don't become a workflow version."

/** The builder's path for a conversation. */
export function builderPath(conversationId: string, action: string): string {
  return `/workflow-builder/agent/${conversationId}/${action}`
}

/** What the caller last saw of a turn: the v1 cursor `t<turn>.<phase>[.<question>]`. */
export interface TurnCursor {
  turn: string
  /** A phase from a cursor the caller passed back, so not checked against Phase. */
  phase: string
  question?: string
}

const TURN_CURSOR = /^t([0-9a-f]{8}|0)\.([a-z-]+)(?:\.([0-9a-f]{8}))?$/

export function turnCursor(state: TurnState): TurnCursor {
  const question = state.phase === "awaiting-human-input" && state.humanInput ? digest(state.humanInput.messageId) : undefined
  return { turn: state.turnId ? digest(state.turnId) : "0", phase: state.phase, ...(question ? { question } : {}) }
}

export function formatTurnCursor(cursor: TurnCursor): string {
  return `t${cursor.turn}.${cursor.phase}${cursor.question ? `.${cursor.question}` : ""}`
}

export function parseTurnCursor(after: string): TurnCursor | undefined {
  const match = TURN_CURSOR.exec(after)
  return match ? { turn: match[1], phase: match[2], ...(match[3] ? { question: match[3] } : {}) } : undefined
}

// Short, so the cursor stays readable; ids only need telling apart, not recovering.
function digest(id: string): string {
  return createHash("sha256").update(id).digest("hex").slice(0, 8)
}

/** The live conversation a cleared or restarted one continues as, when the API's 404 names it. */
export function successorOf(err: unknown): string | undefined {
  if (!(err instanceof ApiError) || err.code !== "CONVERSATION_NOT_FOUND") return undefined
  try {
    const id = (JSON.parse(err.body) as { successorConversationId?: unknown }).successorConversationId
    return typeof id === "string" && id ? id : undefined
  } catch {
    return undefined
  }
}

export function isGone(err: unknown): boolean {
  return err instanceof ApiError && err.code === "CONVERSATION_NOT_FOUND"
}

/** A question of secrets alone: the user's dashboard entry moves it, not the caller. */
export function waitsOnDashboard(state: TurnState): boolean {
  const fields = state.phase === "awaiting-human-input" ? (state.humanInput?.fields ?? []) : []
  return fields.length > 0 && fields.every((f) => f.type === "secret")
}

// Reads the turn until it differs from the cursor or the wait ends. A stopped turn
// returns at once, since nothing changes until the caller acts, except one waiting on
// the dashboard. The signature is the one an API-side wait would take.
export function readTurn(api: StrataClient, id: string, cursor: TurnCursor | undefined, wait: Wait): Promise<TurnState> {
  return waitForChange(
    () => api.get<TurnState>(builderPath(id, "turn-state")),
    (state) => !cursor || turnChanged(state, cursor),
    wait
  )
}

function turnChanged(state: TurnState, cursor: TurnCursor): boolean {
  if (state.phase !== "processing" && !waitsOnDashboard(state)) return true
  const now = turnCursor(state)
  return now.turn !== cursor.turn || now.phase !== cursor.phase || now.question !== cursor.question
}
