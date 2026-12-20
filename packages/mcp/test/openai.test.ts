import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { loadConfig, type Config } from "../dist/config.js"
import { createHttpServer, type McpHttpServer } from "../dist/http.js"
import { createFakeApi, STARTED_CONVERSATION, WORKSPACE, type FakeApi } from "./fake-api.ts"

const INVOICE_WORKFLOW = "6f1d2c3a-0b4e-4c5d-9e8f-1a2b3c4d5e6f"

let api: FakeApi
let config: Config
let mcp: McpHttpServer
let openaiUrl: string

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return `http://localhost:${(server.address() as AddressInfo).port}`
}

before(async () => {
  api = createFakeApi()
  const apiUrl = await listen(api.server)
  const probe = createServer()
  const port = Number(new URL(await listen(probe)).port)
  await new Promise((resolve) => probe.close(resolve))
  config = loadConfig({
    PORT: String(port),
    CLOUDCRUISE_API_BASE_URL: apiUrl,
    CLOUDCRUISE_OAUTH_ISSUER: "https://issuer.example.test/auth/v1",
    MCP_PUBLIC_URL: `http://localhost:${port}`
  })
  mcp = createHttpServer(config)
  await new Promise<void>((resolve) => mcp.server.listen(port, "127.0.0.1", resolve))
  openaiUrl = `${config.publicUrl}/openai/mcp`
})

after(async () => {
  await mcp.closeMcp()
  mcp.server.closeAllConnections()
  api.server.closeAllConnections()
  await Promise.all([
    new Promise((resolve) => mcp.server.close(resolve)),
    new Promise((resolve) => api.server.close(resolve))
  ])
})

async function connect(token = "good"): Promise<Client> {
  const client = new Client(
    { name: "chatgpt-test", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } }
  )
  await client.connect(
    new StreamableHTTPClientTransport(new URL(openaiUrl), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } }
    })
  )
  return client
}

interface ToolResult {
  isError?: boolean
  content: { text: string }[]
  structuredContent?: Record<string, unknown>
}

async function callTool(name: string, args: Record<string, unknown>, token = "good"): Promise<ToolResult> {
  const client = await connect(token)
  try {
    return (await client.callTool({ name, arguments: args })) as ToolResult
  } finally {
    await client.close()
  }
}

test("POST /openai/mcp without a bearer returns 401 pointing at /openai/mcp protected-resource metadata", async () => {
  const res = await fetch(openaiUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
  })
  assert.equal(res.status, 401)
  assert.equal(
    res.headers.get("www-authenticate"),
    `Bearer resource_metadata="${config.publicUrl}/.well-known/oauth-protected-resource/openai/mcp", scope="openid email offline_access"`
  )
})

test("GET /.well-known/oauth-protected-resource/openai/mcp advertises the /openai/mcp resource, issuer, and scopes", async () => {
  const res = await fetch(`${config.publicUrl}/.well-known/oauth-protected-resource/openai/mcp`)
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), {
    resource: `${config.publicUrl}/openai/mcp`,
    authorization_servers: ["https://issuer.example.test/auth/v1"],
    scopes_supported: ["openid", "email", "offline_access"],
    bearer_methods_supported: ["header"]
  })
})

test("GET and DELETE /openai/mcp return 405", async () => {
  for (const method of ["GET", "DELETE"]) {
    const res = await fetch(openaiUrl, { method, headers: { Authorization: "Bearer good" } })
    assert.equal(res.status, 405, method)
  }
})

test("/openai/mcp exposes exactly the 10 direct tools with explicit annotations, outputSchema, no generic executor, and no spec fetch", async () => {
  const beforeFetches = api.specFetches
  const client = await connect()
  const { tools } = await client.listTools()
  await client.close()

  assert.equal(api.specFetches, beforeFetches, "/openai/mcp never fetches /openapi.json")
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    [
      "build",
      "get_run",
      "get_workflow",
      "list_runs",
      "list_vault_entries",
      "list_workflows",
      "observe",
      "run",
      "stop_run",
      "whoami"
    ]
  )

  const expectedAnnotations: Record<string, { readOnlyHint: boolean; destructiveHint: boolean; openWorldHint: boolean }> = {
    whoami: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    list_workflows: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    get_workflow: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    run: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    observe: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    stop_run: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    list_runs: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    get_run: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    build: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    list_vault_entries: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  }

  for (const tool of tools) {
    assert.ok(tool.title, `${tool.name} has title`)
    assert.equal(tool.annotations?.title, tool.title, `${tool.name} annotations.title`)
    assert.ok(tool.description, `${tool.name} has description`)
    assert.ok(tool.outputSchema, `${tool.name} declares outputSchema`)
    assert.doesNotMatch(tool.description ?? "", /\b(call_read|call_write)\b/, `${tool.name} does not mention call_*`)
    assert.deepEqual(
      {
        readOnlyHint: tool.annotations?.readOnlyHint,
        destructiveHint: tool.annotations?.destructiveHint,
        openWorldHint: tool.annotations?.openWorldHint
      },
      expectedAnnotations[tool.name],
      `${tool.name} annotations`
    )
  }
})

test("list_workflows fetches compact summary rows and paginates with next_cursor when limit is reached", async () => {
  api.requests.length = 0
  const result = await callTool("list_workflows", { workspace_id: WORKSPACE, limit: 2 })
  assert.equal(result.isError, undefined)
  assert.equal(api.requests[0].path, "/workflows?view=summary&limit=2")
  assert.equal(api.requests[0].headers["x-workspace-id"], WORKSPACE)
  const out = result.structuredContent as { workflows: Record<string, unknown>[]; next_cursor?: string }
  assert.equal(out.workflows.length, 2)
  assert.equal(out.next_cursor, out.workflows[1].id)
  assert.deepEqual(Object.keys(out.workflows[0]).sort(), ["description", "folder_path", "id", "name", "updated_at"])
})

test("list_workflows uses /workflows/folders when search or folder is set", async () => {
  api.requests.length = 0
  const result = await callTool("list_workflows", { workspace_id: WORKSPACE, search: "invoice", folder: "Billing" })
  assert.equal(result.isError, undefined)
  assert.equal(api.requests[0].path, "/workflows/folders?page_size=50&search=invoice&folder_path=Billing")
  const out = result.structuredContent as { workflows: { id: string; name: string }[]; total: number }
  assert.equal(out.total, 1)
  assert.equal(out.workflows[0].id, INVOICE_WORKFLOW)
})

test("get_workflow returns name, description, version, input_schema, and vault_schema without node graphs or internal flags", async () => {
  api.requests.length = 0
  const result = await callTool("get_workflow", { workspace_id: WORKSPACE, workflow_id: INVOICE_WORKFLOW, version: "2.0.0" })
  assert.equal(result.isError, undefined)
  assert.deepEqual(
    api.requests.map((r) => r.path).sort(),
    [`/workflows/${INVOICE_WORKFLOW}`, `/workflows/${INVOICE_WORKFLOW}/metadata?version=2.0.0`]
  )
  assert.deepEqual(result.structuredContent, {
    workflow_id: INVOICE_WORKFLOW,
    name: "Download supplier invoices",
    description: "Logs into the supplier portal and downloads this month's invoices",
    folder_path: "Billing/Invoices",
    version: "2.0.0",
    input_schema: { type: "object", properties: { month: { type: "string", description: "YYYY-MM" } }, required: ["month"] },
    vault_schema: { supplier: { type: "credential", domain: "https://supplier.example.test" } }
  })
})

test("list_runs forwards filters and returns whitelisted summary fields with next_cursor", async () => {
  api.requests.length = 0
  const result = await callTool("list_runs", {
    workspace_id: WORKSPACE,
    status: "execution.failed",
    workflow_id: INVOICE_WORKFLOW,
    limit: 1
  })
  assert.equal(result.isError, undefined)
  assert.equal(
    api.requests[0].path,
    `/runs?limit=1&workflow_id=${INVOICE_WORKFLOW}&status=execution.failed`
  )
  const out = result.structuredContent as { runs: Record<string, unknown>[]; next_cursor?: string }
  assert.equal(out.runs.length, 1)
  assert.equal(out.runs[0].run_id, "run_5a3f")
  assert.equal(out.next_cursor, "2026-11-07T10:00:00Z")
  assert.deepEqual(Object.keys(out.runs[0]).sort(), [
    "created_at",
    "dry_run",
    "execution_end",
    "execution_start",
    "run_id",
    "status",
    "workflow_id"
  ])
})

test("get_run requires no workspace_id and strips internal telemetry and raw input_variables", async () => {
  api.requests.length = 0
  const result = await callTool("get_run", { run_id: "run_8f2c" })
  assert.equal(result.isError, undefined)
  assert.equal(api.requests[0].path, "/run/run_8f2c")
  assert.equal(api.requests[0].headers["x-workspace-id"], undefined)
  assert.deepEqual(result.structuredContent, {
    run_id: "run_8f2c",
    workflow_id: INVOICE_WORKFLOW,
    status: "execution.success",
    cumulative_duration: 160,
    session_retries: 0,
    created_at: "2026-11-08T15:10:00Z",
    finalized_at: "2026-11-08T15:12:41Z",
    details_expired: false,
    data: { invoices: [{ number: "INV-2041", total: 1820.5 }, { number: "INV-2042", total: 311 }] },
    errors: [],
    video_urls: [
      {
        url: "https://media.example.test/run_8f2c.mp4",
        expires_at: "2026-11-15T15:12:41Z"
      }
    ],
    screenshot_urls: [
      {
        url: "https://media.example.test/ss-1.png",
        node: "Download",
        is_error: false,
        expires_at: "2026-11-15T15:12:30Z"
      }
    ],
    file_urls: [
      {
        file_name: "inv-2041.pdf",
        url: "https://files.example.test/inv-2041.pdf",
        expires_at: "2026-11-15T15:12:35Z"
      }
    ]
  })
  assert.doesNotMatch(result.content[0].text, /should-not-echo|end_run|internal\.example\.test/)
})

test("stop_run posts to /run/:id/interrupt with workspace header and optional force query param", async () => {
  api.requests.length = 0
  const result = await callTool("stop_run", { workspace_id: WORKSPACE, run_id: "run_6b9e", force: true })
  assert.equal(result.isError, undefined)
  assert.equal(api.requests[0].method, "POST")
  assert.equal(api.requests[0].path, "/run/run_6b9e/interrupt?force=true")
  assert.equal(api.requests[0].headers["x-workspace-id"], WORKSPACE)
  assert.deepEqual(result.structuredContent, {
    run_id: "run_6b9e",
    stopped: true,
    status: "stopping",
    message: "Run interrupt triggered"
  })
})

test("list_vault_entries returns metadata-only references and supports case-insensitive domain filtering", async () => {
  api.requests.length = 0
  const result = await callTool("list_vault_entries", { workspace_id: WORKSPACE, domain: "SUPPLIER" })
  assert.equal(result.isError, undefined)
  assert.equal(api.requests[0].path, "/vault/summaries")
  assert.equal(api.requests[0].headers["x-workspace-id"], WORKSPACE)
  assert.deepEqual(result.structuredContent, {
    entries: [
      {
        permissioned_user_id: "billing-bot",
        domain: "https://supplier.example.test",
        display_name: "Supplier admin",
        updated_at: "2026-11-01T00:00:00Z"
      }
    ]
  })
})

test("/openai/mcp tools ask to reconnect on expired tokens and surface API 404 errors cleanly", async () => {
  const expired = await callTool("list_workflows", { workspace_id: WORKSPACE }, "expired")
  assert.equal(expired.isError, true)
  assert.match(expired.content[0].text, /Reconnect/)

  const missing = await callTool("stop_run", { workspace_id: WORKSPACE, run_id: "run_missing" })
  assert.equal(missing.isError, true)
  assert.match(missing.content[0].text, /404.*Run not found/)
  assert.doesNotMatch(missing.content[0].text, /Reconnect/)
})

// OpenAI's directory review rejects an app that points the model at generic discovery or
// execution tools. /openai/mcp shares build, run and observe with /mcp, so any text those
// tools hand the model there (descriptions, input hints, server instructions, next and
// statusMessage) must name only the 10 direct tools, never search, call_read, call_write or
// an API operation id such as vault.list_summaries or builder.end.
const GENERIC_TOOL_REFERENCE =
  /\bcall_(?:read|write)\b|\bcall with\b|\buse call\b|\b(?:use|call) search\b|\bsearch tool\b|\b(?:vault|builder|workflows|workspaces|runs|run)\.[a-z_]+\b/

function assertNoGenericToolReference(where: string, value: unknown): void {
  const text = typeof value === "string" ? value : JSON.stringify(value)
  const hit = GENERIC_TOOL_REFERENCE.exec(text ?? "")
  assert.equal(hit, null, `${where} mentions ${hit?.[0]}: ${text}`)
}

test("nothing /openai/mcp shows the model names search, call_read, call_write or an API operation id", async () => {
  const client = await connect()
  try {
    assertNoGenericToolReference("server instructions", client.getInstructions() ?? "")
    const { tools } = await client.listTools()
    for (const t of tools) assertNoGenericToolReference(`tool ${t.name}`, { description: t.description, inputSchema: t.inputSchema })

    const started = (await client.callTool({
      name: "build",
      arguments: { workspace_id: WORKSPACE, name: "Guard", start_url: "https://portal.example.test/login", message: "Sign in" }
    })) as ToolResult
    assert.ok(!started.isError, JSON.stringify(started))
    assertNoGenericToolReference("build start result", started.structuredContent)

    api.scriptTurn(STARTED_CONVERSATION, [
      {
        phase: "awaiting-human-input",
        turnId: "m-new",
        humanInput: {
          messageId: "q-guard",
          prompt: "Sign in",
          fields: [
            { name: "Portal login", variableName: "PORTAL_LOGIN", type: "auth" },
            { name: "MFA code", type: "secret" }
          ]
        }
      }
    ])
    const question = (await client.callTool({ name: "observe", arguments: { handle: started.structuredContent!.handle } })) as ToolResult
    assertNoGenericToolReference("observe on a login and secret question", question.structuredContent)

    const run = (await client.callTool({ name: "run", arguments: { workspace_id: WORKSPACE, workflow_id: INVOICE_WORKFLOW } })) as ToolResult
    assertNoGenericToolReference("run result", run.structuredContent)
  } finally {
    await client.close()
  }
})

// ChatGPT agents also end their turn mid-build, so the directory endpoint gets the same
// keep-observing instructions as /mcp; the guard test above keeps them free of call tools.
test("/openai/mcp tells the agent to observe until done, in the same turn", async () => {
  const client = await connect()
  try {
    const instructions = client.getInstructions() ?? ""
    assert.match(instructions, /Neither you nor the user is notified when a run or builder turn finishes/)
    assert.match(instructions, /until done is true/)
  } finally {
    await client.close()
  }
})
