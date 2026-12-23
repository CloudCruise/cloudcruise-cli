import { Command } from "commander"
import { writeFileSync } from "fs"
import { resolveAuth, type ResolvedAuth } from "../core/auth.js"
import { ApiClient } from "../core/api-client.js"
import { outputJson } from "../core/output.js"
import { ExitCode, fail, UsageError } from "../core/exit.js"
import { resolveBranchId } from "../core/workflow-branches.js"
import { addAuthOptions, type AuthOptions } from "../core/auth-options.js"
import { requireJsonObject } from "../core/input.js"

function parseSince(since: string): Date {
  const match = since.match(/^(\d+)(h|d|m)$/)
  if (!match) {
    throw new UsageError(`Invalid --since format: "${since}". Use e.g. 24h, 7d, 30m`)
  }
  const amount = parseInt(match[1])
  const unit = match[2]
  const now = new Date()
  switch (unit) {
    case "h":
      return new Date(now.getTime() - amount * 60 * 60 * 1000)
    case "d":
      return new Date(now.getTime() - amount * 24 * 60 * 60 * 1000)
    case "m":
      return new Date(now.getTime() - amount * 60 * 1000)
    default:
      throw new UsageError(`Unknown time unit: ${unit}`)
  }
}

export function buildRunStartBody(
  workflowId: string,
  inputVariables: Record<string, unknown>,
  opts: {
    debug?: boolean
    dryRun?: boolean
    notifications?: boolean
    version?: string
    branch?: string
  }
): Record<string, unknown> {
  if (opts.version !== undefined && opts.branch !== undefined) {
    throw new UsageError("Pass only one of --version, --branch")
  }
  if (opts.version !== undefined && opts.version.trim() === "") {
    throw new UsageError("--version must not be empty")
  }
  const body: Record<string, unknown> = {
    workflow_id: workflowId,
    run_input_variables: inputVariables
  }
  if (opts.debug) body.debug = true
  if (opts.dryRun) body.dry_run = { enabled: true }
  if (opts.notifications === false) body.notifications = { enabled: false }
  if (opts.version !== undefined) body.workflow_version = opts.version
  if (opts.branch !== undefined) body.workflow_branch_id = opts.branch
  return body
}

export function buildRunNetworkPath(
  sessionId: string,
  opts: { includeNoise?: boolean }
): string {
  const path = `/run/${encodeURIComponent(sessionId)}/network`
  return opts.includeNoise ? `${path}?include_noise=true` : path
}

export function buildRunDecisionPath(sessionId: string): string {
  return `/run/${encodeURIComponent(sessionId)}/decision/respond`
}

export function buildPendingDecisionPath(sessionId: string): string {
  return `/run/${encodeURIComponent(sessionId)}/decision/pending`
}

export function buildDecisionAnswerBody(
  decisionId: string,
  opts: { value?: string[]; text?: string; directive?: string; approve?: boolean }
): Record<string, unknown> {
  if (decisionId.trim() === "") {
    throw new UsageError("--decision-id must not be empty")
  }
  const body: Record<string, unknown> = { decision_id: decisionId }
  if (opts.value && opts.value.length > 0) {
    const values = new Map<string, string>()
    for (const entry of opts.value) {
      const at = entry.indexOf("=")
      if (at < 1) {
        throw new UsageError(`Invalid --value "${entry}". Use <field_id>=<value>`)
      }
      const field = entry.slice(0, at)
      if (values.has(field)) {
        throw new UsageError(`--value ${field} was given more than once`)
      }
      values.set(field, entry.slice(at + 1))
    }
    body.values = Object.fromEntries(values)
  }
  if (opts.text !== undefined) {
    if (opts.text.trim() === "") {
      throw new UsageError("--text must not be empty")
    }
    body.text = opts.text
  }
  if (opts.directive !== undefined) body.directive = opts.directive
  if (opts.approve) {
    if (opts.directive !== undefined) {
      throw new UsageError("--approve cannot be combined with --directive; to reject an approval use --directive fail alone")
    }
    body.approval = "accepted"
  }
  if (!("values" in body) && !("text" in body) && !("directive" in body) && !("approval" in body)) {
    throw new UsageError("Provide at least one of --value, --text, --directive or --approve")
  }
  return body
}

type RunNetworkResponse = {
  session_id: string
  complete: boolean
  omitted_bodies?: number
  events: unknown[]
}

export function summarizeRunNetwork(
  data: RunNetworkResponse,
  file: string
): {
  session_id: string
  complete: boolean
  event_count: number
  omitted_bodies: number
  file: string
} {
  return {
    session_id: data.session_id,
    complete: data.complete,
    event_count: data.events.length,
    omitted_bodies: data.omitted_bodies ?? 0,
    file
  }
}

export function omittedBodiesWarning(data: RunNetworkResponse): string | undefined {
  const omitted = data.omitted_bodies ?? 0
  if (omitted === 0) return undefined
  const subject = omitted === 1 ? "1 body is" : `${omitted} bodies are`
  return `${subject} null: the 100 MB body budget per call was used up.\n`
}

type PauseData = {
  paused_at?: number
  reason?: string
  source?: string
  resumes_at?: number | null
} | null

type HeldRunsEntry = { count: number; session_ids: string[] }

export type PausedResourcesResponse = {
  pausedWorkflows?: Record<string, PauseData>
  pausedCredentials?: Record<string, PauseData>
  heldRuns?: {
    total: number
    unattributed: number
    workflows?: Record<string, HeldRunsEntry>
    credentials?: Record<string, HeldRunsEntry>
  }
}

const WORKFLOW_PAUSE_PREFIX = "dispatcher:pause:workflow:"
const CREDENTIAL_PAUSE_PREFIX = "dispatcher:pause:credential:"

function isoOrNull(ms: number | null | undefined): string | null {
  return typeof ms === "number" ? new Date(ms).toISOString() : null
}

function heldFields(entry: HeldRunsEntry | undefined, held: PausedResourcesResponse["heldRuns"], withRuns: boolean) {
  if (!held) return {}
  return {
    held_runs: entry?.count ?? 0,
    ...(withRuns ? { held_session_ids: entry?.session_ids ?? [] } : {})
  }
}

export function summarizePausedResources(data: PausedResourcesResponse, opts: { runs?: boolean } = {}) {
  const held = data.heldRuns
  const withRuns = opts.runs === true
  const workflows = Object.entries(data.pausedWorkflows ?? {})
    .filter(([key]) => key.startsWith(WORKFLOW_PAUSE_PREFIX))
    .map(([key, pause]) => {
      const [workspaceId, workflowId] = key.slice(WORKFLOW_PAUSE_PREFIX.length).split(":")
      return {
        workflow_id: workflowId,
        workspace_id: workspaceId,
        source: pause?.source ?? null,
        reason: pause?.reason ?? null,
        paused_at: isoOrNull(pause?.paused_at),
        resumes_at: isoOrNull(pause?.resumes_at),
        ...heldFields(held?.workflows?.[key], held, withRuns)
      }
    })
  const credentials = Object.entries(data.pausedCredentials ?? {})
    .filter(([key]) => key.startsWith(CREDENTIAL_PAUSE_PREFIX))
    .map(([key, pause]) => {
      const credentialId = key.slice(CREDENTIAL_PAUSE_PREFIX.length)
      const [workspaceId, permissionedUserId, ...domain] = credentialId.split(":")
      return {
        credential_id: credentialId,
        workspace_id: workspaceId,
        permissioned_user_id: permissionedUserId,
        domain: domain.join(":"),
        reason: pause?.reason ?? null,
        paused_at: isoOrNull(pause?.paused_at),
        ...heldFields(held?.credentials?.[key], held, withRuns)
      }
    })
  if (!held) return { workflows, credentials }
  return {
    held_runs: { total: held.total, unattributed: held.unattributed },
    workflows,
    credentials
  }
}

export function credentialFilter(value: string): string {
  const parts = value.split(":")
  return parts.length >= 3 ? parts[1] : value
}

export function buildUnpauseRequests(opts: {
  workflow?: string[]
  credential?: string[]
  all?: boolean
}): { path: string; body: Record<string, unknown> }[] {
  const workflows = opts.workflow ?? []
  const credentials = opts.credential ?? []
  if (opts.all) {
    if (workflows.length || credentials.length) {
      throw new UsageError("--all unpauses everything; do not combine it with --workflow or --credential")
    }
    return [{ path: "/runs/unpause-all", body: {} }]
  }
  if (!workflows.length && !credentials.length) {
    throw new UsageError("Pass --workflow <id>, --credential <credential_id> or --all")
  }
  for (const id of credentials) {
    const [workspaceId, permissionedUserId, ...domain] = id.split(":")
    if (!workspaceId || !permissionedUserId || !domain.join(":")) {
      throw new UsageError(
        `Invalid --credential "${id}". Use the credential_id from cloudcruise run paused: <workspace_id>:<permissioned_user_id>:<domain>`
      )
    }
  }
  const requests: { path: string; body: Record<string, unknown> }[] = []
  if (workflows.length) {
    requests.push({ path: "/runs/unpause", body: { pause_resource: "workflow", resource_ids: workflows } })
  }
  if (credentials.length) {
    requests.push({ path: "/runs/unpause", body: { pause_resource: "credential", resource_ids: credentials } })
  }
  return requests
}

export const DEFAULT_RUN_WAIT_TIMEOUT_SECONDS = 90
export const DEFAULT_RUN_WAIT_BACKOFF_MS = [1000, 2000, 5000, 10_000] as const
export const MAX_WAIT_TIMER_MS = 2_147_483_647

export type RunWaitSnapshot = {
  session_id?: string
  workflow_id?: string
  status: string
  finalized_at?: string | null
  session_retries?: number | null
  data?: unknown
  errors?: unknown[]
  [key: string]: unknown
}

export type PendingDecisionResponse = {
  decision: Record<string, unknown> | null
  answered_decision_id?: string | null
}

export type LiveViewConnection = {
  url: string
  sessionId: string
  authToken: string
}

export type RunWaitOutcome =
  | { kind: "success"; exitCode: typeof ExitCode.SUCCESS; json: RunWaitSnapshot }
  | { kind: "failed"; exitCode: typeof ExitCode.FAILURE; json: RunWaitSnapshot }
  | { kind: "decision"; exitCode: typeof ExitCode.AWAITING_HUMAN_INPUT; decision: Record<string, unknown> }
  | { kind: "paused"; exitCode: typeof ExitCode.RUN_PAUSED }

function parseNumberSeconds(
  raw: string | undefined,
  flag: string,
  opts: { fallback?: number; allowZero: boolean }
): number | undefined {
  if (raw === undefined) return opts.fallback
  const trimmed = raw.trim()
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
    throw new UsageError(
      `--${flag} must be a ${opts.allowZero ? "non-negative" : "positive"} number`
    )
  }
  const value = Number(trimmed)
  if (!Number.isFinite(value) || value < 0 || (!opts.allowZero && value === 0)) {
    throw new UsageError(
      `--${flag} must be a ${opts.allowZero ? "non-negative" : "positive"} number`
    )
  }
  return value
}

export function parseWaitOptions(opts: {
  timeoutSeconds?: string
  pollSeconds?: string
}): { timeoutMs: number; pollMs: number | undefined } {
  const timeoutSeconds = parseNumberSeconds(opts.timeoutSeconds, "timeout-seconds", {
    fallback: DEFAULT_RUN_WAIT_TIMEOUT_SECONDS,
    allowZero: true
  })!
  const pollSeconds = parseNumberSeconds(opts.pollSeconds, "poll-seconds", {
    allowZero: false
  })
  const timeoutMs = Math.round(timeoutSeconds * 1000)
  if (timeoutMs > MAX_WAIT_TIMER_MS) {
    throw new UsageError(
      `--timeout-seconds must be at most ${Math.floor(MAX_WAIT_TIMER_MS / 1000)} seconds`
    )
  }
  const pollMs = pollSeconds === undefined ? undefined : Math.round(pollSeconds * 1000)
  if (pollMs !== undefined && pollMs > MAX_WAIT_TIMER_MS) {
    throw new UsageError(
      `--poll-seconds must be at most ${Math.floor(MAX_WAIT_TIMER_MS / 1000)} seconds`
    )
  }
  return { timeoutMs, pollMs }
}

export function validateRunStartWaitFlags(opts: {
  wait?: boolean
  timeoutSeconds?: string
  pollSeconds?: string
  liveView?: boolean
}): { timeoutMs: number; pollMs: number | undefined } | undefined {
  if (!opts.wait) {
    if (opts.timeoutSeconds !== undefined || opts.pollSeconds !== undefined || opts.liveView) {
      throw new UsageError("--timeout-seconds, --poll-seconds and --live-view require --wait")
    }
    return undefined
  }
  return parseWaitOptions(opts)
}

export function runDashboardUrl(
  appUrl: string | undefined,
  baseUrl: string,
  sessionId: string
): string | undefined {
  const suffix = `/runs?sessionId=${encodeURIComponent(sessionId)}`
  if (appUrl) {
    let parsed: URL
    try {
      parsed = new URL(appUrl.trim())
    } catch {
      return undefined
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined
    return `${parsed.origin}${suffix}`
  }
  let host: string
  try {
    host = new URL(baseUrl).hostname.toLowerCase()
  } catch {
    return `https://app.cloudcruise.com${suffix}`
  }
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") {
    return undefined
  }
  const appHost = host.includes("staging") ? "staging.cloudcruise.com" : "app.cloudcruise.com"
  return `https://${appHost}${suffix}`
}

const TERMINAL_RUN_STATUSES = new Set([
  "execution.success",
  "execution.failed",
  "execution.stopped"
])

const INACTIVE_RUN_STATUSES = new Set([
  "execution.queued",
  "execution.paused",
  "execution.requeued"
])

export function isRunFinalized(run: RunWaitSnapshot): boolean {
  if ("finalized_at" in run) {
    return Boolean(run.finalized_at)
  }
  return TERMINAL_RUN_STATUSES.has(run.status)
}

export function shouldCheckPendingDecision(run: RunWaitSnapshot): boolean {
  return !isRunFinalized(run) && !INACTIVE_RUN_STATUSES.has(run.status)
}

export function shouldFetchLiveView(run: RunWaitSnapshot): boolean {
  return !isRunFinalized(run) && !INACTIVE_RUN_STATUSES.has(run.status)
}

export function classifyRunWaitState(
  run: RunWaitSnapshot,
  pendingDecision: Record<string, unknown> | null
): RunWaitOutcome | null {
  if (isRunFinalized(run)) {
    return run.status === "execution.success"
      ? { kind: "success", exitCode: ExitCode.SUCCESS, json: run }
      : { kind: "failed", exitCode: ExitCode.FAILURE, json: run }
  }
  if (pendingDecision) {
    return {
      kind: "decision",
      exitCode: ExitCode.AWAITING_HUMAN_INPUT,
      decision: pendingDecision
    }
  }
  if (run.status === "execution.paused") {
    return { kind: "paused", exitCode: ExitCode.RUN_PAUSED }
  }
  return null
}

export function formatRunProgressLine(
  sessionId: string,
  run: RunWaitSnapshot,
  prev: { status: string; retries: number } | undefined,
  dashboardUrl?: string
): string | undefined {
  const retries = run.session_retries ?? 0
  const attempt = retries + 1
  if (!prev) {
    return `run ${sessionId}: ${run.status} (attempt ${attempt})${dashboardUrl ? ` — ${dashboardUrl}` : ""}\n`
  }
  if (retries > prev.retries) {
    return `run ${sessionId}: requeued (attempt ${attempt}, status ${run.status})\n`
  }
  if (run.status !== prev.status) {
    return `run ${sessionId}: ${prev.status} -> ${run.status} (attempt ${attempt})\n`
  }
  return undefined
}

export function matchPausedContext(
  sessionId: string,
  workflowId: string | undefined,
  data: PausedResourcesResponse
): {
  paused: {
    workflows: ReturnType<typeof summarizePausedResources>["workflows"]
    credentials: ReturnType<typeof summarizePausedResources>["credentials"]
  }
  hint: string
} {
  const summary = summarizePausedResources(data, { runs: true })
  const matchesSession = (entry: Record<string, unknown>) =>
    Array.isArray(entry.held_session_ids) && entry.held_session_ids.includes(sessionId)

  let workflows = summary.workflows.filter(matchesSession)
  const credentials = summary.credentials.filter(matchesSession)
  if (!workflows.length && !credentials.length && workflowId) {
    workflows = summary.workflows.filter((w) => w.workflow_id === workflowId)
  }

  const runWindow = workflows.find((w) => w.source === "run_window")
  let hint: string
  if (runWindow) {
    hint = runWindow.resumes_at
      ? `Run is held by the workflow's run window and resumes automatically at ${runWindow.resumes_at}. Unpausing does not lift a run-window hold.`
      : "Run is held by the workflow's run window and resumes when the window opens. Unpausing does not lift a run-window hold."
  } else if (workflows.length || credentials.length) {
    const reasons = [...workflows, ...credentials]
      .map((item) => item.reason)
      .filter((r): r is string => Boolean(r))
    const reasonText = reasons.length ? ` (${reasons.join("; ")})` : ""
    hint = `Run is held by a paused workflow or credential${reasonText}. Report the reason to the user; unpause with \`cloudcruise run unpause\` only when asked.`
  } else {
    hint = "Run is paused. Inspect with `cloudcruise run paused` and unpause with `cloudcruise run unpause` only when asked."
  }

  return { paused: { workflows, credentials }, hint }
}

const PAUSED_ENRICH_CAP_MS = 5000

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener("abort", done, { once: true })
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener("abort", done)
      resolve()
    }
  })

async function waitForRun(
  client: ApiClient,
  auth: ResolvedAuth,
  sessionId: string,
  opts: {
    timeoutMs: number
    pollMs: number | undefined
    liveView?: boolean
    announcedDashboardUrl?: boolean
  }
): Promise<void> {
  const startedAt = Date.now()
  const hasDeadline = opts.timeoutMs > 0
  const deadline = startedAt + opts.timeoutMs
  const dashboardUrl = runDashboardUrl(auth.appUrl, auth.baseUrl, sessionId)
  const encodedSessionId = encodeURIComponent(sessionId)

  const deadlineController = hasDeadline ? new AbortController() : undefined
  const deadlineSignal = deadlineController?.signal
  const deadlineTimer = deadlineController
    ? setTimeout(() => deadlineController.abort(), opts.timeoutMs)
    : undefined

  let prev: { status: string; retries: number } | undefined
  let lastRun: RunWaitSnapshot | undefined
  let liveView: LiveViewConnection | undefined

  const isTimedOut = () => Boolean(deadlineSignal?.aborted || (hasDeadline && Date.now() >= deadline))

  const finishTimeout = () => {
    outputJson({
      session_id: lastRun?.session_id ?? sessionId,
      status: lastRun?.status ?? "unknown",
      attempt: (lastRun?.session_retries ?? 0) + 1,
      timed_out: true,
      elapsed_seconds: Math.round((Date.now() - startedAt) / 1000),
      ...(dashboardUrl ? { dashboard_url: dashboardUrl } : {}),
      ...(liveView ? { live_view: liveView } : {}),
      hint: `Run is still in progress. Re-run \`cloudcruise run wait ${sessionId}\` to keep waiting.`
    })
    process.exitCode = ExitCode.TIMEOUT
  }

  try {
    for (let tick = 0; ; tick++) {
      let run: RunWaitSnapshot
      try {
        run = await client.get<RunWaitSnapshot>(`/run/${encodedSessionId}`, {
          signal: deadlineSignal
        })
      } catch (err: unknown) {
        if (isTimedOut()) {
          finishTimeout()
          return
        }
        throw err
      }
      lastRun = run

      const progressLine = formatRunProgressLine(
        sessionId,
        run,
        prev,
        opts.announcedDashboardUrl ? undefined : dashboardUrl
      )
      if (progressLine) process.stderr.write(progressLine)
      prev = { status: run.status, retries: run.session_retries ?? 0 }

      if (opts.liveView && !liveView && shouldFetchLiveView(run) && !isTimedOut()) {
        try {
          const conn = await client.get<LiveViewConnection>(
            `/live/sessions/${encodedSessionId}/connection`,
            { signal: deadlineSignal }
          )
          if (conn && typeof conn.url === "string" && conn.url) {
            liveView = conn
            process.stderr.write(`live view: ${conn.url} (single-use token)\n`)
          }
        } catch {
          // Browser/DCV session may still be attaching, or the wait deadline elapsed.
        }
      }

      let pendingDecision: Record<string, unknown> | null = null
      if (shouldCheckPendingDecision(run) && !isTimedOut()) {
        try {
          const res = await client.get<PendingDecisionResponse>(
            buildPendingDecisionPath(sessionId),
            { signal: deadlineSignal }
          )
          if (res && res.decision && typeof res.decision === "object") {
            pendingDecision = res.decision
          }
        } catch {
          // Best-effort: older backends, transient errors, or wait deadline must not abort the wait.
        }
      }

      const outcome = classifyRunWaitState(run, pendingDecision)
      if (outcome) {
        if (outcome.kind === "success" || outcome.kind === "failed") {
          outputJson(outcome.json)
          process.exitCode = outcome.exitCode
          return
        }
        if (outcome.kind === "decision") {
          const decisionId =
            typeof outcome.decision.decision_id === "string" && outcome.decision.decision_id
              ? outcome.decision.decision_id
              : undefined
          outputJson({
            session_id: run.session_id ?? sessionId,
            status: run.status,
            attempt: (run.session_retries ?? 0) + 1,
            waiting_for: "decision",
            decision: outcome.decision,
            ...(dashboardUrl ? { dashboard_url: dashboardUrl } : {}),
            ...(liveView ? { live_view: liveView } : {}),
            hint: outcome.decision.approval
              ? `This is a Recovery Approval card. Accept with \`cloudcruise run answer-decision ${sessionId} --decision-id ${decisionId ?? "<decision_id>"} --approve\` or reject with \`--directive fail\`, then run \`cloudcruise run wait ${sessionId}\` again.`
              : decisionId
                ? `Answer with \`cloudcruise run answer-decision ${sessionId} --decision-id ${decisionId} ...\`, then run \`cloudcruise run wait ${sessionId}\` again.`
                : `Answer with \`cloudcruise run answer-decision ${sessionId} --decision-id <decision_id> ...\`, then run \`cloudcruise run wait ${sessionId}\` again.`
          })
          process.exitCode = outcome.exitCode
          return
        }
        if (outcome.kind === "paused") {
          let pausedContext: ReturnType<typeof matchPausedContext> | undefined
          const enrichMs = hasDeadline
            ? Math.min(Math.max(deadline - Date.now(), 0), PAUSED_ENRICH_CAP_MS)
            : PAUSED_ENRICH_CAP_MS
          if (enrichMs > 0) {
            try {
              const pausedData = await client.get<PausedResourcesResponse>("/runs/paused", {
                signal: AbortSignal.timeout(enrichMs)
              })
              pausedContext = matchPausedContext(sessionId, run.workflow_id, pausedData)
            } catch {
              // Best-effort enrichment — still report execution.paused with exit 15.
            }
          }
          outputJson({
            session_id: run.session_id ?? sessionId,
            status: run.status,
            attempt: (run.session_retries ?? 0) + 1,
            ...(dashboardUrl ? { dashboard_url: dashboardUrl } : {}),
            ...(pausedContext ? { paused: pausedContext.paused } : {}),
            hint:
              pausedContext?.hint ??
              "Run is paused. Inspect with `cloudcruise run paused` and unpause with `cloudcruise run unpause` only when asked."
          })
          process.exitCode = outcome.exitCode
          return
        }
      }

      const remaining = deadline - Date.now()
      if (isTimedOut() || remaining <= 0) {
        finishTimeout()
        return
      }

      const delayMs =
        opts.pollMs ??
        DEFAULT_RUN_WAIT_BACKOFF_MS[Math.min(tick, DEFAULT_RUN_WAIT_BACKOFF_MS.length - 1)]
      await sleep(Math.min(delayMs, remaining), deadlineSignal)
      if (isTimedOut()) {
        finishTimeout()
        return
      }
    }
  } finally {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer)
  }
}

export function registerRunCommands(program: Command): void {
  const run = program.command("run").description("Manage runs")

  addAuthOptions(
    run
      .command("start <workflow_id>")
      .description("Start a new run")
      .option("--input <json>", "Input variables as JSON string", "{}")
      .option("--debug", "Enable debug snapshots on every node and record network traffic")
      .option("--dry-run", "Run the workflow but skip final submit/save actions (nodes marked end_here_on_dry_run)")
      .option("--no-notifications", "Suppress workspace run notifications (Slack/email) for this run")
      .option(
        "--version <version>",
        "Run a tagged release: exact (2.1.0) or a semver range (^2.1.0, 2.x); the highest match runs"
      )
      .option("--branch <branch>", "Run the latest version on this branch (name or id)")
      .option("--wait", "Wait for the run to finish, pause, or ask for a decision (same contract as `run wait`)")
      .option(
        "--timeout-seconds <n>",
        `With --wait, give up after this many seconds still running (default ${DEFAULT_RUN_WAIT_TIMEOUT_SECONDS})`
      )
      .option(
        "--poll-seconds <n>",
        "With --wait, fixed seconds between polls (default: 1, 2, 5, then 10s backoff)"
      )
      .option("--live-view", "With --wait, mint a single-use live-view link once the browser starts")
  ).addHelpText("after", `
Returns { session_id } immediately unless --wait is passed.
With --wait, starts the run and blocks using the same exit-code contract as 'cloudcruise run wait <session_id>'.

Without --version or --branch, the head of the default branch runs. The two are
mutually exclusive.

Examples:
  $ cloudcruise run start <workflow_id>
  $ cloudcruise run start <workflow_id> --wait
  $ cloudcruise run start <workflow_id> --wait --timeout-seconds 180 --live-view
  $ cloudcruise run start <workflow_id> --debug
  $ cloudcruise run start <workflow_id> --dry-run
  $ cloudcruise run start <workflow_id> --no-notifications
  $ cloudcruise run start <workflow_id> --version "^2.1.0"
  $ cloudcruise run start <workflow_id> --branch fix-login
  $ cloudcruise run start <workflow_id> --input '{"USER":"f47ac10b-58cc-4372-a567-0e02b2c3d479"}'
`).action(
    async (
      workflowId: string,
      opts: {
        input: string
        debug?: boolean
        dryRun?: boolean
        notifications: boolean
        version?: string
        branch?: string
        wait?: boolean
        timeoutSeconds?: string
        pollSeconds?: string
        liveView?: boolean
      } & AuthOptions
    ) => {
      try {
        let inputVariables: Record<string, unknown>
        try {
          inputVariables = JSON.parse(opts.input)
        } catch {
          throw new UsageError(`Invalid --input JSON: ${opts.input}`)
        }

        buildRunStartBody(workflowId, inputVariables, opts)
        const waitOpts = validateRunStartWaitFlags(opts)

        const auth = await resolveAuth(opts)
        const client = new ApiClient(auth)
        const body = buildRunStartBody(workflowId, inputVariables, {
          ...opts,
          branch:
            opts.branch === undefined
              ? undefined
              : await resolveBranchId(client, workflowId, opts.branch)
        })

        const result = await client.post<{ session_id: string }>("/run", body)
        if (!waitOpts) {
          outputJson(result)
          return
        }
        const dashboardUrl = runDashboardUrl(auth.appUrl, auth.baseUrl, result.session_id)
        process.stderr.write(
          `started run ${result.session_id}${dashboardUrl ? ` — ${dashboardUrl}` : ""}\n`
        )
        await waitForRun(client, auth, result.session_id, {
          ...waitOpts,
          liveView: opts.liveView,
          announcedDashboardUrl: true
        })
      } catch (err: unknown) {
        fail(err)
      }
    }
  )

  addAuthOptions(
    run
      .command("wait <session_id>")
      .description("Wait for a run to finish, pause, or ask for a decision")
      .option(
        "--timeout-seconds <n>",
        `Give up after this many seconds still running (default ${DEFAULT_RUN_WAIT_TIMEOUT_SECONDS}; 0 for one check)`
      )
      .option(
        "--poll-seconds <n>",
        "Fixed seconds between polls (default: 1, 2, 5, then 10s backoff)"
      )
      .option("--live-view", "Mint a single-use live-view link once the browser starts (printed to stderr)")
  ).addHelpText("after", `
Polls GET /run/<session_id> (and GET /run/<session_id>/decision/pending while active)
until the run settles, asks for a decision, pauses, or the timeout elapses.

Progress transitions go to stderr; stdout is always one JSON object.
Branch on the exit code:
  0   execution.success              stdout = final run JSON (data, file_urls, ...)
  1   execution.failed / stopped     stdout = final run JSON (errors, screenshot_urls, ...)
  7   pending Decision Required      stdout = { session_id, waiting_for: "decision", decision, hint }
                                     Answer with 'cloudcruise run answer-decision' (--approve or --directive fail
                                     when decision.approval is set), then re-run 'run wait'
  9   timed out still running        stdout = { session_id, status, attempt, timed_out: true, hint }
                                     Re-run 'cloudcruise run wait <session_id>' to keep waiting
  15  execution.paused               stdout = { session_id, status, paused, hint }
                                     Held by a paused workflow/credential or closed run window
  2   bad --timeout-seconds / --poll-seconds
Other codes are the underlying API error (3 auth, 4 not-found, ...), passed through.

Examples:
  $ cloudcruise run wait sess_abc123
  $ cloudcruise run wait sess_abc123 --timeout-seconds 180
  $ cloudcruise run wait sess_abc123 --live-view
`).action(
    async (
      sessionId: string,
      opts: {
        timeoutSeconds?: string
        pollSeconds?: string
        liveView?: boolean
      } & AuthOptions
    ) => {
      try {
        const waitOpts = parseWaitOptions(opts)
        const auth = await resolveAuth(opts)
        const client = new ApiClient(auth)
        await waitForRun(client, auth, sessionId, {
          ...waitOpts,
          liveView: opts.liveView
        })
      } catch (err: unknown) {
        fail(err)
      }
    }
  )

  addAuthOptions(
    run
      .command("get <session_id>")
      .description("Get run details")
  ).addHelpText("after", `
Examples:
  $ cloudcruise run get sess_abc123
`).action(
    async (
      sessionId: string,
      opts: AuthOptions
    ) => {
      try {
        const auth = await resolveAuth(opts)
        const client = new ApiClient(auth)
        const data = await client.get(`/run/${sessionId}`)
        outputJson(data)
      } catch (err: unknown) {
        fail(err)
      }
    }
  )

  addAuthOptions(
    run
      .command("list")
      .description("List runs")
      .option("--workflow <id>", "Filter by workflow ID")
      .option("--credential <id>", "Filter by vault credential: a permissioned_user_id, or a credential_id from run paused")
      .option("--status <status>", "Filter by status")
      .option("--limit <n>", "Max results", "100")
      .option("--since <duration>", "Time range (e.g. 24h, 7d, 30m)")
  ).addHelpText("after", `
By default, the API returns runs from the last 24 hours.

Examples:
  $ cloudcruise run list
  $ cloudcruise run list --workflow <workflow_id> --status completed --limit 10
  $ cloudcruise run list --workflow <workflow_id> --since 7d
  $ cloudcruise run list --status execution.paused --credential <credential_id> --since 30d
`).action(
    async (opts: {
      workflow?: string
      credential?: string
      status?: string
      limit: string
      since?: string
    } & AuthOptions) => {
      try {
        const auth = await resolveAuth(opts)
        const client = new ApiClient(auth)

        const params = new URLSearchParams()
        if (opts.workflow) params.set("workflow_id", opts.workflow)
        if (opts.credential) params.set("credential_id", credentialFilter(opts.credential))
        if (opts.status) params.set("status", opts.status)
        if (opts.limit) params.set("limit", opts.limit)
        if (opts.since) params.set("start_time", parseSince(opts.since).toISOString())

        const query = params.toString()
        const path = `/runs${query ? `?${query}` : ""}`

        const response = await client.getStream(path)
        const text = await response.text()
        try {
          const data = JSON.parse(text)
          if (Array.isArray(data) && data.length === 0 && !opts.since) {
            process.stderr.write(
              "No runs found in the default 24h window. Try --since 7d.\n"
            )
          }
          outputJson(data)
        } catch {
          process.stdout.write(text + "\n")
        }
      } catch (err: unknown) {
        fail(err)
      }
    }
  )

  addAuthOptions(
    run
      .command("interrupt <session_id>")
      .description("Interrupt a running session")
  ).addHelpText("after", `
Examples:
  $ cloudcruise run interrupt sess_abc123
`).action(
    async (
      sessionId: string,
      opts: AuthOptions
    ) => {
      try {
        const auth = await resolveAuth(opts)
        const client = new ApiClient(auth)
        const data = await client.post(`/run/${sessionId}/interrupt`)
        outputJson(data)
      } catch (err: unknown) {
        fail(err)
      }
    }
  )

  addAuthOptions(
    run
      .command("decision <session_id>")
      .description("Show the decision the recovery agent is waiting on for a run (Decision Required)")
  ).addHelpText("after", `
Prints the pending decision in the shape of the agent.decision_requested webhook: decision_id, answer_by, question, context, fields with their ids and options, free_text, respond_url and, for a Recovery Approval card, approval (action, source, evidence).
When nothing is pending, decision is null; answered_decision_id is set if a decision on this run was already answered.
When a remembered, approved answer is applied automatically, no question is asked, so decision stays null; the webhook sends agent.decision_applied instead.

Examples:
  $ cloudcruise run decision sess_abc123
  $ cloudcruise run decision sess_abc123 | jq -r .decision.decision_id
`).action(async (sessionId: string, opts: AuthOptions) => {
    try {
      const auth = await resolveAuth(opts)
      const client = new ApiClient(auth)
      const data = await client.get(buildPendingDecisionPath(sessionId))
      outputJson(data)
    } catch (err: unknown) {
      fail(err)
    }
  })

  addAuthOptions(
    run
      .command("answer-decision <session_id>")
      .description("Answer a decision the recovery agent asked during a run (Decision Required)")
      .requiredOption("--decision-id <id>", "decision_id from run decision or the agent.decision_requested webhook")
      .option(
        "--value <field=value>",
        "Answer for one field, repeatable; for a choice field the value is the option id",
        (value: string, previous: string[] = []) => [...previous, value]
      )
      .option("--text <text>", "Free-text instruction for the agent")
      .option("--directive <directive>", "requeue, add_error_code or fail")
      .option("--approve", "Accept the proposed recovery on a Recovery Approval card (a decision that carries approval)")
  ).addHelpText("after", `
Send at least one of --value, --text, --directive or --approve. When the decision carries approval, --approve accepts the proposed recovery and --directive fail rejects it. The decision id, the field ids and the option ids come from cloudcruise run decision <session_id> or the agent.decision_requested webhook.
The first accepted answer from the API, Slack or the dashboard resolves the decision; once it is answered, expired or cancelled the API returns 404.

Examples:
  $ cloudcruise run answer-decision sess_abc123 --decision-id dec_1 --value choice=keep
  $ cloudcruise run answer-decision sess_abc123 --decision-id dec_1 --text "Use the most recent record"
  $ cloudcruise run answer-decision sess_abc123 --decision-id dec_1 --directive requeue
  $ cloudcruise run answer-decision sess_abc123 --decision-id dec_1 --approve
`).action(
    async (
      sessionId: string,
      opts: {
        decisionId: string
        value?: string[]
        text?: string
        directive?: string
        approve?: boolean
      } & AuthOptions
    ) => {
      try {
        const body = buildDecisionAnswerBody(opts.decisionId, opts)
        const auth = await resolveAuth(opts)
        const client = new ApiClient(auth)
        const data = await client.post(buildRunDecisionPath(sessionId), body)
        outputJson(data)
      } catch (err: unknown) {
        fail(err)
      }
    }
  )

  addAuthOptions(
    run
      .command("respond <session_id>")
      .description("Submit user interaction data to a run waiting on a USER_INTERACTION node")
      .option("--data <json>", "Interaction data as a JSON object string")
      .option("--file <path>", "Path to a JSON file with the interaction data")
      .option("--stdin", "Read interaction data JSON from stdin")
  ).addHelpText("after", `
The body is a flexible key-value JSON object matching the node's expected_datamodel.
Provide it via exactly one of --data, --file, or --stdin.

Examples:
  $ cloudcruise run respond sess_abc123 --data '{"approval_code":"123456"}'
  $ cloudcruise run respond sess_abc123 --file interaction.json
  $ echo '{"approval_code":"123456"}' | cloudcruise run respond sess_abc123 --stdin
`).action(
    async (
      sessionId: string,
      opts: {
        data?: string
        file?: string
        stdin?: boolean
      } & AuthOptions
    ) => {
      try {
        const body = await requireJsonObject(
          opts,
          "Provide interaction data via --data, --file, or --stdin"
        )

        const auth = await resolveAuth(opts)
        const client = new ApiClient(auth)
        const data = await client.post(`/run/${sessionId}/user_interaction`, body)
        outputJson(data)
      } catch (err: unknown) {
        fail(err)
      }
    }
  )

  addAuthOptions(
    run
      .command("live-view <session_id>")
      .description("Get a fresh live-view connection (viewer URL + one-time auth token) for an active session")
  ).addHelpText("after", `
The returned auth token is single-use. If the viewer link was already opened
(reloaded, or reopened later), it will fail to connect — run this command
again to mint a fresh token/link rather than reusing the old one.

Only works while the session is still active.

Examples:
  $ cloudcruise run live-view sess_abc123
`).action(
    async (
      sessionId: string,
      opts: AuthOptions
    ) => {
      try {
        const auth = await resolveAuth(opts)
        const client = new ApiClient(auth)
        const data = await client.get(`/live/sessions/${sessionId}/connection`)
        outputJson(data)
      } catch (err: unknown) {
        fail(err)
      }
    }
  )

  addAuthOptions(
    run
      .command("errors <workflow_id>")
      .description("Get error analytics for a workflow")
      .option("--since <duration>", "Time range (e.g. 24h, 7d, 30m)", "24h")
      .option("--limit <n>", "Max results", "1000")
  ).addHelpText("after", `
Examples:
  $ cloudcruise run errors <workflow_id>
  $ cloudcruise run errors <workflow_id> --since 7d
  $ cloudcruise run errors <workflow_id> --since 30m --limit 50
`).action(
    async (
      workflowId: string,
      opts: {
        since: string
        limit: string
      } & AuthOptions
    ) => {
      try {
        const auth = await resolveAuth(opts)
        const client = new ApiClient(auth)

        const startTimestamp = parseSince(opts.since).toISOString()
        const endTimestamp = new Date().toISOString()

        const params = new URLSearchParams({
          start_timestamp: startTimestamp,
          end_timestamp: endTimestamp,
          limit: opts.limit
        })

        const data = await client.get(
          `/runs/workflow/${workflowId}/errors?${params}`
        )
        outputJson(data)
      } catch (err: unknown) {
        fail(err)
      }
    }
  )

  addAuthOptions(
    run
      .command("snapshots <session_id> <node_id>")
      .description("Get debug snapshots for a node")
  ).addHelpText("after", `
Examples:
  $ cloudcruise run snapshots sess_abc123 node_abc123
`).action(
    async (
      sessionId: string,
      nodeId: string,
      opts: AuthOptions
    ) => {
      try {
        const auth = await resolveAuth(opts)
        const client = new ApiClient(auth)
        const data = await client.get(
          `/run/${sessionId}/debug-snapshots/${nodeId}`
        )
        outputJson(data)
      } catch (err: unknown) {
        fail(err)
      }
    }
  )

  addAuthOptions(
    run
      .command("network <session_id>")
      .description("Get all recorded network traffic of a run")
      .option("--include-noise", "Include every captured event (preflights, analytics, assets, ...)")
      .option("--output <path>", "Write the traffic JSON to a file instead of stdout")
  ).addHelpText("after", `
Returns { session_id, complete, omitted_bodies, events[] }, oldest first. Each event
has id, retry, timestamp, method, status, url, category, content_type,
request/response headers and bodies, and request/response_truncated. complete is
false until the run ends. Traffic is recorded for --debug runs on workers with
network capture.

One call returns at most 100 MB of bodies. Bodies beyond that are null with
*_truncated set; omitted_bodies counts them, and a warning goes to stderr.

With --output, stdout gets { session_id, complete, event_count, omitted_bodies, file }.

Examples:
  $ cloudcruise run network sess_abc123 | jq '.events[] | {method, status, url}'
  $ cloudcruise run network sess_abc123 --include-noise
  $ cloudcruise run network sess_abc123 --output traffic.json
`).action(
    async (
      sessionId: string,
      opts: { includeNoise?: boolean; output?: string } & AuthOptions
    ) => {
      try {
        const auth = await resolveAuth(opts)
        const client = new ApiClient(auth)
        const data = await client.get<RunNetworkResponse>(
          buildRunNetworkPath(sessionId, opts)
        )
        const warning = omittedBodiesWarning(data)
        if (warning) process.stderr.write(warning)
        if (opts.output) {
          writeFileSync(opts.output, JSON.stringify(data, null, 2) + "\n")
          outputJson(summarizeRunNetwork(data, opts.output))
          return
        }
        outputJson(data)
      } catch (err: unknown) {
        fail(err)
      }
    }
  )

  addAuthOptions(
    run
      .command("paused")
      .description("List paused workflows and credentials, workflows held by a closed run window, and the runs each one holds")
      .option("--runs", "Also list the session IDs of the runs each pause holds (most recently paused first, at most 50 each)")
  ).addHelpText("after", `
A workflow or credential is paused by hand, by an error code with the pause_workflow or pause_credential action, or by a pause setting (for example a retired service or a locked account). Queued runs that use it stay execution.paused until it is unpaused.
Prints { held_runs, workflows, credentials }. Each workflow and credential has held_runs, the number of runs it holds in execution.paused; held_runs.total counts each waiting run once, and held_runs.unattributed counts runs no listed pause holds any more, which the dispatcher releases on its next pass. Each credential has a credential_id to pass to run unpause --credential or run list --credential. A workflow with source run_window is held by its run window and resumes when the window opens; unpausing does not lift it.

Examples:
  $ cloudcruise run paused
  $ cloudcruise run paused --runs
  $ cloudcruise run list --status execution.paused --credential <credential_id> --since 30d
`).action(async (opts: { runs?: boolean } & AuthOptions) => {
    try {
      const auth = await resolveAuth(opts)
      const client = new ApiClient(auth)
      const data = await client.get("/runs/paused")
      outputJson(summarizePausedResources(data as PausedResourcesResponse, { runs: opts.runs }))
    } catch (err: unknown) {
      fail(err)
    }
  })

  addAuthOptions(
    run
      .command("unpause")
      .description("Unpause workflows or credentials so their held runs resume")
      .option(
        "--workflow <id>",
        "Workflow id to unpause, repeatable",
        (value: string, previous: string[] = []) => [...previous, value]
      )
      .option(
        "--credential <credential_id>",
        "credential_id from run paused (<workspace_id>:<permissioned_user_id>:<domain>), repeatable",
        (value: string, previous: string[] = []) => [...previous, value]
      )
      .option("--all", "Unpause every paused workflow and credential in the workspace")
  ).addHelpText("after", `
Calls POST /runs/unpause, once for workflows and once for credentials, or POST /runs/unpause-all with --all. Runs held by the pause resume.

Examples:
  $ cloudcruise run unpause --workflow wf_abc123
  $ cloudcruise run unpause --credential 'ws_1:billing-bot:portal.example.com'
  $ cloudcruise run unpause --all
`).action(async (opts: { workflow?: string[]; credential?: string[]; all?: boolean } & AuthOptions) => {
    try {
      const requests = buildUnpauseRequests(opts)
      const auth = await resolveAuth(opts)
      const client = new ApiClient(auth)
      const results: unknown[] = []
      for (const request of requests) {
        try {
          results.push(await client.post(request.path, request.body))
        } catch (err: unknown) {
          if (results.length) {
            process.stderr.write(
              `Unpaused before the failure: ${JSON.stringify(requests.slice(0, results.length).map((r) => r.body))}\n`
            )
          }
          throw err
        }
      }
      outputJson(results.length === 1 ? results[0] : results)
    } catch (err: unknown) {
      fail(err)
    }
  })
}
