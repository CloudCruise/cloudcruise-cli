import type { StrataClient } from "@cloudcruise/strata"
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server"
import * as z from "zod/v4"
import {
  apiFailure,
  client,
  clientHint,
  errorResult,
  parseHandle,
  structured,
  waitForChange,
  type Handle,
  type ServerProfile,
  type ToolContext,
  type Wait
} from "./common.js"
import { links, linksSchema } from "./links.js"
import {
  END,
  GONE,
  STOP,
  formatTurnCursor,
  isGone,
  parseTurnCursor,
  readTurn,
  successorOf,
  turnCursor,
  waitsOnDashboard,
  type Phase,
  type TurnCursor,
  type TurnState
} from "./turn.js"

/** How observe paces its reads; tests pass shorter ones. */
export interface ObserveTiming {
  /** Gaps between reads while waiting; the last one repeats. */
  delaysMs: number[]
  /** The longest a client lets a call run silent, by its clientInfo name or User-Agent. */
  capMs: (client: string | undefined) => number
  /** The longest observe waits for runs.list_paused before it reports a paused run without the reason. */
  pausedReadMs?: number
}

export const OBSERVE_TIMING: ObserveTiming = { delaysMs: [1000, 2000, 5000, 10_000], capMs: waitCapMs, pausedReadMs: 5000 }

// Each client gives up on a silent call at its own limit. Claude Code fails an HTTP
// call with no response byte for 60 s; Claude.ai documents 240 s per tool call.
// Everyone else, ChatGPT and clients without a name included, gets 45 s, under the
// TS SDK's 60 s. Claude.ai and Claude Desktop connectors send clientInfo `claude-ai` or
// `Anthropic` in initialize only, so a tool call names them by User-Agent, `Claude-User`.
export function waitCapMs(client: string | undefined): number {
  const name = client?.toLowerCase() ?? ""
  if (name.includes("claude-code")) return 50_000
  if (name.includes("claude") || name.includes("anthropic")) return 200_000
  return 45_000
}

/** The fields of runs.get that observe reads. */
interface Run {
  status: string
  session_retries?: number | null
  finalized_at?: string | null
  workflow_id?: string | null
  data?: unknown
  errors?: { message?: string; error_code?: string | null }[]
  /** What the executing run waits on a person for; absent from APIs that predate it. */
  waiting_for?: Waiting | null
}

interface Waiting {
  kind: string
  since?: string | null
  expires_at?: string | null
  question?: string | null
  interaction?: { step?: string | null } | null
}

/** What the caller last saw: the v1 cursor `r<retries>.<status>`, plus `.w<kind>` while the run waits on a person. */
interface Cursor {
  retries: number
  status: string
  waiting?: string
}

// The wait part is <kind>-<start time in base-36 ms>, so a second wait of the same kind is a change.
const CURSOR = /^r(\d+)\.([a-z_]+)(?:\.w([a-z_]+(?:-[0-9a-z]+)?))?$/

export function registerObserve(server: McpServer, tool: ToolContext, timing: ObserveTiming = OBSERVE_TIMING): void {
  server.registerTool(
    "observe",
    {
      title: "Follow a run or builder turn",
      description:
        `Follow a run started with run, or a builder turn started with build. Without after, returns the current state at once. With after (pass the after value from the last result), waits until something changes, then returns what changed. Keep calling with the same handle and the latest after until done is true, before you reply: nothing notifies you or the user when it finishes. done stays false while the builder waits on a secret the user types in the dashboard. A paused run stays done false but returns holds, why it is held, and a next that ends your turn: follow it. So does a run that waits on a person, a recovery decision or data such as an MFA code: it returns waiting. A run's result carries its run_id; a builder turn's carries the conversation_id, and the workflow_id once the builder has saved the workflow. links holds their pages in the CloudCruise dashboard, to hand the user. ${STOP} ${END}`,
      inputSchema: z.object({
        handle: z.string().describe("The handle run or build returned"),
        after: z.string().optional().describe("The after value from the last result"),
        timeout_seconds: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("How long to wait for a change; the default suits your client")
      }),
      outputSchema: z.object({
        run_id: z.string().optional(),
        conversation_id: z.string().optional(),
        workflow_id: z.string().optional(),
        status: z.string(),
        statusMessage: z.string(),
        attempt: z.number().optional(),
        done: z.boolean(),
        after: z.string().optional(),
        history_reset: z.boolean().optional(),
        interrupted: z.boolean().optional(),
        data: z.unknown().optional(),
        errors: z
          .array(
            z.object({
              message: z.string().nullable(),
              code: z.string().nullable()
            })
          )
          .optional(),
        report: z.string().optional(),
        question: z
          .object({
            prompt: z.string().nullable(),
            fields: z.array(z.record(z.string(), z.unknown()))
          })
          .optional(),
        waiting: z
          .object({
            kind: z.string(),
            question: z.string().nullable(),
            since: z.string().nullable(),
            expires_at: z.string().nullable(),
            step: z.string().nullable().optional()
          })
          .optional(),
        holds: z
          .array(
            z.object({
              kind: z.enum(["workflow", "credential", "run_window"]),
              reason: z.string().nullable(),
              paused_at: z.string().nullable(),
              resumes_at: z.string().nullable().optional(),
              workflow_id: z.string().optional(),
              credential_id: z.string().optional()
            })
          )
          .optional(),
        successor_conversation_id: z.string().optional(),
        links: linksSchema,
        next: z.string().optional()
      }),
      annotations: { title: "Follow a run or builder turn", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: { "anthropic/alwaysLoad": true }
    },
    async ({ handle, after, timeout_seconds }, ctx) => {
      const ref = parseHandle(handle)
      if (!ref) return errorResult("Invalid handle. Pass the handle exactly as run or build returned it.")
      const cap = timing.capMs(clientHint(tool, ctx))
      const waitMs = timeout_seconds === undefined ? cap : Math.min(timeout_seconds * 1000, cap)
      const api = client(tool, ctx, ref.workspaceId)
      const wait = { waitMs, delaysMs: timing.delaysMs, signal: ctx.mcpReq.signal }
      const appUrl = tool.config.appUrl
      return ref.kind === "run"
        ? observeRun(api, ref, after, wait, appUrl, tool.profile ?? "full", timing.pausedReadMs ?? 5000)
        : observeTurn(api, ref, after, wait, appUrl)
    }
  )
}

async function observeRun(
  api: StrataClient,
  ref: Handle,
  after: string | undefined,
  wait: Wait,
  appUrl: string | undefined,
  profile: ServerProfile,
  pausedReadMs: number
): Promise<CallToolResult> {
  let cursor = after === undefined ? undefined : parseCursor(after)
  let run: Run
  try {
    run = await readRun(api, ref.id, cursor, wait)
  } catch (err) {
    return apiFailure(err)
  }
  // A cursor ahead of the run (only after a staff rollback) describes nothing it can compare.
  if (cursor && cursor.retries > retries(run)) cursor = undefined
  const done = !!run.finalized_at
  const workflowId = typeof run.workflow_id === "string" ? run.workflow_id : undefined
  const out: Record<string, unknown> = {
    run_id: ref.id,
    status: run.status,
    statusMessage: statusMessage(run, cursor),
    attempt: retries(run) + 1,
    done,
    after: formatCursor(run),
    links: links(appUrl, { runId: ref.id, workflowId })
  }
  // An after that can't be read is treated as none, so the caller sees the current state.
  if (after !== undefined && !cursor) out.history_reset = true
  if (done) {
    out.data = run.data ?? null
    if (run.status !== "execution.success") {
      out.errors = (run.errors ?? []).map((e) => ({ message: e.message ?? null, code: e.error_code ?? null }))
    }
  } else if (run.waiting_for) {
    // A run that waits on a person mid-execution moves only when they answer, in the dashboard.
    const waiting = run.waiting_for
    out.waiting = {
      kind: waiting.kind,
      question: waiting.question ?? null,
      since: waiting.since ?? null,
      expires_at: waiting.expires_at ?? null,
      ...(waiting.kind === "interaction" ? { step: waiting.interaction?.step ?? null } : {})
    }
    out.statusMessage = `${out.statusMessage} ${waitingMessage(waiting)}`
    out.next = waitingNext(waiting, (out.links as { run?: string } | undefined)?.run)
  } else if (state(run.status) === "paused") {
    // A paused run moves only when a person lifts the pause or its run window opens:
    // say why, and hand the choice to the user instead of polling.
    const signal = AbortSignal.any([wait.signal, AbortSignal.timeout(pausedReadMs)])
    const holds = await heldBy(api, ref.id, workflowId, signal)
    if (holds.length) out.holds = holds
    out.statusMessage = `${out.statusMessage} ${holdsMessage(holds)}`
    out.next = pausedNext(holds, profile, ref.workspaceId, (out.links as { run?: string } | undefined)?.run)
  } else {
    out.next = KEEP_OBSERVING
  }
  return structured(out)
}

/** The response of runs.list_paused (GET /runs/paused), as far as observe reads it. */
interface PausedResources {
  pausedWorkflows?: Record<string, PauseData | null>
  pausedCredentials?: Record<string, PauseData | null>
  heldRuns?: {
    workflows?: Record<string, { session_ids?: string[] }>
    credentials?: Record<string, { session_ids?: string[] }>
  }
}

interface PauseData {
  paused_at?: number
  reason?: string
  source?: string
  resumes_at?: number | null
}

export interface Hold {
  kind: "workflow" | "credential" | "run_window"
  reason: string | null
  paused_at: string | null
  resumes_at?: string | null
  workflow_id?: string
  credential_id?: string
}

const WORKFLOW_PAUSE = "dispatcher:pause:workflow:"
const CREDENTIAL_PAUSE = "dispatcher:pause:credential:"

// Finds what holds the run in runs.list_paused: the pauses whose heldRuns list its session id.
// heldRuns lists at most 50 runs a pause, so a run missing from it falls back to its workflow's pause.
// A failed or slow read (a role without access, an API without the operation, a stalled API,
// a cancelled call) holds nothing known.
async function heldBy(
  api: StrataClient,
  runId: string,
  workflowId: string | undefined,
  signal: AbortSignal
): Promise<Hold[]> {
  let paused: PausedResources
  try {
    paused = await api.get<PausedResources>("/runs/paused", { signal })
  } catch {
    return []
  }
  const holds: Hold[] = []
  const holding = (entry: { session_ids?: string[] } | undefined) => !!entry?.session_ids?.includes(runId)
  const workflows = Object.entries(paused.pausedWorkflows ?? {}).filter(([key]) => key.startsWith(WORKFLOW_PAUSE))
  const credentials = Object.entries(paused.pausedCredentials ?? {}).filter(([key]) => key.startsWith(CREDENTIAL_PAUSE))
  let matched = workflows.filter(([key]) => holding(paused.heldRuns?.workflows?.[key]))
  const byCredential = credentials.filter(([key]) => holding(paused.heldRuns?.credentials?.[key]))
  if (!matched.length && !byCredential.length && workflowId) {
    matched = workflows.filter(([key]) => key.split(":").pop() === workflowId)
  }
  for (const [key, pause] of matched) {
    const id = key.slice(WORKFLOW_PAUSE.length).split(":")[1]
    const window = pause?.source === "run_window"
    holds.push({
      kind: window ? "run_window" : "workflow",
      reason: pause?.reason ?? null,
      paused_at: iso(pause?.paused_at),
      ...(window ? { resumes_at: iso(pause?.resumes_at) } : {}),
      workflow_id: id
    })
  }
  for (const [key, pause] of byCredential) {
    holds.push({
      kind: "credential",
      reason: pause?.reason ?? null,
      paused_at: iso(pause?.paused_at),
      credential_id: key.slice(CREDENTIAL_PAUSE.length)
    })
  }
  return holds
}

function iso(ms: number | null | undefined): string | null {
  return typeof ms === "number" ? new Date(ms).toISOString() : null
}

function holdsMessage(holds: Hold[]): string {
  if (!holds.length) return "It is held by a pause, and the reason isn't available."
  return holds
    .map((hold) => {
      const why = hold.reason ? `: ${hold.reason}` : ""
      if (hold.kind === "run_window") {
        const when = hold.resumes_at ? ` It starts on its own when the window opens, at ${hold.resumes_at}.` : " It starts on its own when the window opens."
        return `It is held by workflow ${hold.workflow_id}'s run window${why}.${when}`
      }
      if (hold.kind === "workflow") return `It is held because workflow ${hold.workflow_id} is paused${why}.`
      return `It is held because vault credential ${hold.credential_id} is paused${why}.`
    })
    .join(" ")
}

function waitingMessage(waiting: Waiting): string {
  const what =
    waiting.kind === "decision"
      ? "a person to answer the recovery agent's question"
      : waiting.kind === "interaction"
        ? `a person to enter data${waiting.interaction?.step ? ` at step "${waiting.interaction.step}"` : ""}, such as a verification code`
        : "a person"
  const until = waiting.expires_at ? ` If no one answers by ${waiting.expires_at}, the wait ends on its own.` : ""
  return `It is waiting for ${what}.${until}`
}

// Ends the agent's turn: the person answers in the dashboard, never through the model,
// since an interaction can ask for an MFA code.
function waitingNext(waiting: Waiting, runLink: string | undefined): string {
  const where = runLink ? `on the run's page in the CloudCruise dashboard, ${runLink}` : "on the run's page in the CloudCruise dashboard"
  const ask = waiting.question ? " (waiting.question)" : ""
  return `The run waits on the user and won't move until they answer. Tell the user what it asks${ask} and that they answer it ${where}; don't answer it yourself. Then end your turn. When the user says they've answered, call observe again with the same handle and this after.`
}

// Ends the agent's turn: nothing moves a paused run but a person or the clock.
function pausedNext(holds: Hold[], profile: ServerProfile, workspaceId: string, runLink: string | undefined): string {
  const tell = "The run is paused and won't move until a person lifts the pause. Tell the user why it is held (statusMessage and holds),"
  const end = "then end your turn. If the user asks you to resume it, do so, then call observe again with the same handle and this after."
  if (profile === "openai") {
    const where = runLink ? ` in the CloudCruise dashboard, ${runLink}` : " in the CloudCruise dashboard"
    const window = holds.some((hold) => hold.kind === "run_window") ? " or wait for its run window to open" : ""
    return `${tell} and that they can resume it${where}${window}; ${end}`
  }
  const unpause = (resource: string, id: string | undefined) =>
    `call_write with operation runs.unpause, workspace_id ${workspaceId} and arguments { body: { pause_resource: "${resource}", resource_ids: ["${id}"] } }`
  const offers = holds.map((hold) => {
    if (hold.kind === "run_window") return `to wait for the window, or to run it now with ${unpause("run_window", hold.workflow_id)}`
    if (hold.kind === "workflow") return `to unpause workflow ${hold.workflow_id} with ${unpause("workflow", hold.workflow_id)}`
    return `to unpause the credential with ${unpause("credential", hold.credential_id)}`
  })
  const offer = offers.length
    ? `and offer ${offers.join("; and ")}.`
    : `and offer to find the pause with call_read, operation runs.list_paused, workspace_id ${workspaceId}, and lift it with runs.unpause.`
  return `${tell} ${offer} Don't unpause unless the user asks; ${end}`
}

async function observeTurn(
  api: StrataClient,
  ref: Handle,
  after: string | undefined,
  wait: Wait,
  appUrl: string | undefined
): Promise<CallToolResult> {
  const cursor = after === undefined ? undefined : parseTurnCursor(after)
  let state: TurnState
  try {
    state = await readTurn(api, ref.id, cursor, wait)
  } catch (err) {
    if (isGone(err)) return structured({ conversation_id: ref.id, ...gone(successorOf(err)) })
    return apiFailure(err)
  }
  const now = turnCursor(state)
  const out: Record<string, unknown> = {
    conversation_id: ref.id,
    status: state.phase,
    statusMessage: turnMessage(now, cursor),
    done: state.phase !== "processing",
    after: formatTurnCursor(now)
  }
  // Only the user's dashboard entry moves a question of secrets alone, and observe waits for it.
  const dashboardOnly = waitsOnDashboard(state)
  if (dashboardOnly) out.done = false
  // Left out when the API doesn't send it: before the builder saves, or from an API that predates the field.
  if (typeof state.workflowId === "string" && state.workflowId) out.workflow_id = state.workflowId
  const fields = state.phase === "awaiting-human-input" ? (state.humanInput?.fields ?? []) : []
  const secret = fields.some((f) => f.type === "secret")
  const login = fields.some((f) => f.type === "auth")
  const to = links(appUrl, {
    conversationId: ref.id,
    workflowId: out.workflow_id as string | undefined,
    vault: login
  })
  out.links = to
  if (after !== undefined && !cursor) out.history_reset = true
  if (state.interrupted) {
    out.interrupted = true
    out.statusMessage = `${out.statusMessage} Its last turn was interrupted.`
  }
  if (state.phase === "completed" && state.report) out.report = state.report
  if (state.phase === "awaiting-human-input" && state.humanInput) {
    out.question = {
      prompt: state.humanInput.prompt ?? null,
      // A secret never travels through the model: the user types it into the dashboard.
      fields: fields.map((f) => {
        if (f.type === "secret") return { ...f, enter_in_dashboard: true }
        return typeof f.name === "string" ? { ...f, answer_key: f.name } : f
      })
    }
  }
  let next = NEXT[state.phase] ?? NEXT.idle
  const where = to?.builder ? `on the conversation's dashboard page, ${to.builder}` : "in the CloudCruise dashboard"
  if (dashboardOnly) next = dashboardOnlyNext(where)
  else if (secret) next = `Ask the user to enter each field marked enter_in_dashboard ${where}; don't send it yourself. ${next}`
  if (login && to?.vault) {
    next = `${next} If no vault login matches the site, the user can add one at ${to.vault}.`
  }
  out.next = state.phase === "processing" || state.phase === "ended" || dashboardOnly ? next : `${next} ${ENDING}`
  return structured(out)
}

const ENDING =
  "Or, when you're done, end the conversation: call build with action end and this conversation_id."

/** What every unfinished result says: the agent's turn is the only thing watching. */
const KEEP_OBSERVING =
  "Not finished, and neither you nor the user is notified when it finishes. Call observe again now with the same handle and this after, and keep going until done is true; don't end your turn or say you'll check back."

const dashboardOnlyNext = (where: string) =>
  `The builder waits on a secret the user types ${where}; don't send it yourself. Tell the user to enter each field marked enter_in_dashboard there, then call observe again now with the same handle and this after: it returns once they have, and the builder carries on. Don't end your turn.`

// A phase this server doesn't know gets idle's hint, which holds for any stopped turn.
const NEXT: Record<Phase, string> = {
  processing: `${KEEP_OBSERVING} To stop the turn, call build with action interrupt and this conversation_id.`,
  "awaiting-human-input":
    "The builder needs the user's answer: relay its question to the user and end your turn. When they reply, answer with build (conversation_id and responses, or a message), then observe again.",
  completed: "Send the next message with build.",
  "agent-errored": "Send the next message with build.",
  idle: "Send the next message with build.",
  ended: "This conversation has ended. Start a new one with build."
}

const PHASE: Record<Phase, string> = {
  processing: "working on it",
  "awaiting-human-input": "waiting for an answer to its question",
  completed: "finished the turn",
  "agent-errored": "stopped on an error",
  idle: "idle, waiting for a message",
  ended: "ended"
}

// Cursors carry the phase as a string: one from an older server may name a phase this one doesn't.
function describe(phase: string): string {
  return (PHASE as Record<string, string>)[phase] ?? phase
}

function turnMessage(now: TurnCursor, cursor: TurnCursor | undefined): string {
  const phase = describe(now.phase)
  if (!cursor) return `The builder is ${phase}.`
  if (now.turn !== cursor.turn) return `A new turn started since your last call; the builder is ${phase}.`
  if (now.phase !== cursor.phase) return `Was ${describe(cursor.phase)}, now ${phase}.`
  if (now.question !== cursor.question) return "The builder asked another question."
  return `No change since your last call; the builder is still ${phase}.`
}

// A cleared or restarted conversation doesn't come back; the handle names it alone.
function gone(successor: string | undefined): Record<string, unknown> {
  if (!successor) {
    return {
      status: "ended",
      statusMessage: GONE,
      done: true,
      next: "Start a new conversation with build."
    }
  }
  return {
    status: "ended",
    statusMessage: "This conversation was cleared and continues as a new one.",
    done: true,
    successor_conversation_id: successor,
    next: "To continue, send the next message with build and this successor_conversation_id as conversation_id."
  }
}

// Reads the run until it differs from the cursor or the wait ends. Without a cursor it
// reads once. The signature is the one an API-side wait would take.
function readRun(api: StrataClient, id: string, cursor: Cursor | undefined, wait: Wait): Promise<Run> {
  return waitForChange(
    () => api.get<Run>(`/run/${id}`),
    (run) => !cursor || changed(run, cursor),
    wait
  )
}

// A requeue between two reads shows as the retry count rising, even when both read `start`.
// A wait on a person starting or ending is a change too.
function changed(run: Run, cursor: Cursor): boolean {
  return (
    !!run.finalized_at ||
    retries(run) !== cursor.retries ||
    state(run.status) !== cursor.status ||
    !sameWait(run, cursor)
  )
}

// The wait's kind plus when it started: two successive MFA steps differ by start time.
function waitingKey(run: Run): string | undefined {
  const waiting = run.finalized_at ? undefined : run.waiting_for
  if (!waiting) return undefined
  const started = waiting.since ? Date.parse(waiting.since) : Number.NaN
  return Number.isFinite(started) ? `${waiting.kind}-${started.toString(36)}` : waiting.kind
}

// A cursor without a start time (a wait with no since) compares by kind alone.
function sameWait(run: Run, cursor: Cursor): boolean {
  const key = waitingKey(run)
  if (!key || !cursor.waiting) return key === cursor.waiting
  return cursor.waiting.includes("-") ? key === cursor.waiting : run.waiting_for?.kind === cursor.waiting
}

function statusMessage(run: Run, cursor: Cursor | undefined): string {
  const now = state(run.status)
  const attempt = retries(run) + 1
  if (run.finalized_at) return `Finished: ${now} (attempt ${attempt}).`
  let line: string
  const requeues = cursor ? retries(run) - cursor.retries : 0
  if (!cursor) line = `Currently ${now} (attempt ${attempt}).`
  else if (requeues > 0) {
    line = `Requeued ${requeues === 1 ? "once" : `${requeues} times`} since your last call: the run hit an error it can retry (attempt ${attempt}); now ${now}.`
  } else if (now !== cursor.status) line = `Was ${cursor.status}, now ${now}.`
  else if (cursor.waiting && !waitingKey(run)) line = `The wait on a person ended; now ${now} (attempt ${attempt}).`
  else if (!cursor.waiting && waitingKey(run)) line = `Currently ${now} (attempt ${attempt}).`
  else if (!sameWait(run, cursor)) line = `The earlier wait on a person ended and a new one started; now ${now} (attempt ${attempt}).`
  else line = `No change since your last call; still ${now}.`
  if (now === "failed") line += " It may still be retried."
  return line
}

function parseCursor(after: string): Cursor | undefined {
  const match = CURSOR.exec(after)
  if (!match) return undefined
  return { retries: Number(match[1]), status: match[2], ...(match[3] ? { waiting: match[3] } : {}) }
}

function formatCursor(run: Run): string {
  const key = waitingKey(run)
  return `r${retries(run)}.${state(run.status)}${key ? `.w${key}` : ""}`
}

function retries(run: Run): number {
  return run.session_retries ?? 0
}

function state(status: string): string {
  return status.replace(/^execution\./, "")
}
