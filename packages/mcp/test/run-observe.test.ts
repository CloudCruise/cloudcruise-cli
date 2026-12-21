import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { loadConfig, type Config } from "../dist/config.js"
import { createHttpServer, type McpHttpServer } from "../dist/http.js"
import { OBSERVE_TIMING, waitCapMs } from "../dist/tools/observe.js"
import { createFakeApi, WORKSPACE, type FakeApi } from "./fake-api.ts"

const INVOICE = "6f1d2c3a-0b4e-4c5d-9e8f-1a2b3c4d5e6f"
const OTHER_WORKSPACE = "0d1e2f3a-4b5c-4d6e-8f7a-9b0c1d2e3f4a"
const DONE = "2026-11-09T12:00:00Z"
// Reads every 20 ms, waits at most 400 ms: holds take milliseconds, not minutes.
const TIMING = { delaysMs: [20], capMs: () => 400, pausedReadMs: 100 }

let api: FakeApi
let mcp: McpHttpServer
let mcpUrl: string
let config: Config
let runId = 0

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return `http://localhost:${(server.address() as AddressInfo).port}`
}

async function startMcp(): Promise<{ instance: McpHttpServer; url: string }> {
  const instance = createHttpServer(config, { observeTiming: TIMING })
  return { instance, url: `${await listen(instance.server)}/mcp` }
}

async function stopMcp(instance: McpHttpServer): Promise<void> {
  await instance.closeMcp()
  instance.server.closeAllConnections()
  await new Promise((resolve) => instance.server.close(resolve))
}

before(async () => {
  api = createFakeApi()
  const apiUrl = await listen(api.server)
  config = loadConfig({
    PORT: "0",
    CLOUDCRUISE_API_BASE_URL: apiUrl,
    CLOUDCRUISE_OAUTH_ISSUER: "https://issuer.example.test/auth/v1",
    MCP_PUBLIC_URL: "http://localhost:1",
    CLOUDCRUISE_APP_URL: "https://app.example.test"
  })
  const started = await startMcp()
  mcp = started.instance
  mcpUrl = started.url
})

after(async () => {
  await stopMcp(mcp)
  api.server.closeAllConnections()
  await new Promise((resolve) => api.server.close(resolve))
})

interface ToolResult {
  isError?: boolean
  content: { text: string }[]
  structuredContent?: Record<string, unknown>
}

async function connect(url = mcpUrl): Promise<Client> {
  const client = new Client({ name: "test-client", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: "Bearer good" } } })
  )
  return client
}

async function tool(name: string, args: Record<string, unknown>, url = mcpUrl): Promise<ToolResult> {
  const client = await connect(url)
  try {
    return (await client.callTool({ name, arguments: args })) as ToolResult
  } finally {
    await client.close()
  }
}

/** A fresh run id with a scripted sequence of reads, and its handle. */
function scripted(reads: Parameters<FakeApi["scriptRun"]>[1]): { id: string; handle: string } {
  const id = `run_obs${++runId}`
  api.scriptRun(id, reads)
  return { id, handle: `v1:run:${WORKSPACE}:${id}` }
}

function reads(id: string): number {
  return api.requests.filter((r) => r.path === `/run/${id}`).length
}

test("run starts the workflow in the workspace and returns a handle naming both", async () => {
  api.requests.length = 0
  const result = await tool("run", { workflow_id: INVOICE, inputs: { month: "2026-10" }, workspace_id: WORKSPACE })
  assert.equal(result.isError, undefined)
  const out = result.structuredContent!
  assert.match(String(out.handle), new RegExp(`^v1:run:${WORKSPACE}:run_[0-9a-f]+$`))
  assert.equal(out.handle, `v1:run:${WORKSPACE}:${out.run_id}`)
  assert.match(String(out.next), /observe/)
  assert.deepEqual(out.links, {
    run: `https://app.example.test/runs?sessionId=${out.run_id}`,
    workflow: `https://app.example.test/workflows/${INVOICE}`
  })
  assert.equal(api.requests.length, 1)
  assert.equal(api.requests[0].path, "/run")
  assert.equal(api.requests[0].headers["x-workspace-id"], WORKSPACE)
  assert.deepEqual(api.requests[0].body, { workflow_id: INVOICE, run_input_variables: { month: "2026-10" } })

  // The handle it returns is one observe accepts.
  const observed = await tool("observe", { handle: out.handle })
  assert.equal(observed.structuredContent!.status, "execution.queued")
  assert.equal(observed.structuredContent!.run_id, out.run_id)
  assert.deepEqual(observed.structuredContent!.links, out.links)
})

test("run without a workspace, or with a workflow id that isn't one, sends nothing", async () => {
  api.requests.length = 0
  const missing = await tool("run", { workflow_id: INVOICE })
  assert.equal(missing.isError, true)
  assert.match(missing.content[0].text, /workspace_id/)
  const bad = await tool("run", { workflow_id: "invoices", workspace_id: WORKSPACE })
  assert.equal(bad.isError, true)
  assert.match(bad.content[0].text, /workflow_id/)
  assert.equal(api.requests.length, 0)
})

test("run passes the API's refusal through", async () => {
  const result = await tool("run", { workflow_id: "00000000-0000-4000-8000-000000000000", workspace_id: WORKSPACE })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /404.*Workflow not found/)
  const foreign = await tool("run", { workflow_id: INVOICE, workspace_id: OTHER_WORKSPACE })
  assert.match(foreign.content[0].text, /404 \(NOT_FOUND\): Workspace .* not found or you don't have access/)
})

test("observe without after returns the current state at once, with a cursor", async () => {
  const { id, handle } = scripted([{ status: "execution.start" }, { status: "execution.success", finalized_at: DONE }])
  const out = (await tool("observe", { handle })).structuredContent!
  assert.equal(reads(id), 1, "read once")
  assert.equal(out.status, "execution.start")
  assert.equal(out.attempt, 1)
  assert.equal(out.done, false)
  assert.equal(typeof out.after, "string")
  assert.match(String(out.statusMessage), /Currently start/)
  assert.match(String(out.next), /same handle and this after/)
  assert.equal(out.history_reset, undefined)
})

test("observe with after holds until the run changes, then says what changed", async () => {
  const { id, handle } = scripted([
    { status: "execution.queued" },
    { status: "execution.queued" },
    { status: "execution.queued" },
    { status: "execution.start" }
  ])
  const first = (await tool("observe", { handle })).structuredContent!
  const second = (await tool("observe", { handle, after: first.after })).structuredContent!
  assert.equal(reads(id), 4, "kept reading until the change")
  assert.equal(second.status, "execution.start")
  assert.match(String(second.statusMessage), /Was queued, now start/)
  assert.notEqual(second.after, first.after)
})

test("observe with after returns the same cursor when nothing changes before the wait ends", async () => {
  const { id, handle } = scripted([{ status: "execution.start" }])
  const first = (await tool("observe", { handle })).structuredContent!
  const t0 = Date.now()
  const second = (await tool("observe", { handle, after: first.after })).structuredContent!
  const elapsed = Date.now() - t0
  assert.ok(elapsed >= 390 && elapsed < 2000, `waited ${elapsed} ms`)
  assert.ok(reads(id) > 3, "read more than once while waiting")
  assert.equal(second.after, first.after)
  assert.match(String(second.statusMessage), /No change since your last call; still start/)
})

test("timeout_seconds under the cap sets the wait", async () => {
  const own = createHttpServer(config, { observeTiming: { delaysMs: [20], capMs: () => 200_000 } })
  const url = `${await listen(own.server)}/mcp`
  const { handle } = scripted([{ status: "execution.start" }])
  try {
    const t0 = Date.now()
    await tool("observe", { handle, after: "r0.start", timeout_seconds: 1 }, url)
    const elapsed = Date.now() - t0
    assert.ok(elapsed >= 990 && elapsed < 2000, `waited ${elapsed} ms`)
  } finally {
    await stopMcp(own)
  }
})

test("a read that fails during the wait returns the last good state", async () => {
  const { id, handle } = scripted([{ status: "execution.start" }, { status: "execution.start" }, { fail: 503 }])
  const out = await tool("observe", { handle, after: "r0.start" })
  assert.equal(out.isError, undefined)
  assert.equal(out.structuredContent!.status, "execution.start")
  assert.match(String(out.structuredContent!.statusMessage), /No change/)
  assert.equal(reads(id), 3)
})

test("a read that fails at once is the API's error", async () => {
  const { handle } = scripted([{ fail: 503 }])
  const out = await tool("observe", { handle })
  assert.equal(out.isError, true)
  assert.match(out.content[0].text, /503/)
})

test("observe sees a requeue between calls even when both reads say start", async () => {
  const { handle } = scripted([{ status: "execution.start" }, { status: "execution.start", session_retries: 1 }])
  const first = (await tool("observe", { handle })).structuredContent!
  const second = (await tool("observe", { handle, after: first.after })).structuredContent!
  assert.equal(second.attempt, 2)
  assert.equal(second.done, false)
  assert.match(String(second.statusMessage), /Requeued once since your last call.*attempt 2.*now start/)
})

test("a failed run that isn't finalized may still be retried; done comes with finalized_at", async () => {
  const failure = { message: "Login failed: the portal asked for a one-time code", error_code: "AUTH-E0001" }
  const { handle } = scripted([
    { status: "execution.failed", errors: [failure] },
    { status: "execution.failed", errors: [failure], finalized_at: DONE }
  ])
  const first = (await tool("observe", { handle })).structuredContent!
  assert.equal(first.done, false)
  assert.equal(first.errors, undefined)
  assert.match(String(first.statusMessage), /may still be retried/)
  const second = (await tool("observe", { handle, after: first.after })).structuredContent!
  assert.equal(second.done, true)
  assert.deepEqual(second.errors, [{ message: failure.message, code: failure.error_code }])
  assert.equal(second.next, undefined)
  assert.match(String(second.statusMessage), /Finished: failed/)
})

test("a finished run returns its output", async () => {
  const data = { invoices: [{ number: "INV-2041", total: 1820.5 }] }
  const { handle } = scripted([{ status: "execution.success", finalized_at: DONE, data }])
  const out = (await tool("observe", { handle })).structuredContent!
  assert.equal(out.done, true)
  assert.deepEqual(out.data, data)
  assert.equal(out.errors, undefined)
})

test("observe treats an after it can't read as none and says so", async () => {
  const { id, handle } = scripted([{ status: "execution.start", session_retries: 1 }])
  // Garbled, a cursor version it doesn't know, and one ahead of the run.
  for (const after of ["nonsense", "e42", "r5.start"]) {
    const before = reads(id)
    const out = (await tool("observe", { handle, after })).structuredContent!
    assert.equal(reads(id) - before, 1, `${after}: read once`)
    assert.equal(out.history_reset, true, after)
    assert.match(String(out.statusMessage), /Currently start/)
    assert.equal(out.after, "r1.start")
  }
})

test("timeout_seconds 0 reads once even with an after", async () => {
  const { id, handle } = scripted([{ status: "execution.start" }])
  const out = (await tool("observe", { handle, after: "r0.start", timeout_seconds: 0 })).structuredContent!
  assert.equal(reads(id), 1)
  assert.match(String(out.statusMessage), /No change/)
})

test("observe rejects a handle it can't read, without a request", async () => {
  api.requests.length = 0
  for (const handle of [
    "run_8f2c",
    `v2:run:${WORKSPACE}:run_8f2c`,
    `v1:task:${WORKSPACE}:run_8f2c`,
    "v1:run:not-a-workspace:run_8f2c",
    `v1:run:${WORKSPACE}:run/8f2c`
  ]) {
    const result = await tool("observe", { handle })
    assert.equal(result.isError, true, handle)
    assert.match(result.content[0].text, /Invalid handle/)
  }
  assert.equal(api.requests.length, 0)
})

test("observe reads in the handle's workspace", async () => {
  api.requests.length = 0
  const result = await tool("observe", { handle: `v1:run:${OTHER_WORKSPACE}:run_8f2c` })
  assert.equal(api.requests[0].headers["x-workspace-id"], OTHER_WORKSPACE)
  assert.match(result.content[0].text, /404 \(NOT_FOUND\): Workspace .* not found or you don't have access/)
})

test("a handle from one instance is served by another", async () => {
  const { handle } = scripted([{ status: "execution.start" }, { status: "execution.success", finalized_at: DONE }])
  const first = (await tool("observe", { handle })).structuredContent!
  const other = await startMcp()
  try {
    const second = (await tool("observe", { handle, after: first.after }, other.url)).structuredContent!
    assert.equal(second.done, true)
  } finally {
    await stopMcp(other.instance)
  }
})

test("observe stops reading when the client cancels", async () => {
  const own = createHttpServer(config, { observeTiming: { delaysMs: [20], capMs: () => 60_000 } })
  const url = `${await listen(own.server)}/mcp`
  const { id, handle } = scripted([{ status: "execution.start" }])
  const client = await connect(url)
  const controller = new AbortController()
  const call = client.callTool({ name: "observe", arguments: { handle, after: "r0.start" } }, { signal: controller.signal })
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.ok(reads(id) > 1, "server is waiting")
  controller.abort()
  await assert.rejects(call)
  await new Promise((resolve) => setTimeout(resolve, 100))
  const settled = reads(id)
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(reads(id), settled, "no reads after the cancel")
  await client.close()
  await stopMcp(own)
})

test("reads back off 1, 2, 5, then every 10 s", () => {
  assert.deepEqual(OBSERVE_TIMING.delaysMs, [1000, 2000, 5000, 10_000])
})

test("the wait cap follows the client", () => {
  assert.equal(waitCapMs("claude-code"), 50_000)
  assert.equal(waitCapMs("claude-code/2.1.0 (cli)"), 50_000)
  assert.equal(waitCapMs("claude-ai"), 200_000)
  assert.equal(waitCapMs("Anthropic/ClaudeAI"), 200_000)
  assert.equal(waitCapMs("Claude-User"), 200_000)
  assert.equal(waitCapMs("openai-mcp"), 45_000)
  assert.equal(waitCapMs(undefined), 45_000)
})

// Claude's connectors speak the 2025 protocol: clientInfo comes in initialize only, so a
// tool call names its client by User-Agent. A per-request clientInfo still wins.
for (const { era, mode, expected } of [
  { era: "2025-11-25", mode: "legacy" as const, expected: "Claude-User" },
  { era: "2026-07-28", mode: { pin: "2026-07-28" }, expected: "test-client" }
]) {
  test(`[${era}] the wait cap reads the client's name, else its User-Agent`, async () => {
    const seen: (string | undefined)[] = []
    const own = createHttpServer(config, {
      observeTiming: { delaysMs: [20], capMs: (c: string | undefined) => (seen.push(c), 0) }
    })
    const url = `${await listen(own.server)}/mcp`
    const { handle } = scripted([{ status: "execution.start" }])
    const client = new Client({ name: "test-client", version: "1.0.0" }, { versionNegotiation: { mode } })
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(url), {
          requestInit: { headers: { Authorization: "Bearer good", "User-Agent": "Claude-User" } }
        })
      )
      await client.callTool({ name: "observe", arguments: { handle } })
      assert.deepEqual(seen, [expected])
    } finally {
      await client.close()
      await stopMcp(own)
    }
  })
}

test("an unfinished run tells the agent to keep observing in this turn", async () => {
  const { handle } = scripted([{ status: "execution.start" }])
  const out = (await tool("observe", { handle })).structuredContent!
  assert.equal(out.done, false)
  assert.equal(
    out.next,
    "Not finished, and neither you nor the user is notified when it finishes. Call observe again now with the same handle and this after, and keep going until done is true; don't end your turn or say you'll check back."
  )
})

// A paused run waits on a person: observe says why and ends the agent's turn instead of polling.
const WF_KEY = `dispatcher:pause:workflow:${WORKSPACE}:${INVOICE}`
const CRED_ID = `${WORKSPACE}:billing-bot:portal.example.com:8443`
const CRED_KEY = `dispatcher:pause:credential:${CRED_ID}`
const PAUSED_AT = Date.UTC(2026, 11, 21, 9, 0, 0)
const OPENS_AT = Date.UTC(2026, 11, 22, 13, 0, 0)

function pausedList(opts: {
  workflows?: Record<string, unknown>
  credentials?: Record<string, unknown>
  heldWorkflows?: Record<string, string[]>
  heldCredentials?: Record<string, string[]>
}): Record<string, unknown> {
  const entries = (held: Record<string, string[]> = {}) =>
    Object.fromEntries(Object.entries(held).map(([key, ids]) => [key, { count: ids.length, session_ids: ids }]))
  return {
    pausedWorkflows: opts.workflows ?? {},
    pausedCredentials: opts.credentials ?? {},
    heldRuns: { total: 1, unattributed: 0, workflows: entries(opts.heldWorkflows), credentials: entries(opts.heldCredentials) }
  }
}

async function observePaused(list: Record<string, unknown> | number, url = mcpUrl) {
  const { id, handle } = scripted([{ status: "execution.paused", workflow_id: INVOICE }])
  api.paused = typeof list === "number" ? list : JSON.parse(JSON.stringify(list).replaceAll("$RUN", id))
  try {
    return { id, out: (await tool("observe", { handle }, url)).structuredContent! }
  } finally {
    api.paused = pausedList({})
  }
}

test("a run held by a paused workflow says why and ends the turn with an offer to unpause it", async () => {
  const { id, out } = await observePaused(
    pausedList({
      workflows: { [WF_KEY]: { paused_at: PAUSED_AT, reason: "Paused because the supplier portal is retired", source: "manual" } },
      heldWorkflows: { [WF_KEY]: ["$RUN"] }
    })
  )
  assert.equal(out.done, false)
  assert.equal(out.status, "execution.paused")
  assert.deepEqual(out.holds, [
    { kind: "workflow", reason: "Paused because the supplier portal is retired", paused_at: "2026-12-21T09:00:00.000Z", workflow_id: INVOICE }
  ])
  assert.match(String(out.statusMessage), new RegExp(`workflow ${INVOICE} is paused: Paused because the supplier portal is retired`))
  assert.match(String(out.next), /Tell the user why it is held/)
  assert.match(String(out.next), new RegExp(`runs\\.unpause, workspace_id ${WORKSPACE} and arguments \\{ body: \\{ pause_resource: "workflow", resource_ids: \\["${INVOICE}"\\] \\} \\}`))
  assert.match(String(out.next), /Don't unpause unless the user asks; then end your turn/)
  assert.doesNotMatch(String(out.next), /keep going until done is true/)
  assert.ok(api.requests.some((r) => r.path === "/runs/paused" && r.headers["x-workspace-id"] === WORKSPACE), id)
})

test("a run held by a paused credential names the credential_id runs.unpause takes", async () => {
  const { out } = await observePaused(
    pausedList({
      credentials: { [CRED_KEY]: { paused_at: PAUSED_AT, reason: "The site says the account is locked", source: "error_code" } },
      heldCredentials: { [CRED_KEY]: ["$RUN"] }
    })
  )
  assert.deepEqual(out.holds, [
    { kind: "credential", reason: "The site says the account is locked", paused_at: "2026-12-21T09:00:00.000Z", credential_id: CRED_ID }
  ])
  assert.match(String(out.statusMessage), new RegExp(`vault credential ${CRED_ID} is paused: The site says the account is locked`))
  assert.match(String(out.next), new RegExp(`pause_resource: "credential", resource_ids: \\["${CRED_ID}"\\]`))
  assert.match(String(out.next), /end your turn/)
})

test("a run held by a closed run window says when it opens and offers to run it now", async () => {
  const { out } = await observePaused(
    pausedList({
      workflows: { [WF_KEY]: { paused_at: PAUSED_AT, reason: "Outside the workflow's run window", source: "run_window", resumes_at: OPENS_AT } },
      heldWorkflows: { [WF_KEY]: ["$RUN"] }
    })
  )
  assert.deepEqual(out.holds, [
    {
      kind: "run_window",
      reason: "Outside the workflow's run window",
      paused_at: "2026-12-21T09:00:00.000Z",
      resumes_at: "2026-12-22T13:00:00.000Z",
      workflow_id: INVOICE
    }
  ])
  assert.match(String(out.statusMessage), /starts on its own when the window opens, at 2026-12-22T13:00:00.000Z/)
  assert.match(String(out.next), new RegExp(`to wait for the window, or to run it now with .*pause_resource: "run_window", resource_ids: \\["${INVOICE}"\\]`))
})

test("a run held by both its workflow and a credential lists both holds", async () => {
  const { out } = await observePaused(
    pausedList({
      workflows: { [WF_KEY]: { paused_at: PAUSED_AT, reason: "Paused by hand", source: "manual" } },
      credentials: { [CRED_KEY]: { paused_at: PAUSED_AT, reason: "Locked account", source: "error_code" } },
      heldWorkflows: { [WF_KEY]: ["$RUN"] },
      heldCredentials: { [CRED_KEY]: ["$RUN"] }
    })
  )
  assert.deepEqual((out.holds as { kind: string }[]).map((h) => h.kind), ["workflow", "credential"])
  assert.match(String(out.next), /pause_resource: "workflow".*; and .*pause_resource: "credential"/)
})

test("a paused run missing from heldRuns, which lists 50 runs a pause, falls back to its workflow's pause", async () => {
  const { out } = await observePaused(
    pausedList({
      workflows: { [WF_KEY]: { paused_at: PAUSED_AT, reason: "Paused by hand", source: "manual" } },
      heldWorkflows: { [WF_KEY]: ["run_someone_else"] }
    })
  )
  assert.deepEqual((out.holds as { kind: string; workflow_id: string }[]).map((h) => [h.kind, h.workflow_id]), [["workflow", INVOICE]])
})

test("a paused run still ends the turn when runs.list_paused can't be read or names no pause", async () => {
  for (const list of [403, pausedList({})]) {
    const { out } = await observePaused(list)
    assert.equal(out.done, false)
    assert.equal(out.holds, undefined)
    assert.match(String(out.statusMessage), /held by a pause, and the reason isn't available/)
    assert.match(String(out.next), new RegExp(`call_read, operation runs\\.list_paused, workspace_id ${WORKSPACE}`))
    assert.match(String(out.next), /end your turn/)
  }
})

test("on /openai/mcp, which has no unpause tool, a paused run points the user at the dashboard", async () => {
  const { id, out } = await observePaused(
    pausedList({
      workflows: { [WF_KEY]: { paused_at: PAUSED_AT, reason: "Paused by hand", source: "manual" } },
      heldWorkflows: { [WF_KEY]: ["$RUN"] }
    }),
    mcpUrl.replace(/\/mcp$/, "/openai/mcp")
  )
  assert.match(String(out.next), new RegExp(`resume it in the CloudCruise dashboard, https://app\\.example\\.test/runs\\?sessionId=${id}`))
  assert.doesNotMatch(String(out.next), /call_write/)
  assert.match(String(out.next), /end your turn/)
})

test("INSTRUCTIONS let a paused run end the turn", async () => {
  const { INSTRUCTIONS } = await import("../dist/tools/index.js")
  assert.match(INSTRUCTIONS, /Don't end your turn while done is false unless observe's next tells you to/)
  assert.match(INSTRUCTIONS, /A paused run \(status execution\.paused\) waits on a person/)
  assert.doesNotMatch(INSTRUCTIONS, /Never end your turn while done is false/)
})

test("observe with after on a run that stays paused waits, then still says why and ends the turn", async () => {
  const { id, handle } = scripted([{ status: "execution.paused", workflow_id: INVOICE }])
  api.paused = pausedList({
    credentials: { [CRED_KEY]: { paused_at: PAUSED_AT, reason: "Locked account", source: "error_code" } },
    heldCredentials: { [CRED_KEY]: [id] }
  })
  try {
    const first = (await tool("observe", { handle })).structuredContent!
    assert.equal(first.after, "r0.paused")
    const second = (await tool("observe", { handle, after: first.after })).structuredContent!
    assert.match(String(second.statusMessage), /No change since your last call; still paused\. It is held because vault credential/)
    assert.deepEqual((second.holds as { kind: string }[]).map((h) => h.kind), ["credential"])
    assert.match(String(second.next), /end your turn/)
  } finally {
    api.paused = pausedList({})
  }
})

test("a run that leaves paused after an unpause goes back to keep observing", async () => {
  const { handle } = scripted([{ status: "execution.paused", workflow_id: INVOICE }, { status: "execution.start" }])
  const first = (await tool("observe", { handle })).structuredContent!
  const second = (await tool("observe", { handle, after: first.after })).structuredContent!
  assert.match(String(second.statusMessage), /Was paused, now start/)
  assert.equal(second.holds, undefined)
  assert.match(String(second.next), /keep going until done is true/)
})

test("a runs.list_paused read that stalls past its limit still ends the turn without the reason", async () => {
  api.pausedDelayMs = 1000
  try {
    const started = Date.now()
    const { out } = await observePaused(
      pausedList({
        workflows: { [WF_KEY]: { paused_at: PAUSED_AT, reason: "Paused by hand", source: "manual" } },
        heldWorkflows: { [WF_KEY]: ["$RUN"] }
      })
    )
    assert.ok(Date.now() - started < 800, "observe gives up on the slow read")
    assert.equal(out.holds, undefined)
    assert.match(String(out.statusMessage), /held by a pause, and the reason isn't available/)
    assert.match(String(out.next), /end your turn/)
  } finally {
    api.pausedDelayMs = 0
  }
})

// A run can wait on a person while it executes: observe relays it and ends the turn.
const DECISION_WAIT = {
  kind: "decision",
  since: "2026-12-21T15:50:00.000Z",
  expires_at: "2026-12-21T16:00:00.000Z",
  question: "Which patient record should the run open: the top row or the bottom row?",
  decision: { decision_id: "dec-1", context: "Two matching patients", fields: [], free_text: true }
}
const INTERACTION_WAIT = {
  kind: "interaction",
  since: "2026-12-21T15:00:00.000Z",
  expires_at: "2026-12-21T15:03:00.000Z",
  question: "Enter the 6-digit code from your authenticator app",
  interaction: { node_id: "node-mfa", step: "Enter verification code", fields: { type: "object" } }
}

const waitKey = (wait: { kind: string; since: string }) => `${wait.kind}-${Date.parse(wait.since).toString(36)}`

test("a run waiting on a recovery decision relays the question with the run link and ends the turn", async () => {
  const { id, handle } = scripted([{ status: "execution.start", waiting_for: DECISION_WAIT }])
  const out = (await tool("observe", { handle })).structuredContent!
  assert.equal(out.done, false)
  assert.equal(out.after, `r0.start.w${waitKey(DECISION_WAIT)}`)
  assert.deepEqual(out.waiting, {
    kind: "decision",
    question: DECISION_WAIT.question,
    since: DECISION_WAIT.since,
    expires_at: DECISION_WAIT.expires_at
  })
  assert.match(String(out.statusMessage), /waiting for a person to answer the recovery agent's question\. If no one answers by 2026-12-21T16:00:00.000Z/)
  assert.match(String(out.next), new RegExp(`answer it on the run's page in the CloudCruise dashboard, https://app\\.example\\.test/runs\\?sessionId=${id}; don't answer it yourself\\. Then end your turn\\.`))
  assert.doesNotMatch(String(out.next), /keep going until done is true/)
})

test("a run waiting on an MFA code names the step and never steers the agent to send the code", async () => {
  const { handle } = scripted([{ status: "execution.start", waiting_for: INTERACTION_WAIT }])
  const out = (await tool("observe", { handle })).structuredContent!
  assert.equal(out.after, `r0.start.w${waitKey(INTERACTION_WAIT)}`)
  assert.deepEqual(out.waiting, {
    kind: "interaction",
    question: INTERACTION_WAIT.question,
    since: INTERACTION_WAIT.since,
    expires_at: INTERACTION_WAIT.expires_at,
    step: "Enter verification code"
  })
  assert.match(String(out.statusMessage), /enter data at step "Enter verification code", such as a verification code/)
  assert.match(String(out.next), /don't answer it yourself\. Then end your turn/)
  assert.doesNotMatch(String(out.next), /submit_user_interaction|call_write/)
})

test("observe wakes when a wait starts and when it ends, then goes back to keep observing", async () => {
  const { handle } = scripted([
    { status: "execution.start" },
    { status: "execution.start", waiting_for: INTERACTION_WAIT },
    { status: "execution.start" }
  ])
  const first = (await tool("observe", { handle })).structuredContent!
  assert.equal(first.after, "r0.start")
  const second = (await tool("observe", { handle, after: first.after })).structuredContent!
  assert.equal(second.after, `r0.start.w${waitKey(INTERACTION_WAIT)}`)
  assert.equal((second.waiting as { kind: string }).kind, "interaction")
  const third = (await tool("observe", { handle, after: second.after })).structuredContent!
  assert.equal(third.after, "r0.start")
  assert.equal(third.waiting, undefined)
  assert.match(String(third.statusMessage), /The wait on a person ended; now start/)
  assert.match(String(third.next), /keep going until done is true/)
})

test("a second wait of the same kind wakes observe with the new question", async () => {
  const NEXT_WAIT = { ...INTERACTION_WAIT, since: "2026-12-21T15:02:00.000Z", expires_at: "2026-12-21T15:05:00.000Z", question: "Enter the code sent to your email", interaction: { ...INTERACTION_WAIT.interaction, node_id: "node-email", step: "Enter email code" } }
  const { handle } = scripted([
    { status: "execution.start", waiting_for: INTERACTION_WAIT },
    { status: "execution.start", waiting_for: NEXT_WAIT }
  ])
  const first = (await tool("observe", { handle })).structuredContent!
  const started = Date.now()
  const second = (await tool("observe", { handle, after: first.after })).structuredContent!
  assert.ok(Date.now() - started < 800, "returns at once instead of holding until the cap")
  assert.notEqual(second.after, first.after)
  assert.equal(second.after, `r0.start.w${waitKey(NEXT_WAIT)}`)
  assert.equal((second.waiting as { question: string }).question, "Enter the code sent to your email")
  assert.match(String(second.statusMessage), /The earlier wait on a person ended and a new one started; now start/)
  assert.match(String(second.next), /Then end your turn/)
})

test("a waiting run that finishes reports done with no waiting", async () => {
  const { handle } = scripted([{ status: "execution.success", finalized_at: DONE, waiting_for: DECISION_WAIT, data: { ok: true } }])
  const out = (await tool("observe", { handle })).structuredContent!
  assert.equal(out.done, true)
  assert.equal(out.waiting, undefined)
  assert.equal(out.after, "r0.success")
})

test("an after from before waiting existed still reads, and a still-waiting run holds until the cap", async () => {
  const { handle } = scripted([{ status: "execution.start", waiting_for: DECISION_WAIT }])
  const out = (await tool("observe", { handle, after: "r0.start.wdecision" })).structuredContent!
  assert.equal(out.history_reset, undefined)
  assert.match(String(out.statusMessage), /No change since your last call; still start/)
  assert.match(String(out.next), /end your turn/)
})

test("on /openai/mcp a waiting run gets the same dashboard next", async () => {
  const { handle } = scripted([{ status: "execution.start", waiting_for: INTERACTION_WAIT }])
  const out = (await tool("observe", { handle }, mcpUrl.replace(/\/mcp$/, "/openai/mcp"))).structuredContent!
  assert.match(String(out.next), /on the run's page in the CloudCruise dashboard/)
})

test("INSTRUCTIONS tell the agent a running run can wait on a person", async () => {
  const { INSTRUCTIONS } = await import("../dist/tools/index.js")
  assert.match(INSTRUCTIONS, /A running run can also wait on a person: a recovery decision, or data such as an MFA code/)
  assert.match(INSTRUCTIONS, /never answer it yourself/)
})
