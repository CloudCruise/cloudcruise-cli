// A stand-in for the CloudCruise API: serves a fixture spec at /openapi.json and
// canned workflows, runs and builder turns for the operations it tags.
import { readFileSync } from "node:fs"
import { createServer, type IncomingHttpHeaders, type Server } from "node:http"

export const LAUNCH_SPEC = new URL("../../core/test/fixtures/launch.openapi.json", import.meta.url)

/** Bearer tokens the fake accepts, and the API's answer to each one it refuses. */
const REFUSED: Record<string, [number, string]> = {
  expired: [401, "Invalid or expired token"],
  noprivs: [401, "Missing privileges"],
  mfa: [403, "MFA challenge required"]
}
export const GOOD_TOKEN = "good"

// The good token's workspaces, as /me/workspaces lists them. Two, so nothing can
// lean on a user having only one.
export const WORKSPACES = [
  { id: "3b1f8e2a-7c4d-4e9f-a1b2-c3d4e5f6a7b8", name: "Billing", organization_id: "9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b", organization_name: "Acme Health", role: "owner" },
  { id: "5c2e9f3b-8d5e-4fa0-b2c3-d4e5f6a7b8c9", name: "Intake", organization_id: "9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b", organization_name: "Acme Health", role: "member" }
]
export const WORKSPACE = WORKSPACES[0].id

const INVOICE = "6f1d2c3a-0b4e-4c5d-9e8f-1a2b3c4d5e6f"
const PORTAL = "a7b8c9d0-1e2f-4a3b-8c4d-5e6f7a8b9c0d"
const ELIGIBILITY = "0c9b8a7d-6e5f-4d3c-b2a1-f0e9d8c7b6a5"

const WORKFLOWS = [
  { id: INVOICE, name: "Download supplier invoices", description: "Logs into the supplier portal and downloads this month's invoices", folder_path: "Billing/Invoices", version: "2.1.0", updated_at: "2026-11-05T14:02:11Z" },
  { id: PORTAL, name: "Update patient address", description: "Changes a patient's address in the EHR", folder_path: "Intake", version: "1.0.0", updated_at: "2026-11-01T09:30:00Z" },
  { id: ELIGIBILITY, name: "Check insurance eligibility", description: null, folder_path: null, version: "1.2.0", updated_at: "2026-10-28T17:45:52Z" }
]

const VAULT_SUMMARIES = [
  { id: "v-1", permissioned_user_id: "billing-bot", domain: "https://supplier.example.test", user_alias: "Supplier admin", updated_at: "2026-11-01T00:00:00Z" },
  { id: "v-2", permissioned_user_id: "ehr-user", domain: "https://ehr.example.test", user_alias: null, updated_at: "2026-11-02T00:00:00Z" }
]

const RUNS = [
  {
    session_id: "run_8f2c",
    workflow_id: INVOICE,
    status: "execution.success",
    created_at: "2026-11-08T15:10:00Z",
    execution_start: "2026-11-08T15:10:01Z",
    execution_end: "2026-11-08T15:12:41Z",
    finalized_at: "2026-11-08T15:12:41Z",
    finished_at: "2026-11-08T15:12:41Z",
    cumulative_duration: 160,
    session_retries: 0,
    dry_run: false,
    details_expired: false,
    data: { invoices: [{ number: "INV-2041", total: 1820.5 }, { number: "INV-2042", total: 311 }] },
    error: null,
    errors: [],
    video_urls: [{ timestamp: "2026-11-08T15:12:41Z", session_id: "run_8f2c", signed_screen_recording_url: "https://media.example.test/run_8f2c.mp4", signed_screen_recording_url_expires: "2026-11-15T15:12:41Z" }],
    screenshot_urls: [{ screenshot_id: "ss-1", signed_screenshot_url: "https://media.example.test/ss-1.png", node_display_name: "Download", timestamp: "2026-11-08T15:12:30Z", signed_screenshot_url_expires: "2026-11-15T15:12:30Z", error_screenshot: false }],
    file_urls: [{ file_name: "inv-2041.pdf", signed_file_url: "https://files.example.test/inv-2041.pdf", timestamp: "2026-11-08T15:12:35Z", signed_file_url_expires: "2026-11-15T15:12:35Z" }],
    finalized_by: "end_run",
    maintenance_video_urls: [{ signed_screen_recording_url: "https://internal.example.test/clip.mp4" }],
    input_variables: { month: "2026-11", secret_note: "should-not-echo" }
  },
  {
    session_id: "run_7d1a",
    workflow_id: ELIGIBILITY,
    status: "execution.failed",
    created_at: "2026-11-08T13:01:00Z",
    execution_start: "2026-11-08T13:01:02Z",
    execution_end: "2026-11-08T13:02:15Z",
    finalized_at: "2026-11-08T13:02:15Z",
    finished_at: "2026-11-08T13:02:15Z",
    cumulative_duration: 73,
    session_retries: 1,
    dry_run: false,
    details_expired: false,
    data: null,
    error: "Login failed: the portal asked for a one-time code",
    errors: [{ error_id: "err-1", message: "Login failed: the portal asked for a one-time code", error_code: "AUTH_MFA", full_url: "https://payer.example.test/mfa", created_at: "2026-11-08T13:02:14Z" }],
    video_urls: [],
    screenshot_urls: [],
    file_urls: null
  },
  {
    session_id: "run_6b9e",
    workflow_id: PORTAL,
    status: "execution.start",
    created_at: "2026-11-08T15:20:00Z",
    execution_start: "2026-11-08T15:20:01Z",
    execution_end: null,
    finalized_at: null,
    finished_at: null,
    cumulative_duration: 0,
    session_retries: 0,
    dry_run: false,
    details_expired: false,
    data: null,
    error: null,
    errors: [],
    video_urls: [],
    screenshot_urls: [],
    file_urls: null
  },
  {
    session_id: "run_5a3f",
    workflow_id: INVOICE,
    status: "execution.failed",
    created_at: "2026-11-07T10:00:00Z",
    execution_start: "2026-11-07T10:00:01Z",
    execution_end: "2026-11-07T10:03:02Z",
    finalized_at: "2026-11-07T10:03:02Z",
    finished_at: "2026-11-07T10:03:02Z",
    cumulative_duration: 181,
    session_retries: 0,
    dry_run: false,
    details_expired: false,
    data: null,
    error: "Timed out waiting for the invoices table",
    errors: [{ error_id: "err-2", message: "Timed out waiting for the invoices table", error_code: "TIMEOUT", full_url: "https://supplier.example.test/invoices", created_at: "2026-11-07T10:03:01Z" }],
    video_urls: [],
    screenshot_urls: [],
    file_urls: null
  }
]

export interface ApiRequest {
  method: string
  path: string
  headers: IncomingHttpHeaders
  body?: unknown
}

/** One read of a scripted run: what GET /run/{id} returns. */
export interface RunRead {
  /** Answer this read with an error of this status instead. */
  fail?: number
  status?: string
  session_retries?: number
  finalized_at?: string | null
  workflow_id?: string
  waiting_for?: Record<string, unknown> | null
  data?: unknown
  errors?: { message: string; error_code: string | null }[]
}

/** One read of a scripted builder conversation: what GET …/turn-state returns. */
export interface TurnRead {
  phase: string
  turnId?: string | null
  interrupted?: true
  workflowId?: string
  report?: string
  humanInput?: { messageId: string; prompt?: string; fields?: Record<string, unknown>[] }
}

/** The conversation id a builder start returns, and the viewer token that must never reach the model. */
export const STARTED_CONVERSATION = "c0ffee00-1111-4222-8333-444455556666"
export const VIEWER_TOKEN = "dcv-viewer-token-do-not-leak"

export interface FakeApi {
  server: Server
  requests: ApiRequest[]
  /** How many times /openapi.json was fetched. */
  specFetches: number
  /** Scripts a run: each GET /run/{id} returns the next read, then the last one forever. */
  scriptRun(id: string, reads: RunRead[]): void
  /** Scripts a conversation: each GET …/turn-state returns the next read, then the last one forever. */
  scriptTurn(id: string, reads: TurnRead[]): void
  /** Makes a conversation answer 404 CONVERSATION_NOT_FOUND, naming its successor when given. */
  clearConversation(id: string, successor?: string): void
  /** Makes the next message or respond to a conversation fail with this status and code. */
  refuseNext(id: string, status: number, code: string): void
  /** What POST …/message or …/respond answers for a conversation. By default a message opens turn m-new and an answer continues the scripted turn. */
  replyTo(id: string, action: "message" | "respond", body: Record<string, unknown>): void
  /** How long a builder start takes. */
  startDelayMs: number
  /** What GET /runs/paused (runs.list_paused) answers: a body, or a status to fail with. */
  paused: Record<string, unknown> | number
  /** How long GET /runs/paused takes to answer. */
  pausedDelayMs: number
}

export function createFakeApi(spec: unknown = JSON.parse(readFileSync(LAUNCH_SPEC, "utf8"))): FakeApi {
  const scripts = new Map<string, RunRead[]>()
  const turns = new Map<string, TurnRead[]>()
  const cleared = new Map<string, string | undefined>()
  const refusals = new Map<string, [number, string]>()
  const replies = new Map<string, Record<string, unknown>>()
  const api: FakeApi = {
    server: undefined as unknown as Server,
    requests: [],
    specFetches: 0,
    scriptRun: (id, reads) => void scripts.set(id, [...reads]),
    scriptTurn: (id, reads) => void turns.set(id, [...reads]),
    clearConversation: (id, successor) => void cleared.set(id, successor),
    refuseNext: (id, status, code) => void refusals.set(id, [status, code]),
    replyTo: (id, action, body) => void replies.set(`${action} ${id}`, body),
    startDelayMs: 0,
    pausedDelayMs: 0,
    paused: { pausedWorkflows: {}, pausedCredentials: {}, heldRuns: { total: 0, unattributed: 0, workflows: {}, credentials: {} } }
  }
  api.server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://fake")
    const send = (status: number, value?: unknown) => {
      if (value === undefined) return res.writeHead(status).end()
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value))
    }

    if (url.pathname === "/openapi.json") {
      api.specFetches++
      return send(200, spec)
    }

    let raw = ""
    for await (const chunk of req) raw += chunk
    api.requests.push({ method: req.method ?? "GET", path: url.pathname + url.search, headers: req.headers, body: raw ? JSON.parse(raw) : undefined })

    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1]
    if (!token) return send(401, { statusCode: 401, message: "Missing Authorization header" })
    const refused = REFUSED[token]
    if (refused) return send(refused[0], { statusCode: refused[0], message: refused[1] })
    if (token !== GOOD_TOKEN) return send(401, { statusCode: 401, message: "Invalid or expired token" })

    const route = `${req.method} ${url.pathname}`
    let m: RegExpExecArray | null
    // Like the API's auth guard: a named workspace must be one of the user's.
    const workspaceId = req.headers["x-workspace-id"]
    if (workspaceId && !WORKSPACES.some((w) => w.id === workspaceId)) {
      return send(404, {
        statusCode: 404,
        message: `Workspace ${workspaceId} not found or you don't have access`,
        code: "NOT_FOUND"
      })
    }
    if (route === "GET /users/me") return send(200, { userId: "u1", email: "u1@example.test", workspaceId: workspaceId ?? null })
    if (route === "GET /me/workspaces") return send(200, WORKSPACES)
    if ((m = /^GET \/run\/([^/]+)$/.exec(route))) {
      const script = scripts.get(m[1])
      if (script) {
        const { fail, ...read } = (script.length > 1 ? script.shift() : script[0])!
        if (fail) return send(fail, { statusCode: fail, message: "Service unavailable" })
        return send(200, { session_id: m[1], ...read })
      }
      const run = RUNS.find((r) => r.session_id === m![1])
      return run ? send(200, run) : send(404, { statusCode: 404, message: "Run not found" })
    }
    if (!workspaceId) {
      if (route === "GET /runs/paused") return send(403, { statusCode: 403, message: "Workspace ID required" })
      return send(400, { statusCode: 400, message: "Workspace ID is required. Please add it in the request header 'x-workspace-id'." })
    }
    if (route === "GET /runs/paused") {
      if (api.pausedDelayMs) await new Promise((resolve) => setTimeout(resolve, api.pausedDelayMs))
      if (typeof api.paused === "number") return send(api.paused, { statusCode: api.paused, message: "Forbidden" })
      return send(200, api.paused)
    }
    if (route === "GET /vault/summaries") {
      return send(200, VAULT_SUMMARIES)
    }
    if (route === "GET /workflows/folders") {
      const search = url.searchParams.get("search")?.toLowerCase()
      const folderPath = url.searchParams.get("folder_path") ?? ""
      const page = Number(url.searchParams.get("page") ?? 0)
      const pageSize = Number(url.searchParams.get("page_size") ?? 50)
      const matched = WORKFLOWS.filter((w) => {
        if (search) {
          const underFolder = !folderPath || (w.folder_path ?? "").startsWith(folderPath)
          return underFolder && (w.name.toLowerCase().includes(search) || w.id.toLowerCase().includes(search))
        }
        return (w.folder_path ?? "") === folderPath
      })
      return send(200, {
        folderPath,
        folders: search ? [] : folderPath ? [] : [{ name: "Billing", path: "Billing", workflow_count: 1 }],
        allFolderPaths: search ? [] : ["Billing", "Billing/Invoices", "Intake"],
        workflows: matched.slice(page * pageSize, (page + 1) * pageSize),
        workflowTotal: matched.length,
        page,
        pageSize
      })
    }
    if (route === "GET /workflows") {
      const search = url.searchParams.get("search")?.toLowerCase()
      const limit = Number(url.searchParams.get("limit") ?? 100)
      const cursor = url.searchParams.get("cursor")
      let list = WORKFLOWS.filter((w) => !search || w.name.toLowerCase().includes(search))
      if (cursor) {
        const idx = list.findIndex((w) => w.id === cursor)
        list = idx >= 0 ? list.slice(idx + 1) : []
      }
      return send(200, list.slice(0, limit))
    }
    if ((m = /^GET \/workflows\/([^/]+)\/metadata$/.exec(route))) {
      const workflow = WORKFLOWS.find((w) => w.id === m![1])
      if (!workflow) return send(404, { statusCode: 404, message: "Workflow not found" })
      const version = url.searchParams.get("version") ?? workflow.version
      return send(200, {
        input_schema: { type: "object", properties: { month: { type: "string", description: "YYYY-MM" } }, required: ["month"] },
        vault_schema: { supplier: { type: "credential", domain: "https://supplier.example.test" } },
        workspace_id: workspaceId,
        version_id: "11111111-1111-4111-8111-111111111111",
        version,
        branch_id: "22222222-2222-4222-8222-222222222222"
      })
    }
    if ((m = /^GET \/workflows\/([^/]+)$/.exec(route))) {
      const workflow = WORKFLOWS.find((w) => w.id === m![1])
      if (!workflow) return send(404, { statusCode: 404, message: "Workflow not found" })
      return send(200, { ...workflow, input_schema: { type: "object", properties: { month: { type: "string", description: "YYYY-MM" } } }, nodes: [{ id: "n1" }], edges: [{ id: "e1" }], gpu_spoofing: true })
    }
    if (route === "GET /runs") {
      const q = url.searchParams
      const limit = Number(q.get("limit") ?? 100)
      const runs = RUNS.filter((r) => (!q.get("status") || r.status === q.get("status")) && (!q.get("workflow_id") || r.workflow_id === q.get("workflow_id")))
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .slice(0, limit)
        .map(({ data: _data, error: _error, errors: _errors, video_urls: _v, screenshot_urls: _s, file_urls: _f, finalized_by: _fb, maintenance_video_urls: _mv, input_variables: _iv, ...summary }) => summary)
      return send(200, runs)
    }
    if ((m = /^POST \/run\/([^/]+)\/interrupt$/.exec(route))) {
      const run = RUNS.find((r) => r.session_id === m![1])
      if (!run) return send(404, { statusCode: 404, message: "Run not found" })
      return send(200, { success: true, status: "stopping", message: "Run interrupt triggered" })
    }
    if (route === "POST /run") {
      const body = api.requests.at(-1)?.body as { workflow_id?: unknown; run_input_variables?: unknown } | undefined
      if (typeof body?.workflow_id !== "string" || typeof body.run_input_variables !== "object") {
        return send(400, { statusCode: 400, message: ["workflow_id must be a UUID", "run_input_variables must be an object"] })
      }
      if (!WORKFLOWS.some((w) => w.id === body.workflow_id)) return send(404, { statusCode: 404, message: "Workflow not found" })
      // Recorded so runs.get and runs.list find it; it stays queued.
      const session_id = `run_${(RUNS.length + 1).toString(16).padStart(4, "0")}`
      RUNS.push({
        session_id,
        workflow_id: body.workflow_id,
        status: "execution.queued",
        created_at: new Date().toISOString(),
        execution_start: null,
        execution_end: null,
        finalized_at: null,
        finished_at: null,
        cumulative_duration: 0,
        session_retries: 0,
        dry_run: false,
        details_expired: false,
        data: null,
        error: null,
        errors: [],
        video_urls: [],
        screenshot_urls: [],
        file_urls: null
      })
      return send(202, { session_id })
    }
    if (route === "POST /workflow-builder/agent/session" || route === "POST /workflow-builder/agent/session/from-workflow") {
      await new Promise((resolve) => setTimeout(resolve, api.startDelayMs))
      return send(201, {
        conversationId: STARTED_CONVERSATION,
        builderSession: { sessionId: "dcv-1", url: "https://viewer.example.test", authToken: VIEWER_TOKEN },
        workflow: { id: INVOICE, nodes: [], edges: {} }
      })
    }
    if ((m = /^(GET|POST) \/workflow-builder\/agent\/([^/]+)\/(message|respond|turn-state)$/.exec(route))) {
      const [, , id, action] = m
      if (cleared.has(id)) {
        const successor = cleared.get(id)
        return send(404, { statusCode: 404, code: "CONVERSATION_NOT_FOUND", message: "Conversation not found", ...(successor ? { successorConversationId: successor } : {}) })
      }
      const refusal = action !== "turn-state" && refusals.get(id)
      if (refusal) {
        refusals.delete(id)
        return send(refusal[0], { statusCode: refusal[0], code: refusal[1], message: refusal[1] })
      }
      const script = turns.get(id) ?? [{ phase: "idle", turnId: null }]
      const scripted = replies.get(`${action} ${id}`)
      if (action === "message") return send(201, scripted ?? { conversationId: id, messageId: "m-new", turnId: "m-new", accepted: true })
      if (action === "respond") return send(201, scripted ?? { conversationId: id, accepted: true, turnId: script[0].turnId })
      return send(200, { conversationId: id, ...(script.length > 1 ? script.shift() : script[0]) })
    }
    if ((m = /^(?:POST \/workflow-builder\/agent\/([^/]+)\/interrupt|DELETE \/workflow-builder\/agent\/([^/]+))$/.exec(route))) {
      const id = m[1] ?? m[2]
      if (cleared.has(id)) {
        const successor = cleared.get(id)
        return send(404, { statusCode: 404, code: "CONVERSATION_NOT_FOUND", message: "Conversation not found", ...(successor ? { successorConversationId: successor } : {}) })
      }
      return send(m[1] ? 201 : 200, { success: true })
    }
    if ((m = /^POST \/builder\/sessions\/([^/]+)\/messages$/.exec(route))) return send(202)
    if ((m = /^GET \/builder\/sessions\/([^/]+)\/turn$/.exec(route))) {
      return send(200, { state: "waiting_for_user", messages: ["Added a login step. Which credential should it use?"] })
    }
    send(404, { statusCode: 404, message: `Cannot ${req.method} ${url.pathname}` })
  })
  return api
}
