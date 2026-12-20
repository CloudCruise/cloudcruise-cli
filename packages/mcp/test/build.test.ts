import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { loadConfig, type Config } from "../dist/config.js"
import { createHttpServer, type McpHttpServer } from "../dist/http.js"
import { createFakeApi, STARTED_CONVERSATION, VIEWER_TOKEN, WORKSPACE, type FakeApi } from "./fake-api.ts"

const INVOICE = "6f1d2c3a-0b4e-4c5d-9e8f-1a2b3c4d5e6f"
const SUCCESSOR = "d4e5f6a7-b8c9-4d0e-8f1a-2b3c4d5e6f70"
const TURN_A = "7a1b2c3d-0000-4000-8000-00000000000a"
const TURN_B = "7a1b2c3d-0000-4000-8000-00000000000b"
// Reads every 20 ms, waits at most 400 ms; progress every 40 ms.
const HOOKS = { observeTiming: { delaysMs: [20], capMs: () => 400 }, buildTiming: { progressMs: 40 } }

let api: FakeApi
let mcp: McpHttpServer
let mcpUrl: string
let conversations = 0

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return `http://localhost:${(server.address() as AddressInfo).port}`
}

before(async () => {
  api = createFakeApi()
  const config: Config = loadConfig({
    PORT: "0",
    CLOUDCRUISE_API_BASE_URL: await listen(api.server),
    CLOUDCRUISE_OAUTH_ISSUER: "https://issuer.example.test/auth/v1",
    MCP_PUBLIC_URL: "http://localhost:1",
    CLOUDCRUISE_APP_URL: "https://app.example.test"
  })
  mcp = createHttpServer(config, HOOKS)
  mcpUrl = `${await listen(mcp.server)}/mcp`
})

after(async () => {
  await mcp.closeMcp()
  mcp.server.closeAllConnections()
  await new Promise((resolve) => mcp.server.close(resolve))
  api.server.closeAllConnections()
  await new Promise((resolve) => api.server.close(resolve))
})

interface ToolResult {
  isError?: boolean
  content: { text: string }[]
  structuredContent?: Record<string, unknown>
}

async function tool(name: string, args: Record<string, unknown>, onprogress?: (p: unknown) => void): Promise<ToolResult> {
  const client = new Client({ name: "test-client", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } })
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers: { Authorization: "Bearer good" } } }))
  try {
    return (await client.callTool({ name, arguments: args }, onprogress ? { onprogress } : undefined)) as ToolResult
  } finally {
    await client.close()
  }
}

/** A fresh conversation id with a scripted sequence of turn-state reads, and its handle. */
function conversation(reads: Parameters<FakeApi["scriptTurn"]>[1]): { id: string; handle: string } {
  const id = `c0ffee00-0000-4000-8000-${(++conversations).toString().padStart(12, "0")}`
  api.scriptTurn(id, reads)
  return { id, handle: `v1:turn:${WORKSPACE}:${id}` }
}

function sent(path: string) {
  return api.requests.filter((r) => r.path === path)
}

test("build starts a blank conversation, sends the message and returns a handle and after", async () => {
  api.requests.length = 0
  const result = await tool("build", { workspace_id: WORKSPACE, message: "Log in and download invoices", name: "Invoices", start_url: "https://portal.example.test" })
  assert.ok(!result.isError, result.content[0].text)
  const out = result.structuredContent!
  assert.equal(out.handle, `v1:turn:${WORKSPACE}:${STARTED_CONVERSATION}`)
  assert.equal(out.conversation_id, STARTED_CONVERSATION)
  // The new workflow isn't saved yet, so its id can't run.
  assert.equal(out.workflow_id, undefined)
  assert.match(out.after as string, /^t[0-9a-f]{8}\.processing$/)
  assert.deepEqual(
    api.requests.map((r) => [r.method, r.path, r.body]),
    [
      ["POST", "/workflow-builder/agent/session", { name: "Invoices", startUrl: "https://portal.example.test" }],
      ["POST", `/workflow-builder/agent/${STARTED_CONVERSATION}/message`, { text: "Log in and download invoices" }]
    ]
  )
  for (const r of api.requests) assert.equal(r.headers["x-workspace-id"], WORKSPACE)
  const text = JSON.stringify(result)
  for (const leak of [VIEWER_TOKEN, "builderSession", "viewer.example.test", "nodes"]) assert.ok(!text.includes(leak), `result leaks ${leak}`)
})

test("build starts from a workflow with its example inputs", async () => {
  api.requests.length = 0
  const out = (await tool("build", { workspace_id: WORKSPACE, message: "Add a logout step", workflow_id: INVOICE })).structuredContent!
  assert.deepEqual(sent("/workflow-builder/agent/session/from-workflow")[0].body, { workflowId: INVOICE, useExampleInputs: true })
  assert.equal(out.conversation_id, STARTED_CONVERSATION)
  assert.equal(out.workflow_id, INVOICE)
})

test("build reports progress while the builder starts", async () => {
  api.startDelayMs = 150
  const progress: unknown[] = []
  try {
    const result = await tool("build", { workspace_id: WORKSPACE, message: "Hi", name: "Slow", start_url: "https://portal.example.test" }, (p) => progress.push(p))
    assert.ok(!result.isError)
  } finally {
    api.startDelayMs = 0
  }
  assert.ok(progress.length >= 2, `got ${progress.length} progress notifications`)
  assert.match(JSON.stringify(progress[0]), /Starting the builder browser/)
})

test("build refuses inputs that don't fit, without a request", async () => {
  const { id } = conversation([{ phase: "idle" }])
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ conversation_id: id }, /either message or responses/],
    [{ conversation_id: id, message: "x", responses: { a: 1 } }, /either message or responses/],
    [{ conversation_id: id, message: "x", workflow_id: INVOICE }, /omit them when continuing/],
    [{ responses: { a: 1 } }, /pass its conversation_id/],
    [{ message: "x", workflow_id: INVOICE, name: "n" }, /omit name and start_url/],
    [{ message: "x", name: "n" }, /needs name and start_url, or workflow_id/],
    [{ message: "x" }, /needs name and start_url, or workflow_id/],
    [{ action: "interrupt" }, /interrupt acts on a conversation: pass its conversation_id/],
    [{ action: "end", conversation_id: id, message: "x" }, /end takes only workspace_id and conversation_id/],
    [{ action: "end", workflow_id: INVOICE }, /end acts on a conversation/]
  ]
  api.requests.length = 0
  for (const [args, error] of cases) {
    const result = await tool("build", { workspace_id: WORKSPACE, ...args })
    assert.equal(result.isError, true, JSON.stringify(args))
    assert.match(result.content[0].text, error)
  }
  const missing = await tool("build", { message: "x", conversation_id: id })
  assert.equal(missing.isError, true, "workspace_id is required")
  assert.equal(api.requests.length, 0)
})

test("observe holds through processing and returns the report when the turn completes", async () => {
  // The send's message id is the turn's id, so observe's reads match build's after and it holds.
  const { id, handle } = conversation([
    { phase: "processing", turnId: TURN_A },
    { phase: "processing", turnId: TURN_A },
    { phase: "processing", turnId: TURN_A },
    { phase: "completed", turnId: TURN_A, report: "Added a login step and saved." }
  ])
  api.replyTo(id, "message", { conversationId: id, messageId: TURN_A, turnId: TURN_A, accepted: true })
  api.requests.length = 0
  const built = (await tool("build", { workspace_id: WORKSPACE, conversation_id: id, message: "Add a login step" })).structuredContent!
  assert.equal(built.handle, handle)
  assert.equal(sent(`/workflow-builder/agent/${id}/turn-state`).length, 0, "build reads no turn-state after a send")
  const out = (await tool("observe", { handle, after: built.after })).structuredContent!
  assert.ok(sent(`/workflow-builder/agent/${id}/turn-state`).length >= 4, "observe held through the processing reads")
  assert.equal(out.status, "completed")
  assert.equal(out.done, true)
  assert.equal(out.report, "Added a login step and saved.")
  assert.equal(out.statusMessage, "Was working on it, now finished the turn.")
  assert.notEqual(out.after, built.after)
  assert.equal(out.next, "Send the next message with build. Or, when you're done, end the conversation: call build with action end and this conversation_id.")
})

test("observe without after returns the turn at once", async () => {
  const { handle } = conversation([{ phase: "processing", turnId: TURN_A }])
  const out = (await tool("observe", { handle })).structuredContent!
  assert.equal(out.status, "processing")
  assert.equal(out.done, false)
  assert.equal(out.statusMessage, "The builder is working on it.")
  assert.equal(
    out.next,
    "Not finished, and neither you nor the user is notified when it finishes. Call observe again now with the same handle and this after, and keep going until done is true; don't end your turn or say you'll check back. To stop the turn, call build with action interrupt and this conversation_id."
  )
})

test("observe returns the conversation id, and the workflow id once turn-state carries it", async () => {
  const { id, handle } = conversation([
    { phase: "processing", turnId: TURN_A },
    { phase: "completed", turnId: TURN_A, workflowId: INVOICE, report: "Saved." }
  ])
  const before = (await tool("observe", { handle })).structuredContent!
  assert.equal(before.conversation_id, id)
  // An API that predates the field, or a workflow not saved yet: no workflow_id at all.
  assert.equal("workflow_id" in before, false)
  const after = (await tool("observe", { handle, after: before.after })).structuredContent!
  assert.equal(after.conversation_id, id)
  assert.equal(after.workflow_id, INVOICE)
})

test("a phase this server doesn't know gets the stopped-turn hint", async () => {
  const { handle } = conversation([{ phase: "interrupted", turnId: TURN_A }])
  const out = (await tool("observe", { handle })).structuredContent!
  assert.equal(out.next, "Send the next message with build. Or, when you're done, end the conversation: call build with action end and this conversation_id.")
})

test("build and observe say how to stop a turn and end a conversation", async () => {
  const client = new Client({ name: "test-client", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } })
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers: { Authorization: "Bearer good" } } }))
  try {
    const { tools } = await client.listTools()
    for (const name of ["build", "observe"]) {
      const description = tools.find((t) => t.name === name)!.description!
      assert.match(description, /call build with action interrupt and the conversation_id/, name)
      assert.match(description, /call build with action end and the conversation_id/, name)
      // The review scanners reject a tool that points at operations it doesn't expose.
      assert.doesNotMatch(description, /builder\.(interrupt|end)|use call/, name)
    }
  } finally {
    await client.close()
  }
})

test("observe says the last turn was interrupted when the API marks it, and keeps the idle status and hint", async () => {
  const plain = conversation([{ phase: "idle", turnId: null }])
  const plainOut = (await tool("observe", { handle: plain.handle })).structuredContent!
  const { handle } = conversation([{ phase: "idle", turnId: TURN_A, interrupted: true }])
  const out = (await tool("observe", { handle })).structuredContent!
  assert.equal(out.status, "idle")
  assert.equal(out.interrupted, true)
  assert.equal(out.done, true)
  assert.equal(out.statusMessage, "The builder is idle, waiting for a message. Its last turn was interrupted.")
  assert.equal(out.next, plainOut.next)
})

test("observe adds no interrupted field to a plain idle conversation", async () => {
  const { handle } = conversation([{ phase: "idle", turnId: null }])
  const out = (await tool("observe", { handle })).structuredContent!
  assert.equal(out.status, "idle")
  assert.equal("interrupted" in out, false)
  assert.equal(out.statusMessage, "The builder is idle, waiting for a message.")
})

test("observe returns when the same cursor has nothing new before the wait ends", async () => {
  const { handle } = conversation([{ phase: "processing", turnId: TURN_A }])
  const first = (await tool("observe", { handle })).structuredContent!
  const second = (await tool("observe", { handle, after: first.after })).structuredContent!
  assert.equal(second.after, first.after)
  assert.equal(second.statusMessage, "No change since your last call; the builder is still working on it.")
})

test("a new turn between calls is seen even when both reads say processing", async () => {
  const { handle } = conversation([
    { phase: "processing", turnId: TURN_A },
    { phase: "processing", turnId: TURN_B }
  ])
  const first = (await tool("observe", { handle })).structuredContent!
  const second = (await tool("observe", { handle, after: first.after })).structuredContent!
  assert.equal(second.statusMessage, "A new turn started since your last call; the builder is working on it.")
  assert.notEqual(second.after, first.after)
})

test("a second question in the same turn is seen", async () => {
  const fields = [{ name: "plan", type: "select", description: "Which plan?", options: ["Basic", "Pro"] }]
  const { handle } = conversation([
    { phase: "awaiting-human-input", turnId: TURN_A, humanInput: { messageId: "q1", prompt: "Which plan?", fields } },
    { phase: "awaiting-human-input", turnId: TURN_A, humanInput: { messageId: "q2", prompt: "Which plan now?", fields } }
  ])
  const first = (await tool("observe", { handle })).structuredContent!
  assert.deepEqual(first.question, { prompt: "Which plan?", fields: fields.map((f) => ({ ...f, answer_key: f.name })) })
  assert.ok(!JSON.stringify(first).includes("q1"), "question id stays with the server")
  const second = (await tool("observe", { handle, after: first.after })).structuredContent!
  assert.equal(second.statusMessage, "The builder asked another question.")
  assert.equal(second.done, true, "a question the user must answer ends the agent's turn")
  assert.equal(
    second.next,
    "The builder needs the user's answer: relay its question to the user and end your turn. When they reply, answer with build (conversation_id and responses, or a message), then observe again. Or, when you're done, end the conversation: call build with action end and this conversation_id."
  )
})

test("a secret field is marked for the dashboard, not for responses", async () => {
  const { handle } = conversation([
    { phase: "awaiting-human-input", turnId: TURN_A, humanInput: { messageId: "q1", prompt: "Portal password", fields: [{ name: "password", type: "secret" }] } }
  ])
  const out = (await tool("observe", { handle })).structuredContent!
  assert.deepEqual(out.question, { prompt: "Portal password", fields: [{ name: "password", type: "secret", enter_in_dashboard: true }] })
  assert.equal(out.done, false, "only the user's dashboard entry moves it, so the agent keeps observing")
  const page = `https://app.example.test/workflows/builder/${handle.split(":").at(-1)}`
  assert.deepEqual(out.links, { builder: page })
  assert.equal(
    out.next,
    `The builder waits on a secret the user types on the conversation's dashboard page, ${page}; don't send it yourself. Tell the user to enter each field marked enter_in_dashboard there, then call observe again now with the same handle and this after: it returns once they have, and the builder carries on. Don't end your turn.`
  )
})

test("observe waits through a dashboard secret and returns when the user has entered it", async () => {
  const question = { messageId: "q1", prompt: "MFA code", fields: [{ name: "code", type: "secret" }] }
  const { handle } = conversation([
    { phase: "awaiting-human-input", turnId: TURN_A, humanInput: question },
    { phase: "awaiting-human-input", turnId: TURN_A, humanInput: question },
    { phase: "processing", turnId: TURN_A }
  ])
  const first = (await tool("observe", { handle })).structuredContent!
  assert.equal(first.done, false)
  // The second read is the same question: observe keeps waiting instead of returning it.
  const second = (await tool("observe", { handle, after: first.after })).structuredContent!
  assert.equal(second.status, "processing")
  assert.equal(second.statusMessage, "Was waiting for an answer to its question, now working on it.")
  assert.equal(second.done, false)
})

test("a secret beside a field the user answers asks for both and ends the turn", async () => {
  const fields = [{ name: "code", type: "secret" }, { name: "plan", type: "text" }]
  const { handle } = conversation([
    { phase: "awaiting-human-input", turnId: TURN_A, humanInput: { messageId: "q1", prompt: "Code and plan", fields } }
  ])
  const out = (await tool("observe", { handle })).structuredContent!
  assert.equal(out.done, true)
  const page = `https://app.example.test/workflows/builder/${handle.split(":").at(-1)}`
  assert.ok(
    String(out.next).startsWith(`Ask the user to enter each field marked enter_in_dashboard on the conversation's dashboard page, ${page}; don't send it yourself. The builder needs the user's answer: relay its question`),
    String(out.next)
  )
})

test("observe treats a run's after, or garbage, as none on a turn handle", async () => {
  const { handle } = conversation([{ phase: "processing", turnId: TURN_A }])
  for (const after of ["r0.start", "garbage", "t12345678"]) {
    const out = (await tool("observe", { handle, after })).structuredContent!
    assert.equal(out.history_reset, true, after)
    assert.equal(out.statusMessage, "The builder is working on it.")
  }
})

test("build answers the pending question by its message id", async () => {
  const { id } = conversation([
    { phase: "awaiting-human-input", turnId: TURN_A, humanInput: { messageId: "q7", fields: [{ name: "plan", type: "select" }] } },
    { phase: "processing", turnId: TURN_A }
  ])
  api.requests.length = 0
  const result = await tool("build", { workspace_id: WORKSPACE, conversation_id: id, responses: { plan: "Pro" } })
  assert.ok(!result.isError, result.content[0].text)
  assert.deepEqual(sent(`/workflow-builder/agent/${id}/respond`)[0].body, { messageId: "q7", responses: { plan: "Pro" } })
  assert.equal(sent(`/workflow-builder/agent/${id}/turn-state`).length, 1, "only the read that found the question")
  // The answered turn keeps its id: build's after is what observe reads next.
  const next = (await tool("observe", { handle: result.structuredContent!.handle as string })).structuredContent!
  assert.equal(result.structuredContent!.after, next.after)
})

// Agents keyed login answers by the variableName observe shows beside the name. The builder
// reads only the name, so the answer was accepted and silently never bound (PE-3106). build
// refuses it before sending and names the key to use, so the agent resends correctly.
test("build refuses an answer keyed by a field's variableName and names the field's answer_key", async () => {
  const login = { name: "Portal login", variableName: "PORTAL", type: "auth" }
  const { id } = conversation([
    { phase: "awaiting-human-input", turnId: TURN_A, humanInput: { messageId: "q8", fields: [login] } }
  ])
  api.requests.length = 0
  const result = await tool("build", { workspace_id: WORKSPACE, conversation_id: id, responses: { PORTAL: {} } })
  assert.ok(result.isError)
  assert.match(result.content[0].text as string, /"PORTAL" is the variableName of "Portal login".*answer_key: "Portal login"/)
  assert.equal(sent(`/workflow-builder/agent/${id}/respond`).length, 0)
})

// A key that names no field would be stored and never read, and the turn would resume as answered.
test("build refuses an answer whose key names no field, without a request", async () => {
  const { id } = conversation([
    { phase: "awaiting-human-input", turnId: TURN_A, humanInput: { messageId: "q9", fields: [{ name: "Portal login", type: "auth" }] } }
  ])
  api.requests.length = 0
  const result = await tool("build", { workspace_id: WORKSPACE, conversation_id: id, responses: { USER: {} } })
  assert.ok(result.isError)
  assert.match(result.content[0].text as string, /"USER" names no field.*"Portal login"/)
  assert.equal(sent(`/workflow-builder/agent/${id}/respond`).length, 0)
})

// observe tells the agent which key to answer under, so it doesn't guess between name and variableName.
test("observe gives each answerable field its answer_key", async () => {
  const { id } = conversation([
    {
      phase: "awaiting-human-input",
      turnId: TURN_A,
      humanInput: { messageId: "q1", fields: [{ name: "Portal login", variableName: "PORTAL", type: "auth" }] }
    }
  ])
  const out = (await tool("observe", { handle: `v1:turn:${WORKSPACE}:${id}` })).structuredContent!
  const question = out.question as { fields: Record<string, unknown>[] }
  assert.equal(question.fields[0].answer_key, "Portal login")
})

// A partial answer must never read as a full one: build echoes each answer beside its field
// and names every field left out, as the builder itself is told.
test("build echoes each answer beside its field and names the fields left unanswered", async () => {
  const fields = [
    { name: "Plan", type: "select" },
    { name: "Member ID", type: "text" }
  ]
  const { id } = conversation([
    { phase: "awaiting-human-input", turnId: TURN_A, humanInput: { messageId: "q3", fields } },
    { phase: "processing", turnId: TURN_A }
  ])
  const result = await tool("build", { workspace_id: WORKSPACE, conversation_id: id, responses: { Plan: "Pro" } })
  assert.ok(!result.isError, result.content[0].text)
  assert.deepEqual(result.structuredContent!.answers, [{ field: "Plan", answer: "Pro" }])
  assert.deepEqual(result.structuredContent!.unanswered, ["Member ID"])
  assert.match(result.structuredContent!.statusMessage as string, /No answer for "Member ID"/)
})

test("build reports nothing unanswered when every field is answered", async () => {
  const { id } = conversation([
    { phase: "awaiting-human-input", turnId: TURN_A, humanInput: { messageId: "q4", fields: [{ name: "Plan", type: "select" }] } },
    { phase: "processing", turnId: TURN_A }
  ])
  const result = await tool("build", { workspace_id: WORKSPACE, conversation_id: id, responses: { Plan: "Basic" } })
  assert.deepEqual(result.structuredContent!.unanswered, [])
  assert.equal(result.structuredContent!.statusMessage, undefined)
})

test("build with responses when no question is pending sends nothing", async () => {
  const { id } = conversation([{ phase: "completed", turnId: TURN_A, report: "Done." }])
  api.requests.length = 0
  const result = await tool("build", { workspace_id: WORKSPACE, conversation_id: id, responses: { plan: "Pro" } })
  assert.equal(result.isError, true)
  assert.equal(result.content[0].text, "The builder isn't waiting on a question; send a message instead.")
  assert.equal(sent(`/workflow-builder/agent/${id}/respond`).length, 0)
})

test("a busy builder and an answered question say what to do", async () => {
  const { id } = conversation([{ phase: "awaiting-human-input", turnId: TURN_A, humanInput: { messageId: "q1" } }])
  api.refuseNext(id, 409, "SESSION_BUSY")
  const busy = await tool("build", { workspace_id: WORKSPACE, conversation_id: id, message: "And another thing" })
  assert.equal(busy.content[0].text, "The builder is still working on the last message. Follow it with observe, then send again.")
  api.refuseNext(id, 409, "ALREADY_ANSWERED")
  const answered = await tool("build", { workspace_id: WORKSPACE, conversation_id: id, responses: { plan: "Pro" } })
  assert.equal(answered.content[0].text, "That question was already answered.")
})

test("a cleared conversation: observe ends with its successor, a message follows it, an answer doesn't", async () => {
  const { id, handle } = conversation([{ phase: "processing", turnId: TURN_A }])
  api.clearConversation(id, SUCCESSOR)
  api.scriptTurn(SUCCESSOR, [{ phase: "processing", turnId: TURN_B }])

  const observed = (await tool("observe", { handle })).structuredContent!
  assert.equal(observed.status, "ended")
  assert.equal(observed.done, true)
  assert.equal(observed.successor_conversation_id, SUCCESSOR)
  assert.equal(observed.conversation_id, id)

  const followed = (await tool("build", { workspace_id: WORKSPACE, conversation_id: id, message: "Carry on" })).structuredContent!
  assert.equal(followed.handle, `v1:turn:${WORKSPACE}:${SUCCESSOR}`)
  assert.equal(followed.conversation_id, SUCCESSOR)
  assert.equal(followed.conversation_cleared, true)
  assert.deepEqual(sent(`/workflow-builder/agent/${SUCCESSOR}/message`).at(-1)!.body, { text: "Carry on" })

  const answer = await tool("build", { workspace_id: WORKSPACE, conversation_id: id, responses: { plan: "Pro" } })
  assert.equal(answer.isError, true)
  assert.match(answer.content[0].text, new RegExp(`continues as ${SUCCESSOR}`))
})

test("build interrupts a running turn and keeps the conversation", async () => {
  const { id } = conversation([{ phase: "processing", turnId: TURN_A }])
  const out = (await tool("build", { workspace_id: WORKSPACE, conversation_id: id, action: "interrupt" })).structuredContent!
  assert.deepEqual(out, { conversation_id: id, interrupted: true, next: "The conversation stays open: send the next message with build." })
  const req = sent(`/workflow-builder/agent/${id}/interrupt`).at(-1)!
  assert.equal(req.method, "POST")
  assert.equal(req.headers["x-workspace-id"], WORKSPACE)
})

test("build ends a conversation", async () => {
  const { id } = conversation([{ phase: "idle" }])
  const out = (await tool("build", { workspace_id: WORKSPACE, conversation_id: id, action: "end" })).structuredContent!
  assert.deepEqual(out, { conversation_id: id, ended: true })
  assert.equal(sent(`/workflow-builder/agent/${id}`).at(-1)!.method, "DELETE")
})

test("interrupt and end never act on a cleared conversation's successor", async () => {
  const { id } = conversation([{ phase: "processing", turnId: TURN_A }])
  api.clearConversation(id, SUCCESSOR)
  for (const action of ["interrupt", "end"]) {
    api.requests.length = 0
    const result = await tool("build", { workspace_id: WORKSPACE, conversation_id: id, action })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, new RegExp(`continues as ${SUCCESSOR}; nothing was changed. To ${action} that one, call build with action ${action} and conversation_id ${SUCCESSOR}`))
    assert.ok(!api.requests.some((r) => r.path.includes(SUCCESSOR)), `${action} left the successor alone`)
  }
})

test("a conversation gone without a successor tells the model to start again", async () => {
  const { id, handle } = conversation([{ phase: "processing" }])
  api.clearConversation(id)
  const observed = (await tool("observe", { handle })).structuredContent!
  assert.equal(observed.status, "ended")
  assert.equal(observed.next, "Start a new conversation with build.")
  const sentTo = await tool("build", { workspace_id: WORKSPACE, conversation_id: id, message: "Hello?" })
  assert.match(sentTo.content[0].text, /Start a new one with build/)
})

test("a new conversation whose first message fails still hands back its handle", async () => {
  api.refuseNext(STARTED_CONVERSATION, 500, "INTERNAL_SERVER_ERROR")
  const result = await tool("build", { workspace_id: WORKSPACE, message: "Hi", name: "Invoices", start_url: "https://portal.example.test" })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /^The conversation started, but the message failed: The CloudCruise API returned 500/)
  assert.match(result.content[0].text, new RegExp(`Send the message again with build and conversation_id ${STARTED_CONVERSATION}`))
  assert.equal(result.structuredContent!.handle, `v1:turn:${WORKSPACE}:${STARTED_CONVERSATION}`)
  assert.equal(result.structuredContent!.conversation_id, STARTED_CONVERSATION)
})

test("a cleared conversation whose message to the successor fails hands back the successor", async () => {
  const { id } = conversation([{ phase: "processing", turnId: TURN_A }])
  api.clearConversation(id, SUCCESSOR)
  api.refuseNext(SUCCESSOR, 500, "INTERNAL_SERVER_ERROR")
  const result = await tool("build", { workspace_id: WORKSPACE, conversation_id: id, message: "Carry on" })
  assert.equal(result.isError, true)
  assert.equal(result.structuredContent!.handle, `v1:turn:${WORKSPACE}:${SUCCESSOR}`)
  assert.equal(result.structuredContent!.conversation_id, SUCCESSOR)
})

test("a reply that names no turn returns the handle without after", async () => {
  const { id, handle } = conversation([{ phase: "processing", turnId: TURN_A }])
  api.replyTo(id, "message", { conversationId: id, messageId: "m1", accepted: true })
  const out = (await tool("build", { workspace_id: WORKSPACE, conversation_id: id, message: "Hi" })).structuredContent!
  assert.deepEqual(out, {
    handle,
    conversation_id: id,
    links: { builder: `https://app.example.test/workflows/builder/${id}` },
    next: "The builder is working, and no one is notified when it finishes. Call observe now with this handle, without after, and keep calling it until done is true before you reply."
  })
})

test("an answer typed as a message follows the turn it answers", async () => {
  const { id, handle } = conversation([{ phase: "processing", turnId: TURN_A }])
  api.replyTo(id, "message", { conversationId: id, messageId: "m-chat", turnId: TURN_A, accepted: true, answeredInChat: true })
  const built = (await tool("build", { workspace_id: WORKSPACE, conversation_id: id, message: "Pro, please" })).structuredContent!
  assert.equal(built.handle, handle)
  const first = (await tool("observe", { handle })).structuredContent!
  assert.equal(built.after, first.after, "the open turn's id, not the answer's message id")
})

test("build links the conversation's dashboard page, and the workflow it starts from", async () => {
  const blank = (await tool("build", { workspace_id: WORKSPACE, message: "Go", name: "Links", start_url: "https://portal.example.test" })).structuredContent!
  assert.deepEqual(blank.links, { builder: `https://app.example.test/workflows/builder/${STARTED_CONVERSATION}` })
  const fromWorkflow = (await tool("build", { workspace_id: WORKSPACE, message: "Go", workflow_id: INVOICE })).structuredContent!
  assert.deepEqual(fromWorkflow.links, {
    builder: `https://app.example.test/workflows/builder/${STARTED_CONVERSATION}`,
    workflow: `https://app.example.test/workflows/${INVOICE}`
  })
})

test("observe links the saved workflow, and the vault when the builder asks for a login", async () => {
  const { id, handle } = conversation([
    {
      phase: "awaiting-human-input",
      turnId: TURN_A,
      workflowId: INVOICE,
      humanInput: { messageId: "q1", prompt: "Which login?", fields: [{ name: "Portal login", variableName: "PORTAL_LOGIN", type: "auth" }] }
    }
  ])
  const out = (await tool("observe", { handle })).structuredContent!
  assert.deepEqual(out.links, {
    builder: `https://app.example.test/workflows/builder/${id}`,
    workflow: `https://app.example.test/workflows/${INVOICE}`,
    vault: "https://app.example.test/vault"
  })
  assert.match(String(out.next), /If no vault login matches the site, the user can add one at https:\/\/app\.example\.test\/vault\./)
})

test("build starts with the vault login it is given, on either start", async () => {
  const credential = { permissioned_user_id: "ops@clinic.example", domain: "https://portal.example.test" }
  api.requests.length = 0
  const blank = await tool("build", { workspace_id: WORKSPACE, message: "Go", name: "Login", start_url: "https://portal.example.test/login", credential })
  assert.ok(!blank.isError, blank.content[0].text)
  assert.deepEqual(sent("/workflow-builder/agent/session")[0].body, {
    name: "Login",
    startUrl: "https://portal.example.test/login",
    permissionedUserId: "ops@clinic.example",
    authUrl: "https://portal.example.test"
  })
  assert.equal(blank.structuredContent!.statusMessage, "Started with the vault login ops@clinic.example on https://portal.example.test.")

  const fromWorkflow = await tool("build", { workspace_id: WORKSPACE, message: "Go", workflow_id: INVOICE, credential })
  assert.ok(!fromWorkflow.isError, fromWorkflow.content[0].text)
  assert.deepEqual(sent("/workflow-builder/agent/session/from-workflow")[0].body, {
    workflowId: INVOICE,
    useExampleInputs: true,
    permissionedUserId: "ops@clinic.example",
    authUrl: "https://portal.example.test"
  })
})

test("build without a vault login says so and names where to find one", async () => {
  api.requests.length = 0
  const out = (await tool("build", { workspace_id: WORKSPACE, message: "Go", name: "No login", start_url: "https://portal.example.test" })).structuredContent!
  assert.deepEqual(sent("/workflow-builder/agent/session")[0].body, { name: "No login", startUrl: "https://portal.example.test" })
  assert.match(String(out.statusMessage), /^Started without a vault login\. .*vault\.list_summaries/)
})

test("credential only starts a conversation: continuing one with it sends nothing", async () => {
  const { id } = conversation([{ phase: "idle", turnId: TURN_A }])
  api.requests.length = 0
  const result = await tool("build", {
    workspace_id: WORKSPACE,
    conversation_id: id,
    message: "Go",
    credential: { permissioned_user_id: "ops@clinic.example", domain: "https://portal.example.test" }
  })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /credential start a new conversation/)
  assert.equal(api.requests.length, 0)
})
