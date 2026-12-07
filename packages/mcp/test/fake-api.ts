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
  { id: INVOICE, name: "Download supplier invoices", description: "Logs into the supplier portal and downloads this month's invoices", updated_at: "2026-11-05T14:02:11Z" },
  { id: PORTAL, name: "Update patient address", description: "Changes a patient's address in the EHR", updated_at: "2026-11-01T09:30:00Z" },
  { id: ELIGIBILITY, name: "Check insurance eligibility", description: null, updated_at: "2026-10-28T17:45:52Z" }
]

const RUNS = [
  { session_id: "run_8f2c", workflow_id: INVOICE, status: "execution.success", created_at: "2026-11-08T15:10:00Z", finished_at: "2026-11-08T15:12:41Z", data: { invoices: [{ number: "INV-2041", total: 1820.5 }, { number: "INV-2042", total: 311 }] }, error: null },
  { session_id: "run_7d1a", workflow_id: ELIGIBILITY, status: "execution.failed", created_at: "2026-11-08T13:01:00Z", finished_at: "2026-11-08T13:02:15Z", data: null, error: "Login failed: the portal asked for a one-time code" },
  { session_id: "run_6b9e", workflow_id: PORTAL, status: "execution.start", created_at: "2026-11-08T15:20:00Z", finished_at: null, data: null, error: null },
  { session_id: "run_5a3f", workflow_id: INVOICE, status: "execution.failed", created_at: "2026-11-07T10:00:00Z", finished_at: "2026-11-07T10:03:02Z", data: null, error: "Timed out waiting for the invoices table" }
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
  pending_decision?: Record<string, unknown> | null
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
  /** Scripts legacy GET /run/{id}/decision/pending responses for a run; `{ stall: true }` holds the connection open until aborted. */
  scriptPendingDecision(
    id: string,
    reads: ({ decision: Record<string, unknown> | null; answered_decision_id?: string | null } | { stall: true })[]
  ): void
  /** Makes the next POST /run/{id}/decision/respond fail with this status and message. */
  refuseDecisionRespond(id: string, status: number, message: string, code?: string): void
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
}

export function createFakeApi(spec: unknown = JSON.parse(readFileSync(LAUNCH_SPEC, "utf8"))): FakeApi {
  const scripts = new Map<string, RunRead[]>()
  const pendingDecisions = new Map<
    string,
    ({ decision: Record<string, unknown> | null; answered_decision_id?: string | null } | { stall: true })[]
  >()
  const decisionRefusals = new Map<string, { status: number; message: string; code?: string }>()
  const turns = new Map<string, TurnRead[]>()
  const cleared = new Map<string, string | undefined>()
  const refusals = new Map<string, [number, string]>()
  const replies = new Map<string, Record<string, unknown>>()
  const api: FakeApi = {
    server: undefined as unknown as Server,
    requests: [],
    specFetches: 0,
    scriptRun: (id, reads) => void scripts.set(id, [...reads]),
    scriptPendingDecision: (id, reads) => void pendingDecisions.set(id, [...reads]),
    refuseDecisionRespond: (id, status, message, code) => void decisionRefusals.set(id, { status, message, code }),
    scriptTurn: (id, reads) => void turns.set(id, [...reads]),
    clearConversation: (id, successor) => void cleared.set(id, successor),
    refuseNext: (id, status, code) => void refusals.set(id, [status, code]),
    replyTo: (id, action, body) => void replies.set(`${action} ${id}`, body),
    startDelayMs: 0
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
    if (!workspaceId) {
      return send(400, { statusCode: 400, message: "Workspace ID is required. Please add it in the request header 'x-workspace-id'." })
    }
    if (route === "GET /workflows") {
      const search = url.searchParams.get("search")?.toLowerCase()
      return send(200, WORKFLOWS.filter((w) => !search || w.name.toLowerCase().includes(search)))
    }
    if ((m = /^GET \/workflows\/([^/]+)$/.exec(route))) {
      const workflow = WORKFLOWS.find((w) => w.id === m![1])
      if (!workflow) return send(404, { statusCode: 404, message: "Workflow not found" })
      return send(200, { ...workflow, input_schema: { type: "object", properties: { month: { type: "string", description: "YYYY-MM" } } }, nodes: [], edges: [] })
    }
    if (route === "GET /runs") {
      const q = url.searchParams
      const limit = Number(q.get("limit") ?? 100)
      const runs = RUNS.filter((r) => (!q.get("status") || r.status === q.get("status")) && (!q.get("workflow_id") || r.workflow_id === q.get("workflow_id")))
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .slice(0, limit)
        .map(({ data: _data, error: _error, ...summary }) => summary)
      return send(200, runs)
    }
    if ((m = /^GET \/run\/([^/]+)\/decision\/pending$/.exec(route))) {
      const script = pendingDecisions.get(m[1])
      if (script) {
        const next = (script.length > 1 ? script.shift() : script[0])!
        if ("stall" in next) return
        return send(200, { decision: next.decision, answered_decision_id: next.answered_decision_id ?? null })
      }
      return send(404, { statusCode: 404, message: `Cannot GET /run/${m[1]}/decision/pending` })
    }
    if ((m = /^POST \/run\/([^/]+)\/decision\/respond$/.exec(route))) {
      const refusal = decisionRefusals.get(m[1])
      if (refusal) {
        decisionRefusals.delete(m[1])
        return send(refusal.status, {
          statusCode: refusal.status,
          message: refusal.message,
          ...(refusal.code ? { code: refusal.code } : {})
        })
      }
      const body = api.requests.at(-1)?.body as { decision_id?: unknown } | undefined
      if (typeof body?.decision_id !== "string" || !body.decision_id) {
        return send(400, { statusCode: 400, message: "decision_id is required" })
      }
      return send(200, { status: "accepted", decision_id: body.decision_id })
    }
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
    if (route === "POST /run") {
      const body = api.requests.at(-1)?.body as { workflow_id?: unknown; run_input_variables?: unknown } | undefined
      if (typeof body?.workflow_id !== "string" || typeof body.run_input_variables !== "object") {
        return send(400, { statusCode: 400, message: ["workflow_id must be a UUID", "run_input_variables must be an object"] })
      }
      if (!WORKFLOWS.some((w) => w.id === body.workflow_id)) return send(404, { statusCode: 404, message: "Workflow not found" })
      // Recorded so runs.get and runs.list find it; it stays queued.
      const session_id = `run_${(RUNS.length + 1).toString(16).padStart(4, "0")}`
      RUNS.push({ session_id, workflow_id: body.workflow_id, status: "execution.queued", created_at: new Date().toISOString(), finished_at: null, data: null, error: null })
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
    if ((m = /^POST \/builder\/sessions\/([^/]+)\/messages$/.exec(route))) return send(202)
    if ((m = /^GET \/builder\/sessions\/([^/]+)\/turn$/.exec(route))) {
      return send(200, { state: "waiting_for_user", messages: ["Added a login step. Which credential should it use?"] })
    }
    send(404, { statusCode: 404, message: `Cannot ${req.method} ${url.pathname}` })
  })
  return api
}
