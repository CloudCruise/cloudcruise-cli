import { ApiError } from "./api-client.js"

/**
 * The machine-first exit-code taxonomy shared by every command. A driver keys
 * its control flow on these numbers alone — stderr is for humans/logs.
 *
 * See the "Exit-code taxonomy" contract note for the full mapping.
 */
export const ExitCode = {
  SUCCESS: 0,
  FAILURE: 1,
  BAD_ARGS: 2,
  AUTH: 3,
  SESSION_NOT_FOUND: 4,
  AMBIGUOUS_SESSION: 5,
  SESSION_BUSY: 6,
  AWAITING_HUMAN_INPUT: 7,
  AGENT_ERROR: 8,
  TIMEOUT: 9,
  NO_BROWSER_ATTACHED: 10,
  SKILLS_INCOMPATIBLE: 11,
  USAGE_LIMIT: 12,
  VERSION_CONFLICT: 13,
  MERGE_CONFLICTS: 14,
  RUN_PAUSED: 15
} as const

export type ExitCodeValue = (typeof ExitCode)[keyof typeof ExitCode]

/**
 * A client-side usage error (bad flags, malformed stdin, conflicting options).
 * Maps to exit 2 so it is distinguishable from an unexpected failure (exit 1).
 */
export class UsageError extends Error {
  readonly name = "UsageError"
}

/**
 * A pull request can't merge until its conflicts are answered. Maps to exit 14
 * so a driver can tell "decide on these conflicts" apart from other failures.
 * Carries each conflict's key and summary for the stderr envelope.
 */
export class MergeConflictsError extends Error {
  readonly name = "MergeConflictsError"
  constructor(
    message: string,
    readonly conflicts: { key: string; reason: string; summary: string }[],
    readonly hint: string
  ) {
    super(message)
  }
}

/**
 * A branch moved after the merge preview the caller resolved conflicts
 * against. Maps to exit 13 like the API's own version conflicts: re-read, then
 * decide again.
 */
export class StalePreviewError extends Error {
  readonly name = "StalePreviewError"
  constructor(
    message: string,
    readonly hint: string
  ) {
    super(message)
  }
}

/**
 * More than one live conversation in scope and no explicit `--conversation`.
 * Maps to exit 5. Carries the candidate roster so the handler can print it to
 * stderr.
 */
export class AmbiguousSessionError extends Error {
  readonly name = "AmbiguousSessionError"
  constructor(
    message: string,
    readonly sessions: unknown[] = []
  ) {
    super(message)
  }
}

/**
 * Installed CloudCruise skills are incompatible with this CLI version (a breaking
 * skills/CLI change). Maps to exit 11. Only thrown when the skills gate is set to
 * "refuse" and a gated command runs.
 */
export class SkillsIncompatibleError extends Error {
  readonly name = "SkillsIncompatibleError"
  constructor(
    message: string,
    readonly packs: string[] = []
  ) {
    super(message)
  }
}

/**
 * Map a backend error to an exit code. The machine `code` wins (it disambiguates
 * same-status cases like 409 SESSION_BUSY vs ALREADY_ANSWERED); HTTP status is
 * the fallback for any error the backend has not (yet) given a specific code.
 */
export function exitCodeForApiError(err: ApiError): ExitCodeValue {
  switch (err.code) {
    case "SESSION_BUSY":
      return ExitCode.SESSION_BUSY
    case "ALREADY_ANSWERED":
      return ExitCode.AWAITING_HUMAN_INPUT
    case "CONVERSATION_NOT_FOUND":
      return ExitCode.SESSION_NOT_FOUND
    case "VALIDATION_FAILED":
    case "BAD_REQUEST":
      return ExitCode.BAD_ARGS
    case "UNAUTHENTICATED":
    case "FORBIDDEN":
      return ExitCode.AUTH
    case "TIMEOUT":
      return ExitCode.TIMEOUT
    case "NO_BROWSER_ATTACHED":
      return ExitCode.NO_BROWSER_ATTACHED
    case "USAGE_LIMIT_EXCEEDED":
      return ExitCode.USAGE_LIMIT
    case "WORKFLOW_VERSION_CONFLICT":
      return ExitCode.VERSION_CONFLICT
  }
  switch (err.status) {
    case 400:
    case 422:
      return ExitCode.BAD_ARGS
    case 401:
    case 403:
      return ExitCode.AUTH
    case 402:
      return ExitCode.USAGE_LIMIT
    case 404:
      return ExitCode.SESSION_NOT_FOUND
    case 408:
      return ExitCode.TIMEOUT
    default:
      return ExitCode.FAILURE
  }
}

/**
 * Map an observed conversation status to an exit code (for observe commands like
 * `status`). `processing` only reaches here when a long-poll expired without
 * settling — the driver ticks and re-arms (exit 9).
 */
export function exitCodeForStatus(status: string): ExitCodeValue {
  switch (status) {
    case "completed":
    case "idle":
    case "ended":
      return ExitCode.SUCCESS
    case "awaiting-human-input":
      return ExitCode.AWAITING_HUMAN_INPUT
    case "agent-errored":
      return ExitCode.AGENT_ERROR
    case "processing":
      return ExitCode.TIMEOUT
    default:
      // An unrecognized status means the CLI is out of sync with the backend
      // taxonomy. Don't fail open to SUCCESS (a driver would proceed on a
      // session that isn't actually done); treat it as tick+re-arm (exit 9) so
      // the driver keeps polling — safe for a new transient status (queued/
      // paused) and, for a new terminal one, its own poll cap bails it out.
      return ExitCode.TIMEOUT
  }
}

const VERSION_CONFLICT_HINT =
  "The body's version_id is not the latest version. Re-fetch with `workflows get` (or reuse the JSON your last `workflows update` printed), re-apply your edit and update again, or pass --force to overwrite the latest version."

/**
 * The stderr envelope and exit code for an error, kept separate from `fail` so
 * the mapping can be checked without exiting the process.
 */
export function buildErrorEnvelope(err: unknown): {
  exitCode: ExitCodeValue
  envelope: Record<string, unknown>
} {
  let exitCode: ExitCodeValue = ExitCode.FAILURE
  const envelope: Record<string, unknown> = {}

  if (err instanceof ApiError) {
    exitCode = exitCodeForApiError(err)
    envelope.code = err.code ?? "ERROR"
    envelope.statusCode = err.status
    envelope.message = err.message
    let body: {
      messageId?: string
      reason?: string
      currentUsage?: number
      limit?: number
      latestVersionId?: string
      latestVersion?: string | null
      latestVersionNumber?: number
      latestBranchId?: string | null
      latestCreatedBy?: string | null
      latestCreatedAt?: string
      latestVersionNote?: string | null
      conflicts?: unknown
      errors?: unknown
    } = {}
    try {
      const parsed: unknown = JSON.parse(err.body)
      if (parsed && typeof parsed === "object") body = parsed as typeof body
    } catch {
      // Non-JSON body — nothing more to surface.
    }
    if (body.messageId) envelope.messageId = body.messageId
    if (Array.isArray(body.conflicts)) envelope.conflicts = body.conflicts
    if (Array.isArray(body.errors)) envelope.errors = body.errors
    if (exitCode === ExitCode.USAGE_LIMIT) {
      if (body.reason) envelope.reason = body.reason
      if (typeof body.currentUsage === "number")
        envelope.currentUsage = body.currentUsage
      if (typeof body.limit === "number") envelope.limit = body.limit
    }
    if (exitCode === ExitCode.VERSION_CONFLICT) {
      envelope.latestVersion = {
        id: body.latestVersionId,
        version: body.latestVersion,
        branchId: body.latestBranchId,
        ...(body.latestVersionNumber !== undefined
          ? { number: body.latestVersionNumber }
          : {}),
        createdBy: body.latestCreatedBy,
        createdAt: body.latestCreatedAt,
        note: body.latestVersionNote
      }
      envelope.hint = VERSION_CONFLICT_HINT
    }
    if (err.hint) envelope.hint = err.hint
  } else if (err instanceof MergeConflictsError) {
    exitCode = ExitCode.MERGE_CONFLICTS
    envelope.code = "MERGE_CONFLICTS"
    envelope.message = err.message
    envelope.conflicts = err.conflicts
    envelope.hint = err.hint
  } else if (err instanceof StalePreviewError) {
    exitCode = ExitCode.VERSION_CONFLICT
    envelope.code = "STALE_MERGE_PREVIEW"
    envelope.message = err.message
    envelope.hint = err.hint
  } else if (err instanceof AmbiguousSessionError) {
    exitCode = ExitCode.AMBIGUOUS_SESSION
    envelope.code = "AMBIGUOUS_SESSION"
    envelope.message = err.message
    envelope.sessions = err.sessions
  } else if (err instanceof UsageError) {
    exitCode = ExitCode.BAD_ARGS
    envelope.code = "BAD_ARGS"
    envelope.message = err.message
  } else if (err instanceof SkillsIncompatibleError) {
    exitCode = ExitCode.SKILLS_INCOMPATIBLE
    envelope.code = "SKILLS_INCOMPATIBLE"
    envelope.message = err.message
    envelope.packs = err.packs
  } else {
    envelope.code = "FAILURE"
    envelope.message = err instanceof Error ? err.message : String(err)
  }

  envelope.exitCode = exitCode
  return { exitCode, envelope }
}

/**
 * Terminal error handler for every command. Writes a machine-readable error
 * envelope to stderr (never stdout — stdout stays clean for parsers) and exits
 * with the mapped code.
 */
export function fail(err: unknown): never {
  const { exitCode, envelope } = buildErrorEnvelope(err)
  process.stderr.write(`${JSON.stringify(envelope)}\n`)
  process.exit(exitCode)
}

/**
 * Echo the resolved conversation on stderr so a driver always knows which
 * conversation a command acted on and how it was resolved (stdout stays
 * reserved for the answer). Naming the source lets a driver tell it fell into
 * implicit roster resolution — the case a second live conversation breaks with
 * exit 5.
 */
export function echoSession(
  conversationId: string,
  source?: "flag" | "env" | "roster"
): void {
  process.stderr.write(
    `conversation ${conversationId}${source ? ` (via ${source})` : ""}\n`
  )
}
