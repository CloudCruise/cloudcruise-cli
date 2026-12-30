import { Command } from "commander"
import { exec } from "child_process"
import { writeFileSync } from "fs"
import { resolveAuth } from "../core/auth.js"
import { ApiClient, ApiError } from "../core/api-client.js"
import { outputJson, stripBase64 } from "../core/output.js"
import {
  fail,
  echoSession,
  exitCodeForStatus,
  ExitCode,
  UsageError
} from "../core/exit.js"
import { addAuthOptions, type AuthOptions } from "../core/auth-options.js"
import {
  resolveConversation,
  withAutoFollow,
  withReconcileFields
} from "../core/conversation.js"
import type { RosterEntry } from "../core/conversation.js"
import { enforceNoArgSecrets } from "../core/secret-args.js"
import { readStdin } from "../core/input.js"
import { resolveBranchId, resolveVersionId } from "../core/workflow-branches.js"

/** Options carried by every command that targets an existing conversation. */
type ConversationOptions = AuthOptions & { conversation?: string }

/** Add the --conversation selector to a command. Explicit ids overrule
 * CLOUDCRUISE_CONVERSATION and the implicit workspace-scoped roster lookup. */
function addConversationOption(cmd: Command): Command {
  return cmd.option(
    "--conversation <id>",
    "Target conversation id (overrides CLOUDCRUISE_CONVERSATION and workspace scope)"
  )
}

const BASE = "/workflow-builder/agent"

/** Archive routes. The transcript and workflow snapshot of a conversation live
 * in the conversations bucket, not Redis, so they outlive the live session that
 * `BASE` serves. */
const CONVERSATIONS_BASE = "/workflow-builder/conversations"

/** Loose view of a /turn-state response — `phase` is `string` so an unknown
 * (future) phase is handled, not a type error. */
export interface AwaitTurnState {
  conversationId?: string
  phase: string
  interrupted?: boolean
  report?: string
  humanInput?: unknown
}

/** What `await-turn` should do with one observed state. `null` means the turn
 * hasn't settled — keep polling. Terminal outcomes carry the exit code the
 * caller switches on. Exported so the mapping is unit-tested directly. */
export type AwaitTurnOutcome =
  | { kind: "report"; exitCode: number; report: string }
  | { kind: "json"; exitCode: number; json: unknown }
  | { kind: "fail"; exitCode: number; json?: unknown; message: string }

export function classifyTurnState(state: AwaitTurnState): AwaitTurnOutcome | null {
  switch (state.phase) {
    case "completed": {
      const report = (state.report ?? "").trim()
      if (!report) {
        // A completed turn with no report is a server contract violation, not a
        // clean pass — a driver must not advance on an empty report.
        return {
          kind: "fail",
          exitCode: ExitCode.FAILURE,
          message: "await-turn: turn completed but /turn-state returned no report"
        }
      }
      return { kind: "report", exitCode: ExitCode.SUCCESS, report }
    }
    case "awaiting-human-input":
      return {
        kind: "json",
        exitCode: ExitCode.AWAITING_HUMAN_INPUT,
        json: { phase: state.phase, humanInput: state.humanInput }
      }
    case "agent-errored":
      return { kind: "json", exitCode: ExitCode.AGENT_ERROR, json: state }
    case "idle":
    case "ended":
      // No turn completed. A real "nothing to await" outcome to handle, not a
      // state to proceed past.
      return {
        kind: "fail",
        exitCode: ExitCode.FAILURE,
        json: state,
        message: state.interrupted
          ? "await-turn: the turn was interrupted before it completed"
          : `await-turn: conversation ${state.phase} before a turn completed`
      }
    default:
      // `processing` or an unrecognized future phase: keep polling.
      return null
  }
}

export function editCredentialFields(opts: {
  vaultUserId?: string
  vaultDomain?: string
}): { permissionedUserId?: string; authUrl?: string } {
  if (Boolean(opts.vaultUserId) !== Boolean(opts.vaultDomain)) {
    throw new UsageError(
      "--vault-user-id and --vault-domain must be used together. Pass both to pre-configure login, or omit both to let the builder prompt for credentials."
    )
  }
  const fields: { permissionedUserId?: string; authUrl?: string } = {}
  if (opts.vaultUserId) fields.permissionedUserId = opts.vaultUserId
  if (opts.vaultDomain) fields.authUrl = opts.vaultDomain
  return fields
}

export type RepairOptions = {
  error?: string
  instructions?: string
  input?: string
  useLastBrowserState?: boolean
}

/** Body of a repair start. Without --error the API repairs the error that
 * ended the run. */
export function repairStartBody(
  sessionId: string,
  opts: RepairOptions
): Record<string, unknown> {
  const body: Record<string, unknown> = { sessionId }
  if (opts.error) body.errorId = opts.error
  if (opts.instructions) body.instructions = opts.instructions
  if (opts.input !== undefined) {
    try {
      body.inputVariables = JSON.parse(opts.input)
    } catch (err) {
      throw new UsageError(`Invalid --input JSON: ${(err as Error).message}`)
    }
  }
  if (opts.useLastBrowserState) body.useLastBrowserState = true
  return body
}

export function repairEligibilityPath(sessionId: string, errorId?: string): string {
  const params = new URLSearchParams({ sessionId })
  if (errorId) params.set("errorId", errorId)
  return `${BASE}/session/repair-eligibility?${params}`
}

/** Max length of a version note (mirrors the DB CHECK on
 * workflow_versions.version_note). */
export const MAX_VERSION_NOTE = 2048

/** Build the optional save body from --message. A trimmed, non-empty note
 * becomes { versionNote }; anything empty returns undefined so the backend
 * applies its "Saved from API" default. Over-length rejects client-side. */
export function buildSaveBody(opts: {
  message?: string
}): { versionNote: string } | undefined {
  const note = opts.message?.trim()
  if (!note) return undefined
  if (note.length > MAX_VERSION_NOTE) {
    throw new UsageError(
      `--message is ${note.length} characters; the limit is ${MAX_VERSION_NOTE}.`
    )
  }
  return { versionNote: note }
}

/** Normalize a timestamp to ISO 8601. The backend stores epoch ms; the contract
 * emits ISO strings so timestamps are one type across every command. */
function toIso(value: unknown): unknown {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString()
  }
  return value
}

/** Return a copy with `startedAt` normalized to ISO (if present). */
function normalizeStartedAt(
  obj: Record<string, unknown>
): Record<string, unknown> {
  if (obj.startedAt !== undefined) {
    return { ...obj, startedAt: toIso(obj.startedAt) }
  }
  return obj
}

function openInBrowser(url: string): void {
  const cmd =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "start"
        : "xdg-open"
  exec(`${cmd} ${JSON.stringify(url)}`, () => {
    // Best effort — ignore errors such as headless Linux.
  })
}

function progress(msg: string): void {
  process.stderr.write(`${msg}\n`)
}

/**
 * Build the builder app link for a conversation.
 *
 * When `appUrl` is provided (via --app-url, profile.appUrl, or
 * CLOUDCRUISE_APP_URL) it is used verbatim as the app origin. Otherwise the
 * app host is inferred from the API host (api.* -> app.*, staging-api.* ->
 * staging.*). Localhost has no inferable app host, so it requires an explicit
 * appUrl; any other unrecognized host falls back to prod.
 */
function builderUrl(
  appUrl: string | undefined,
  apiBaseUrl: string,
  conversationId: string
): string {
  if (appUrl) {
    let parsed: URL | null = null
    try {
      parsed = new URL(appUrl.trim())
    } catch {
      parsed = null
    }
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
      throw new UsageError(
        `Invalid app URL "${appUrl}". Include an http(s) scheme, e.g. http://localhost:3000.`
      )
    }
    return `${parsed.origin}/workflows/builder/${conversationId}`
  }

  let hostname: string
  let host: string
  try {
    const parsed = new URL(apiBaseUrl)
    hostname = parsed.hostname
    host = parsed.host
  } catch {
    return `https://app.cloudcruise.com/workflows/builder/${conversationId}`
  }

  if (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname.endsWith(".localhost")
  ) {
    throw new UsageError(
      "Can't infer the builder app URL for a localhost API. Set the app URL via --app-url, CLOUDCRUISE_APP_URL, or the profile's appUrl (e.g. http://localhost:3000)."
    )
  }

  const appHost = host.startsWith("staging-api.")
    ? host.replace(/^staging-api\./, "staging.")
    : host.startsWith("api.")
      ? host.replace(/^api\./, "app.")
      : "app.cloudcruise.com"
  return `https://${appHost}/workflows/builder/${conversationId}`
}

function normalizeUrl(value: string, flagName: string): string {
  const trimmed = value.trim()
  const withScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed)
    ? trimmed
    : `https://${trimmed}`
  try {
    return new URL(withScheme).href
  } catch {
    throw new UsageError(`${flagName}: Invalid URL (${JSON.stringify(value)})`)
  }
}

function parseLimit(limit: string | undefined): number | undefined {
  if (limit === undefined) return undefined
  if (!/^[1-9]\d*$/.test(limit)) {
    throw new UsageError("--limit must be a positive integer")
  }
  const parsed = Number.parseInt(limit, 10)
  if (!Number.isSafeInteger(parsed) || parsed > 1000) {
    throw new UsageError("--limit must be between 1 and 1000")
  }
  return parsed
}

/**
 * --limit for `conversations get`. Two departures from parseLimit, both because
 * this limit never reaches the backend — it windows an array already in memory:
 *
 * 0 is meaningful (read the conversation row, skip the transcript), where
 * `builder messages` forwards its limit and a 0 there falls through to "no
 * limit" — the opposite. And there is no upper bound: parseLimit's ceiling
 * exists to keep a request sane, but nothing is requested here, and a limit
 * past the end of the transcript just means "all of it".
 */
export function parseTranscriptLimit(
  limit: string | undefined
): number | undefined {
  if (limit === undefined) return undefined
  if (!/^\d+$/.test(limit)) {
    throw new UsageError(
      "--limit must be a non-negative integer (0 for metadata only)"
    )
  }
  const parsed = Number.parseInt(limit, 10)
  if (!Number.isSafeInteger(parsed)) {
    throw new UsageError("--limit is too large")
  }
  return parsed
}

function parseOffset(offset: string | undefined): number | undefined {
  if (offset === undefined) return undefined
  if (!/^\d+$/.test(offset)) {
    throw new UsageError("--offset must be a non-negative integer")
  }
  const parsed = Number.parseInt(offset, 10)
  if (!Number.isSafeInteger(parsed)) {
    throw new UsageError("--offset is too large")
  }
  return parsed
}

export type BuilderResponseValue =
  | string
  | number
  | boolean
  | null
  | Record<string, unknown>

/** Parse typed stdin responses while preserving unquoted text as a string. */
export function parseBuilderResponseValue(rawValue: string): BuilderResponseValue {
  try {
    const parsed: unknown = JSON.parse(rawValue)
    if (
      typeof parsed === "number" ||
      typeof parsed === "boolean" ||
      parsed === null ||
      (typeof parsed === "object" && !Array.isArray(parsed))
    ) {
      return parsed as Exclude<BuilderResponseValue, string>
    }
  } catch {
    // Keep plain text and malformed JSON as strings for server-side validation.
  }
  return rawValue
}

/** Reconcile the two ways `conversations get` can name a conversation. The
 * positional id and --conversation mean the same thing, so agreeing is fine and
 * disagreeing is a mistake worth failing on rather than silently picking one. */
export function pickConversationSelector(
  id: string | undefined,
  flag: string | undefined
): string | undefined {
  if (id && flag && id !== flag) {
    throw new UsageError(
      `Conflicting conversation ids: <id> ${id} and --conversation ${flag}. Pass one, or the same value twice.`
    )
  }
  return id ?? flag
}

/**
 * The pointer a whole-chain-dead 404 owes the caller. `builder messages` reads
 * the live turn log, which is gone once a conversation ends (or is cleared with
 * no live successor) — but the bucket transcript normally outlives it, so exit 4
 * on its own hides a still-readable answer. Returns undefined for every error
 * but a gone-conversation 404.
 */
export function archiveFallbackHint(
  err: unknown,
  conversationId: string
): string | undefined {
  if (!(err instanceof ApiError) || err.code !== "CONVERSATION_NOT_FOUND") {
    return undefined
  }
  return (
    `conversation ${conversationId} is no longer live; its archived transcript ` +
    `may still be readable with 'builder conversations get ${conversationId}'\n`
  )
}

export interface ChatTail {
  chat: unknown[]
  total: number
  limit: number | null
  hasMore: boolean
}

/**
 * Take the last `limit` messages, or all of them when no limit is given.
 *
 * Deliberately not a paginator. The archive route accepts no query params, so
 * every call re-signs the S3 URL and re-downloads the whole transcript
 * server-side — walking one in pages would cost a full fetch per page. `--output`
 * plus a local slice is the tool for anything deeper than "show me the end".
 */
export function tailChat(chat: unknown[], limit?: number): ChatTail {
  const total = chat.length
  const kept =
    limit === undefined ? chat : chat.slice(Math.max(0, total - limit))
  return {
    chat: kept,
    total,
    limit: limit ?? null,
    hasMore: kept.length < total
  }
}

/** The archive route's response. Every artifact is optional: the row always
 * exists, the bucket objects may not. */
export interface ConversationArchive {
  conversation?: unknown
  chat?: unknown
  chat_error?: string | null
  workflow_snapshot?: unknown
  workflow_snapshot_error?: string | null
}

/**
 * Drop system-role messages, as the live /messages route does server-side. The
 * archive is the raw message hash, so it also carries the traffic the live route
 * filters: on a measured 304-message transcript, 90 system messages (mostly
 * network_traffic_batch) were 64% of the bytes. Keeping them by default would
 * bury the conversation in page traffic.
 */
function withoutSystemMessages(chat: unknown[]): unknown[] {
  return chat.filter(
    (msg) =>
      !(
        msg !== null &&
        typeof msg === "object" &&
        (msg as { role?: unknown }).role === "system"
      )
  )
}

/**
 * Shape the archive response for a machine reader: the metadata a caller needs
 * to decide what to fetch next comes first, the (potentially enormous) message
 * array last. The snapshot is dropped unless asked for — it duplicates
 * `workflows get` and dwarfs everything else in the payload. Sharing flags
 * (workflow_accessible, can_manage_sharing, can_reshare) are UI concerns and
 * are dropped; --output keeps the unfiltered response.
 *
 * `total` counts the messages after filtering, so it agrees with what `chat`
 * is a tail of. Dropped system messages are reported as `systemMessagesOmitted`
 * rather than silently vanishing.
 */
export function buildArchiveOutput(
  conversationId: string,
  raw: ConversationArchive,
  opts: {
    limit?: number
    snapshot?: boolean
    includeSystem?: boolean
    /** Path --output wrote the unfiltered response to, reported alongside the
     * other metadata rather than trailing the message array. */
    file?: string
  } = {}
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    conversationId,
    conversation: raw.conversation ?? null,
    chat_error: raw.chat_error ?? null
  }
  if (opts.file) out.file = opts.file
  if (raw.workflow_snapshot_error) {
    out.workflow_snapshot_error = raw.workflow_snapshot_error
  }

  let chat: unknown = raw.chat ?? null
  if (Array.isArray(raw.chat)) {
    const kept = opts.includeSystem
      ? raw.chat
      : withoutSystemMessages(raw.chat)
    const omitted = raw.chat.length - kept.length
    if (omitted > 0) out.systemMessagesOmitted = omitted

    const page = tailChat(kept, opts.limit)
    out.total = page.total
    out.limit = page.limit
    out.hasMore = page.hasMore
    chat = page.chat
  }

  if (opts.snapshot) out.workflow_snapshot = raw.workflow_snapshot ?? null
  out.chat = chat
  return out
}

export function registerBuilderCommands(program: Command): void {
  const builder = program
    .command("builder")
    .description("Build and edit workflows with the AI builder agent")

  // ── builder start ──────────────────────────────────────────────
  addAuthOptions(
    builder
      .command("start")
      .description("Start a new builder session")
      .requiredOption("--start-url <url>", "URL to open in the browser")
      .option("--name <name>", "Session name", "Untitled")
      .option("--description <text>", "Session description")
      .option(
        "--vault-user-id <id>",
        "Vault entry's permissioned_user_id to log in with (requires --vault-domain; see `vault list`)"
      )
      .option(
        "--vault-domain <domain>",
        "Vault entry's domain (required with --vault-user-id; must match the domain from `vault list`)"
      )
      .option("--credential <id>", "[Deprecated] Alias for --vault-user-id")
      .option("--auth-url <url>", "[Deprecated] Alias for --vault-domain")
      .option(
        "--proxy <setting>",
        "Proxy setting: country, static, random, off"
      )
      .option("--proxy-value <value>", "Country code or IP address")
      .option("--input-schema <json>", "Input schema as JSON")
      .option("--input <json>", "Example input values as JSON")
      .option("--network", "Enable network traffic capture")
      .option("--open-builder", "Open the builder in the default browser")
  ).action(
    async (
      opts: {
        startUrl: string
        name: string
        description?: string
        vaultUserId?: string
        vaultDomain?: string
        credential?: string
        authUrl?: string
        proxy?: string
        proxyValue?: string
        inputSchema?: string
        input?: string
        network?: boolean
        openBuilder?: boolean
      } & AuthOptions
    ) => {
      try {
        if (opts.vaultUserId && opts.credential) {
          throw new UsageError("--vault-user-id and --credential are aliases; pass only one")
        }
        if (opts.vaultDomain && opts.authUrl) {
          throw new UsageError("--vault-domain and --auth-url are aliases; pass only one")
        }
        if (opts.credential) {
          progress("[deprecated] --credential is deprecated; use --vault-user-id instead.")
        }
        if (opts.authUrl) {
          progress("[deprecated] --auth-url is deprecated; use --vault-domain instead.")
        }

        const vaultUserId = opts.vaultUserId ?? opts.credential
        const vaultDomain = opts.vaultDomain ?? opts.authUrl
        if (Boolean(vaultUserId) !== Boolean(vaultDomain)) {
          throw new UsageError(
            "--vault-user-id and --vault-domain must be used together. Pass both to pre-configure login, or omit both to let the builder prompt for credentials."
          )
        }

        const startUrl = normalizeUrl(opts.startUrl, "--start-url")
        const auth = await resolveAuth(opts)
        const client = new ApiClient(auth)

        const body: Record<string, unknown> = {
          name: opts.name,
          startUrl
        }
        if (opts.description) body.description = opts.description
        if (vaultUserId) body.permissionedUserId = vaultUserId
        // Send the vault domain verbatim. The vault stores it exactly as
        // registered (the `vault` commands do no normalization) and the
        // credential lookup is an exact-string match, so normalizing here
        // (e.g. URL.href appending a trailing slash) would break matching.
        if (vaultDomain) body.authUrl = vaultDomain
        if (opts.proxy) body.proxySetting = opts.proxy
        if (opts.proxyValue) body.proxyValue = opts.proxyValue
        if (opts.inputSchema) body.inputSchema = JSON.parse(opts.inputSchema)
        if (opts.input) body.jsonExample = JSON.parse(opts.input)
        if (opts.network) body.enableNetworkListener = true

        const result = await client.post<{
          conversationId: string
          [k: string]: unknown
        }>(`${BASE}/session`, body)

        echoSession(result.conversationId)
        outputJson(normalizeStartedAt(result))

        if (opts.openBuilder) {
          const url = builderUrl(auth.appUrl, auth.baseUrl, result.conversationId)
          openInBrowser(url)
          progress(`Opened builder in default browser: ${url}`)
        }
      } catch (err: unknown) {
        fail(err)
      }
    }
  )

  // ── builder edit ───────────────────────────────────────────────
  addAuthOptions(
    builder
      .command("edit")
      .description("Edit an existing workflow in the builder")
      .requiredOption("--workflow <id>", "Workflow ID to edit")
      .option("--target-node <id>", "Start from a specific node")
      .option("--input <json>", "Input variables as JSON")
      .option(
        "--use-example-inputs",
        "Pre-fill inputs from the workflow's input_schema and vault_schema examples (server-side)"
      )
      .option(
        "--vault-user-id <id>",
        "Vault entry's permissioned_user_id to log in with (requires --vault-domain; see `vault list`)"
      )
      .option(
        "--vault-domain <domain>",
        "Vault entry's domain (required with --vault-user-id; must match the domain from `vault list`)"
      )
      .option(
        "--use-last-browser-state",
        "Continue from previous browser state"
      )
      .option(
        "--branch <branch>",
        "Edit this branch's latest version (name or id); saves go to this branch"
      )
      .option(
        "--version <version>",
        "Start from this version: exact (2.1.0) or a semver range (^2.1.0)"
      )
      .option("--open-builder", "Open the builder in the default browser")
  ).addHelpText(
    "after",
    `
Without --branch or --version the session edits the default branch's latest
version. Saves go to the session's branch; a protected branch rejects them, so
edit on another branch (\`branches create\`) and open a pull request instead.
--version and --branch are mutually exclusive.

Examples:
  $ cloudcruise builder edit --workflow <workflow_id> --branch fix-login
  $ cloudcruise builder edit --workflow <workflow_id> --version 2.1.0`
  ).action(
    async (
      opts: {
        workflow: string
        branch?: string
        version?: string
        targetNode?: string
        input?: string
        useExampleInputs?: boolean
        vaultUserId?: string
        vaultDomain?: string
        useLastBrowserState?: boolean
        openBuilder?: boolean
      } & AuthOptions
    ) => {
      try {
        const credentialFields = editCredentialFields(opts)
        if (opts.branch !== undefined && opts.version !== undefined) {
          throw new UsageError("Pass only one of --branch, --version")
        }

        const auth = await resolveAuth(opts)
        const client = new ApiClient(auth)

        const body: Record<string, unknown> = {
          workflowId: opts.workflow,
          ...credentialFields
        }
        if (opts.branch !== undefined) {
          body.branchId = await resolveBranchId(client, opts.workflow, opts.branch)
        }
        if (opts.version !== undefined) {
          body.versionId = await resolveVersionId(client, opts.workflow, opts.version)
        }
        if (opts.targetNode) body.targetNodeId = opts.targetNode
        if (opts.input) body.inputVariables = JSON.parse(opts.input)
        if (opts.useExampleInputs) body.useExampleInputs = true
        if (opts.useLastBrowserState) body.useLastBrowserState = true

        const result = await client.post<{
          conversationId: string
          [k: string]: unknown
        }>(`${BASE}/session/from-workflow`, body)

        const { workflow: _omitWorkflow, ...session } = result

        echoSession(result.conversationId)
        outputJson(normalizeStartedAt(session))

        if (opts.openBuilder) {
          const url = builderUrl(auth.appUrl, auth.baseUrl, result.conversationId)
          openInBrowser(url)
          progress(`Opened builder in default browser: ${url}`)
        }
      } catch (err: unknown) {
        fail(err)
      }
    }
  )

  // ── builder repair ─────────────────────────────────────────────
  addAuthOptions(
    builder
      .command("repair <session_id>")
      .description("Start a builder session that repairs a failed run")
      .option(
        "--error <id>",
        "Run error to repair (an error_id from `run get`); defaults to the error that ended the run"
      )
      .option(
        "--instructions <text>",
        "First message to the builder; defaults to the repair request from `builder repair-eligibility`"
      )
      .option("--input <json>", "Input variables as JSON; defaults to the failed run's inputs and credentials")
      .option(
        "--use-last-browser-state",
        "Start the browser with the state saved from the last run"
      )
      .option("--open-builder", "Open the builder in the default browser")
  ).addHelpText(
    "after",
    `
The builder opens at the failing node and starts diagnosing at once: poll
\`builder status\` instead of sending a message first. Saves go to the
workflow's branch; a protected branch needs a pull request.

Examples:
  $ cloudcruise builder repair <session_id>
  $ cloudcruise builder repair <session_id> --error <error_id> --open-builder`
  ).action(
    async (
      sessionId: string,
      opts: RepairOptions & { openBuilder?: boolean } & AuthOptions
    ) => {
      try {
        const auth = await resolveAuth(opts)
        const client = new ApiClient(auth)
        const result = await client.post<{
          conversationId: string
          [k: string]: unknown
        }>(`${BASE}/session/from-failed-run`, repairStartBody(sessionId, opts))

        echoSession(result.conversationId)
        outputJson(result)

        if (opts.openBuilder) {
          const url = builderUrl(auth.appUrl, auth.baseUrl, result.conversationId)
          openInBrowser(url)
          progress(`Opened builder in default browser: ${url}`)
        }
      } catch (err: unknown) {
        fail(err)
      }
    }
  )

  // ── builder repair-eligibility ─────────────────────────────────
  addAuthOptions(
    builder
      .command("repair-eligibility <session_id>")
      .description(
        "Check whether a failed run is still worth repairing: tier (SHOW, WARN, SUPPRESS), reason and default repair request"
      )
      .option(
        "--error <id>",
        "Run error to check (an error_id from `run get`); defaults to the error that ended the run"
      )
  ).action(async (sessionId: string, opts: { error?: string } & AuthOptions) => {
    try {
      const client = new ApiClient(await resolveAuth(opts))
      outputJson(await client.get(repairEligibilityPath(sessionId, opts.error)))
    } catch (err: unknown) {
      fail(err)
    }
  })

  // ── builder send ───────────────────────────────────────────────
  addConversationOption(addAuthOptions(
    builder
      .command("send <message>")
      .description(
        "Send a message to the builder agent (returns immediately)"
      )
  )).addHelpText("after", `
Returns { conversationId, accepted: true } once the agent accepts the message. Poll for the
agent's response with 'cloudcruise builder status'.
`).action(
    async (message: string, opts: ConversationOptions) => {
      try {
        const auth = await resolveAuth(opts)
        const client = new ApiClient(auth)
        const { conversationId, source } = await resolveConversation(
          client,
          opts,
          auth.workspaceId
        )
        echoSession(conversationId, source)

        // POST the message; the server accepts it and runs the agent turn
        // detached, returning immediately. Poll for completion with
        // `builder status`. Wrapped so a cleared conversation auto-follows to
        // its successor (send: the continuation is what you meant).
        const sendTo = async (id: string): Promise<void> => {
          const res = await fetch(`${auth.baseUrl}${BASE}/${id}/message`, {
            method: "POST",
            headers: client.authHeaders({
              "Content-Type": "application/json"
            }),
            body: JSON.stringify({ text: message })
          })
          if (!res.ok) {
            // Surface the coded taxonomy (SESSION_BUSY, CONVERSATION_NOT_FOUND)
            // so the caller maps it to an exit code / auto-follows.
            throw await ApiError.from("POST", `${BASE}/${id}/message`, res)
          }
        }

        const { conversationId: tip, reconciledFrom } = await withAutoFollow(
          client,
          conversationId,
          true,
          auth.workspaceId,
          sendTo
        )
        outputJson({
          conversationId: tip,
          accepted: true,
          ...(reconciledFrom ? { reconciledFrom } : {})
        })
      } catch (err: unknown) {
        fail(err)
      }
    }
  )

  // ── builder status (helpers) ────────────────────────────────────
  // Status taxonomy emitted by GET /:id/status. `terminal` means the current
  // turn has settled and needs no more polling; awaiting input is terminal
  // because progress requires a caller response.
  type BuilderStatus =
    | "processing"
    | "awaiting-human-input"
    | "agent-errored"
    | "completed"
    | "idle"
    | "ended"

  interface StatusResponse {
    conversationId: string
    status: BuilderStatus
    terminal: boolean
    isProcessing: boolean
    workflowId?: string
  }

  interface HumanInputField {
    name: string
    type: string
    description: string
    warning?: string
    default?: string
    options?: string[]
    rowType?: "set" | "remove"
    targetNodeId?: string
    targetParam?: string
    suggestedErrorCodeId?: string
    suggestedCode?: string
    suggestedDescription?: string
    suggestedEnrichedDescription?: string
    currentErrorCodeId?: string
  }

  interface HumanInput {
    messageId: string
    prompt: string
    fields: HumanInputField[]
  }

  interface MessagesResponse {
    messages: Record<string, unknown>[]
    total?: number
    offset?: number
    limit?: number
    tail?: boolean
    hasMore?: boolean
    isProcessing: boolean
  }

  async function fetchMessages(
    client: ApiClient,
    conversationId: string,
    query = ""
  ): Promise<MessagesResponse> {
    const raw = await client.get<MessagesResponse | Record<string, unknown>[]>(
      `${BASE}/${conversationId}/messages${query}`
    )

    if (Array.isArray(raw)) {
      return { messages: raw, isProcessing: false }
    }
    return {
      ...raw,
      messages: Array.isArray(raw.messages) ? raw.messages : [],
      isProcessing: Boolean(raw.isProcessing)
    }
  }

  /**
   * Pull the human-input request details out of the message log. The /status
   * endpoint reports `awaiting-human-input` but not *what* is being asked, so we
   * scan for the most recent interaction.inputs message to surface the
   * messageId and field schema needed by `builder respond`.
   */
  function extractHumanInput(
    messages: Record<string, unknown>[]
  ): HumanInput | null {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]
      const msgStatus = msg.status as string
      const eventType = msg.event_type as string
      if (
        eventType !== "interaction.inputs" &&
        msgStatus !== "waiting_for_input"
      ) {
        continue
      }

      const content = msg.content as Record<string, unknown> | undefined
      const humanInputs =
        (content?.humanInputs as Record<string, unknown>[] | undefined) ?? []
      const humanInput =
        (content?.humanInput as Record<string, unknown> | undefined) ??
        humanInputs[0]
      const messageId = msg.id as string
      const prompt =
        (humanInput?.description as string) ??
        (humanInput?.name as string) ??
        (msg.text as string) ??
        "Input requested"
      const fields: HumanInputField[] = humanInputs.map((input) => {
        const field: HumanInputField = {
          name: input.name as string,
          type: input.type as string,
          description: input.description as string
        }
        if (input.default !== undefined) {
          field.default = input.default as string
        }
        if (input.options) field.options = input.options as string[]
        if (input.warning) field.warning = input.warning as string
        if (input.type === "error") {
          field.rowType = input.rowType as "set" | "remove"
          field.targetNodeId = input.targetNodeId as string
          field.targetParam = input.targetParam as string
          if (input.suggestedErrorCodeId) {
            field.suggestedErrorCodeId = input.suggestedErrorCodeId as string
          }
          if (input.suggestedCode) {
            field.suggestedCode = input.suggestedCode as string
          }
          if (input.suggestedDescription) {
            field.suggestedDescription = input.suggestedDescription as string
          }
          if (input.suggestedEnrichedDescription) {
            field.suggestedEnrichedDescription =
              input.suggestedEnrichedDescription as string
          }
          if (input.currentErrorCodeId) {
            field.currentErrorCodeId = input.currentErrorCodeId as string
          }
        }
        return field
      })
      return { messageId, prompt, fields }
    }
    return null
  }

  /**
   * Canonical status object returned by `status`: the /status taxonomy
   * plus, when awaiting human input, the request details attached as
   * `humanInput`.
   */
  async function fetchStatus(
    client: ApiClient,
    conversationId: string
  ): Promise<StatusResponse & { humanInput?: HumanInput }> {
    const status = await client.get<StatusResponse>(
      `${BASE}/${conversationId}/status`
    )
    if (status.status !== "awaiting-human-input") return status
    try {
      const { messages } = await fetchMessages(client, conversationId)
      const humanInput = extractHumanInput(messages)
      return humanInput ? { ...status, humanInput } : status
    } catch {
      // Best effort — status is still returned without input detail.
      return status
    }
  }

  // ── builder respond ────────────────────────────────────────────
  addConversationOption(addAuthOptions(
    builder
      .command("respond")
      .description("Respond to a human input request from the builder agent")
      .requiredOption("--message-id <id>", "ID of the input request message")
      .option("--value <value>", "Response value (rejected by default; use --value-stdin)")
      .option("--value-stdin", "Read response value from stdin")
      .option("--responses-stdin", "Read JSON object of name-to-value responses from stdin")
  )).addHelpText("after", `
For an error-code suggestion, send a structured response via stdin:
  $ printf '%s' '{"kind":"accept_suggestion"}' | cloudcruise builder respond --message-id <id> --value-stdin

Other error-code responses are {"kind":"existing","error_code_id":"<id>"} and
{"kind":"remove_confirmed"}. Use --responses-stdin when the request has multiple fields.
`).action(
    async (
      opts: {
        messageId: string
        value?: string
        valueStdin?: boolean
        responsesStdin?: boolean
      } & ConversationOptions
    ) => {
      try {
        enforceNoArgSecrets({ "--value": opts.value }, "builder respond")
        const providedCount = [
          opts.value !== undefined,
          Boolean(opts.valueStdin),
          Boolean(opts.responsesStdin)
        ].filter(Boolean).length
        if (providedCount === 0) {
          throw new UsageError("Provide --value, --value-stdin, or --responses-stdin")
        }
        if (providedCount > 1) {
          throw new UsageError("Use only one of --value, --value-stdin, or --responses-stdin")
        }

        const auth = await resolveAuth(opts)
        const client = new ApiClient(auth)
        const { conversationId, source } = await resolveConversation(
          client,
          opts,
          auth.workspaceId
        )
        echoSession(conversationId, source)

        let inputMessages: Record<string, unknown>[] = []
        try {
          const { messages } = await fetchMessages(client, conversationId)
          inputMessages = messages
        } catch {
          // Best effort — response can still be sent.
        }

        const body: Record<string, unknown> = { messageId: opts.messageId }

        if (opts.responsesStdin) {
          const rawResponses = (await readStdin()).trimEnd()
          try {
            body.responses = JSON.parse(rawResponses)
          } catch {
            throw new UsageError("--responses-stdin must contain valid JSON")
          }
          if (
            body.responses === null ||
            Array.isArray(body.responses) ||
            typeof body.responses !== "object"
          ) {
            throw new UsageError("--responses-stdin must contain a JSON object")
          }
        } else {
          const rawValue = opts.valueStdin
            ? (await readStdin()).trimEnd()
            : opts.value as string

          body.value = parseBuilderResponseValue(rawValue)
        }

        const targetMsg = inputMessages.find(
          (message) => (message.id as string) === opts.messageId
        )
        if (targetMsg) {
          const content = targetMsg.content as Record<string, unknown> | undefined
          const humanInputs =
            (content?.humanInputs as Record<string, unknown>[] | undefined) ?? []
          const authInputs = humanInputs.filter((input) => input.type === "auth")

          if (authInputs.length > 0) {
            const responses = body.responses as Record<string, unknown> | undefined
            for (const input of authInputs) {
              const name = input.name as string
              const value =
                responses?.[name] ??
                (humanInputs.length === 1 ? body.value : undefined)
              if (value === undefined) continue

              const isValid =
                typeof value === "object" &&
                value !== null &&
                typeof (value as Record<string, unknown>).permissioned_user_id === "string" &&
                typeof (value as Record<string, unknown>).domain === "string"

              if (!isValid) {
                throw new UsageError(
                  `Auth input "${name}" requires an object with "permissioned_user_id" and "domain" strings. Use --responses-stdin with {"${name}":{"permissioned_user_id":"<user_id>","domain":"<domain>"}}.`
                )
              }
            }
          }
        }

        // Ineligible for auto-follow: the messageId belonged to the dead
        // turn and won't match on the successor. Surface the successor on a
        // gone-conversation 404 instead of silently following.
        const { result } = await withAutoFollow(
          client,
          conversationId,
          false,
          auth.workspaceId,
          (id) => client.post(`${BASE}/${id}/respond`, body)
        )
        outputJson(result)
      } catch (err: unknown) {
        // Maps ALREADY_ANSWERED (lost the human-input race) to its exit code.
        fail(err)
      }
    }
  )

  // ── builder status ─────────────────────────────────────────────
  const statusAction = async (opts: ConversationOptions) => {
    try {
      const auth = await resolveAuth(opts)
      const client = new ApiClient(auth)
      const { conversationId, source } = await resolveConversation(
        client,
        opts,
        auth.workspaceId
      )
      echoSession(conversationId, source)

      // Canonical status object. Auto-follows a cleared conversation to its tip.
      const r = await withAutoFollow(
        client,
        conversationId,
        true,
        auth.workspaceId,
        (id) => fetchStatus(client, id)
      )
      outputJson(withReconcileFields(r.result, r))
      // The exit code IS the observed status: a driver switches on it (7 answer,
      // 8 intervene, 9 tick+re-arm, 0 proceed) without parsing stdout.
      process.exit(exitCodeForStatus(r.result.status))
    } catch (err: unknown) {
      fail(err)
    }
  }

  addConversationOption(addAuthOptions(
    builder.command("status").description("Show current builder conversation status")
  )).addHelpText("after", `
Hits the /status endpoint, which reports the status taxonomy (processing,
awaiting-human-input, agent-errored, completed, idle, ended). When the agent is
awaiting human input, the request/field details for 'builder respond' are
attached.

Polling does not keep a session alive. Sessions end after inactivity; only
send, respond, interrupt, save or a running turn count as activity.

The exit code IS the observed status, so a driver can switch on it without
parsing stdout: 0 proceed (completed/idle/ended), 7 answer (awaiting-human-input),
8 intervene (agent-errored), 9 tick+re-arm (processing). Some status
observations therefore exit non-zero — a nonzero status is the state, not a failure.
`).action(statusAction)

  // Back-compat: `builder poll` was collapsed into `builder status`.
  addConversationOption(addAuthOptions(
    builder
      .command("poll", { hidden: true })
      .description("Deprecated alias for 'builder status'")
  )).action(statusAction)

  // ── builder await-turn ─────────────────────────────────────────
  // Thin poll over the server /turn-state endpoint until the turn settles.
  // The endpoint owns the terminal-state enum and the report/humanInput
  // extraction; this command only maps the phase to an exit code and prints
  // what the phase carries. The exit code is the whole contract — a driver
  // switches on it and never parses stdout to decide.
  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms))

  // Non-negative-integer flag or its default; a bad value is a usage error.
  const parseSeconds = (
    raw: string | undefined,
    flag: string,
    fallback: number
  ): number => {
    if (raw === undefined) return fallback
    if (!/^\d+$/.test(raw)) {
      throw new UsageError(`--${flag} must be a non-negative integer`)
    }
    return parseInt(raw, 10)
  }

  const awaitTurnAction = async (
    opts: ConversationOptions & {
      pollSeconds?: string
      timeoutSeconds?: string
    }
  ): Promise<never> => {
    try {
      const pollMs = parseSeconds(opts.pollSeconds, "poll-seconds", 15) * 1000
      const timeoutMs =
        parseSeconds(opts.timeoutSeconds, "timeout-seconds", 1800) * 1000
      const auth = await resolveAuth(opts)
      const client = new ApiClient(auth)
      const { conversationId, source } = await resolveConversation(
        client,
        opts,
        auth.workspaceId
      )
      echoSession(conversationId, source)

      const deadline = Date.now() + timeoutMs
      for (;;) {
        const state = await withAutoFollow(
          client,
          conversationId,
          true,
          auth.workspaceId,
          (id) => client.get<AwaitTurnState>(`${BASE}/${id}/turn-state`)
        ).then((r) => r.result)

        const outcome = classifyTurnState(state)
        if (outcome) {
          if (outcome.kind === "report") {
            // stdout is ONLY the report — no status/poll noise leaks in.
            process.stdout.write(`${outcome.report}\n`)
          } else if (outcome.kind === "json") {
            outputJson(outcome.json)
          } else {
            if (outcome.json !== undefined) outputJson(outcome.json)
            process.stderr.write(`${outcome.message}\n`)
          }
          process.exit(outcome.exitCode)
        }

        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          process.stderr.write(
            `await-turn: timed out after ${timeoutMs / 1000}s (still processing)\n`
          )
          process.exit(ExitCode.TIMEOUT)
        }
        await sleep(Math.min(pollMs, remaining))
      }
    } catch (err: unknown) {
      fail(err)
    }
  }

  addConversationOption(addAuthOptions(
    builder
      .command("await-turn")
      .description("Block until the current builder turn settles; print its report")
      .option(
        "--poll-seconds <n>",
        "Seconds between /turn-state polls (default 15)"
      )
      .option(
        "--timeout-seconds <n>",
        "Give up after this many seconds still processing (default 1800)"
      )
  )).addHelpText("after", `
Polls /turn-state until the turn is terminal, then maps the phase to an exit
code — the whole contract is the exit code, so a driver never parses stdout:
  0   completed          stdout = the assistant report (plain text)
  7   awaiting-human-input  stdout = { phase, humanInput } (feed 'builder respond')
  8   agent-errored      stdout = the turn-state JSON
  9   timed out still processing (raise --timeout-seconds or re-run)
  1   idle / ended before a turn completed (including an interrupted turn),
      or completed with no report
  2   bad --poll-seconds / --timeout-seconds
Other codes are the underlying API error (3 auth, 4 not-found, …), passed through.
`).action(awaitTurnAction)

  // ── builder open ───────────────────────────────────────────────
  addConversationOption(addAuthOptions(
    builder
      .command("open")
      .description("Open the current builder conversation in the default browser")
  )).action(async (opts: ConversationOptions) => {
      try {
        const auth = await resolveAuth(opts)
        const client = new ApiClient(auth)
        const { conversationId, source } = await resolveConversation(
          client,
          opts,
          auth.workspaceId
        )
        echoSession(conversationId, source)
        const url = builderUrl(auth.appUrl, auth.baseUrl, conversationId)
        openInBrowser(url)
        progress(`Opened builder in default browser: ${url}`)
        outputJson({ conversationId, url })
      } catch (err: unknown) {
        fail(err)
      }
    })

  // ── builder conversations list ──────────────────────────────────
  // The server roster is the single source of truth for which conversations
  // exist and are live; the CLI keeps no local conversation store.
  async function listConversations(opts: AuthOptions): Promise<void> {
    const auth = await resolveAuth(opts)
    const client = new ApiClient(auth)
    const result = await client.get<{ sessions: RosterEntry[] }>(
      `${BASE}/sessions`
    )
    outputJson({
      sessions: result.sessions.map((s) => ({
        ...s,
        startedAt: toIso(s.startedAt)
      }))
    })
  }

  const conversations = builder
    .command("conversations")
    .description("Inspect builder conversations")
  addAuthOptions(
    conversations
      .command("list")
      .description("List live builder conversations for the workspace (newest first)")
  ).action(async (opts: AuthOptions) => {
    try {
      await listConversations(opts)
    } catch (err: unknown) {
      fail(err)
    }
  })

  // ── builder conversations get ───────────────────────────────────
  // The archived counterpart of `builder messages`. `messages` reads the live
  // Redis log and 404s (CONVERSATION_NOT_FOUND) once a conversation is gone;
  // this reads the transcript the backend writes to the conversations bucket on
  // every save, on clear, and on end — so it answers for ended conversations,
  // and for live ones as of their last save.
  addConversationOption(addAuthOptions(
    conversations
      .command("get [id]")
      .description(
        "Get an archived conversation transcript"
      )
      .option(
        "--limit <n>",
        "Print only the last N messages; 0 for metadata only"
      )
      .option("--snapshot", "Include the saved workflow snapshot")
      .option(
        "--include-system",
        "Keep system-role messages (page network traffic, run dispatches)"
      )
      .option("--output <path>", "Write the full response JSON to file")
  )).addHelpText("after", `
Returns { conversationId, conversation, chat_error, total, limit, hasMore, chat }

`).action(
    async (
      id: string | undefined,
      opts: {
        limit?: string
        snapshot?: boolean
        includeSystem?: boolean
        output?: string
      } & ConversationOptions
    ) => {
      try {
        const limit = parseTranscriptLimit(opts.limit)
        const auth = await resolveAuth(opts)
        const client = new ApiClient(auth)
        const { conversationId, source } = await resolveConversation(
          client,
          { conversation: pickConversationSelector(id, opts.conversation) },
          auth.workspaceId
        )
        echoSession(conversationId, source)

        // No auto-follow: a cleared conversation's transcript is archived under
        // the id that was cleared, so following to the chain tip would return
        // the wrong conversation's history.
        const raw = await client.get<ConversationArchive>(
          `${CONVERSATIONS_BASE}/${encodeURIComponent(conversationId)}`
        )

        if (opts.output) {
          writeFileSync(opts.output, JSON.stringify(raw, null, 2) + "\n")
        }

        const out = buildArchiveOutput(conversationId, raw, {
          limit,
          snapshot: opts.snapshot,
          includeSystem: opts.includeSystem,
          file: opts.output
        })
        outputJson(stripBase64(out))
      } catch (err: unknown) {
        fail(err)
      }
    }
  )

  // ── builder screenshot ─────────────────────────────────────────
  addConversationOption(addAuthOptions(
    builder
      .command("screenshot")
      .description("Get a screenshot of the current browser state")
      .option("--output <path>", "Write screenshot image to file")
  )).action(
    async (
      opts: {
        output?: string
      } & ConversationOptions
    ) => {
      try {
        const auth = await resolveAuth(opts)
        const client = new ApiClient(auth)
        const { conversationId, source } = await resolveConversation(
          client,
          opts,
          auth.workspaceId
        )
        echoSession(conversationId, source)

        const r = await withAutoFollow(
          client,
          conversationId,
          true,
          auth.workspaceId,
          (id) =>
            client.get<{ url: string | null; base64: string | null }>(
              `${BASE}/${id}/screenshot`
            )
        )
        const result = r.result

        if (opts.output && result.base64) {
          const raw = result.base64.replace(/^data:image\/[^;]+;base64,/, "")
          writeFileSync(opts.output, Buffer.from(raw, "base64"))
          outputJson({
            conversationId: r.conversationId,
            url: result.url,
            file: opts.output,
            ...(r.reconciledFrom ? { reconciledFrom: r.reconciledFrom } : {})
          })
        } else {
          outputJson(withReconcileFields(result, r))
        }
      } catch (err: unknown) {
        fail(err)
      }
    }
  )

  // ── builder html ───────────────────────────────────────────────
  addConversationOption(addAuthOptions(
    builder
      .command("html")
      .description("Get the HTML of the current page")
      .option("--output <path>", "Write HTML to file")
  )).action(
    async (
      opts: {
        output?: string
      } & ConversationOptions
    ) => {
      try {
        const auth = await resolveAuth(opts)
        const client = new ApiClient(auth)
        const { conversationId, source } = await resolveConversation(
          client,
          opts,
          auth.workspaceId
        )
        echoSession(conversationId, source)

        const r = await withAutoFollow(
          client,
          conversationId,
          true,
          auth.workspaceId,
          (id) =>
            client.get<{ url: string | null; html: string | null }>(
              `${BASE}/${id}/html`
            )
        )
        const result = r.result

        if (opts.output && result.html) {
          writeFileSync(opts.output, result.html)
          outputJson({
            conversationId: r.conversationId,
            url: result.url,
            file: opts.output,
            ...(r.reconciledFrom ? { reconciledFrom: r.reconciledFrom } : {})
          })
        } else {
          outputJson(withReconcileFields(result, r))
        }
      } catch (err: unknown) {
        fail(err)
      }
    }
  )

  // ── builder workflow ───────────────────────────────────────────
  addConversationOption(addAuthOptions(
    builder
      .command("workflow")
      .description("Get the current workflow definition")
  )).action(async (opts: ConversationOptions) => {
    try {
      const auth = await resolveAuth(opts)
      const client = new ApiClient(auth)
      const { conversationId, source } = await resolveConversation(
        client,
        opts,
        auth.workspaceId
      )
      echoSession(conversationId, source)

      const r = await withAutoFollow(
        client,
        conversationId,
        true,
        auth.workspaceId,
        (id) => client.get<Record<string, unknown>>(`${BASE}/${id}/workflow`)
      )
      outputJson(withReconcileFields(r.result, r))
    } catch (err: unknown) {
      fail(err)
    }
  })

  // ── builder messages ───────────────────────────────────────────
  addConversationOption(addAuthOptions(
    builder
      .command("messages")
      .description("Get conversation messages")
      .option("--limit <n>", "Max messages to return")
      .option("--offset <n>", "Skip N messages (from the end unless --no-tail)")
      .option(
        "--no-tail",
        "Page from the start of the conversation instead of the end"
      )
  )).addHelpText("after", `
Returns a pagination envelope: { messages, total, offset, limit, tail, hasMore,
isProcessing }. By default offset counts from the newest message (tail); pass
--no-tail to make offset count from the oldest.
`).action(
    async (
      opts: {
        limit?: string
        offset?: string
        tail: boolean
      } & ConversationOptions
    ) => {
      try {
        const limit = parseLimit(opts.limit)
        const offset = parseOffset(opts.offset)
        const auth = await resolveAuth(opts)
        const client = new ApiClient(auth)
        const { conversationId, source } = await resolveConversation(
          client,
          opts,
          auth.workspaceId
        )
        echoSession(conversationId, source)

        const params = new URLSearchParams()
        if (limit !== undefined) params.set("limit", String(limit))
        if (offset !== undefined) params.set("offset", String(offset))
        // Only send `tail` when the caller cares (an offset is in play or they
        // explicitly asked to page from the start); otherwise use the backend
        // default (tail=true).
        if (offset !== undefined || opts.tail === false) {
          params.set("tail", String(opts.tail))
        }

        const query = params.toString() ? `?${params.toString()}` : ""
        // A dead conversation with no successor re-throws here; point at the
        // archive before the 404 becomes a bare exit 4.
        let r
        try {
          r = await withAutoFollow(
            client,
            conversationId,
            true,
            auth.workspaceId,
            (id) =>
              client.get<Record<string, unknown>>(
                `${BASE}/${id}/messages${query}`
              )
          )
        } catch (err: unknown) {
          const hint = archiveFallbackHint(err, conversationId)
          if (hint) process.stderr.write(hint)
          throw err
        }
        const stripped = stripBase64(r.result) as object
        outputJson(withReconcileFields(stripped, r))
      } catch (err: unknown) {
        fail(err)
      }
    }
  )

  // ── builder save ───────────────────────────────────────────────
  addConversationOption(addAuthOptions(
    builder
      .command("save")
      .description("Save the workflow to the database")
      .option(
        "-m, --message <string>",
        `Version note for this save (max ${MAX_VERSION_NOTE} chars); defaults server-side to "Saved from API"`
      )
  )).action(async (opts: ConversationOptions & { message?: string }) => {
    try {
      const auth = await resolveAuth(opts)
      const client = new ApiClient(auth)
      const body = buildSaveBody(opts)
      const { conversationId, source } = await resolveConversation(
        client,
        opts,
        auth.workspaceId
      )
      echoSession(conversationId, source)

      // Eligible: the successor reuses the same workflowId, so save builds the
      // same workflow.
      const r = await withAutoFollow(
        client,
        conversationId,
        true,
        auth.workspaceId,
        (id) => client.post<Record<string, unknown>>(`${BASE}/${id}/save`, body)
      )
      outputJson(withReconcileFields(r.result, r))
    } catch (err: unknown) {
      fail(err)
    }
  })

  // ── builder interrupt ──────────────────────────────────────────
  addConversationOption(addAuthOptions(
    builder
      .command("interrupt")
      .description("Interrupt the builder agent's current processing")
  )).action(async (opts: ConversationOptions) => {
    try {
      const auth = await resolveAuth(opts)
      const client = new ApiClient(auth)
      const { conversationId, source } = await resolveConversation(
        client,
        opts,
        auth.workspaceId
      )
      echoSession(conversationId, source)

      // Ineligible: following would interrupt an unrelated turn on the
      // successor. Surface the successor on a gone-conversation 404 instead.
      const { result } = await withAutoFollow(
        client,
        conversationId,
        false,
        auth.workspaceId,
        (id) => client.post(`${BASE}/${id}/interrupt`)
      )
      outputJson(result)
    } catch (err: unknown) {
      fail(err)
    }
  })

  // ── builder end ────────────────────────────────────────────────
  addConversationOption(addAuthOptions(
    builder
      .command("end")
      .description("End the builder conversation and clean up")
  )).action(async (opts: ConversationOptions) => {
    try {
      const auth = await resolveAuth(opts)
      const client = new ApiClient(auth)
      const { conversationId, source } = await resolveConversation(
        client,
        opts,
        auth.workspaceId
      )
      echoSession(conversationId, source)

      // Hard no on auto-follow: following `end` to the tip would destroy the
      // live successor — the opposite of intent. Surface the successor on a
      // gone-conversation 404 and never act.
      const { result } = await withAutoFollow(
        client,
        conversationId,
        false,
        auth.workspaceId,
        (id) => client.delete(`${BASE}/${id}`)
      )
      outputJson(result)
    } catch (err: unknown) {
      fail(err)
    }
  })
}
