import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { loadConfig, type Config } from "../dist/config.js"
import { createHttpServer, type McpHttpServer } from "../dist/http.js"
import { VERSION } from "../dist/tools/index.js"
import { createFakeApi, WORKSPACE, WORKSPACES, type FakeApi } from "./fake-api.ts"

const ERAS = [
  { era: "2025-11-25", negotiation: { mode: "legacy" as const } },
  { era: "2026-07-28", negotiation: { mode: { pin: "2026-07-28" } } }
]

// A stand-in for the CloudCruise API: accepts the token "good", records requests.
let api: FakeApi
let apiRequests: FakeApi["requests"]
let config: Config
let mcp: McpHttpServer
let mcpUrl: string

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return `http://localhost:${(server.address() as AddressInfo).port}`
}

async function startMcp(): Promise<{ instance: McpHttpServer; url: string }> {
  const instance = createHttpServer(config)
  return { instance, url: `${await listen(instance.server)}/mcp` }
}

before(async () => {
  api = createFakeApi()
  apiRequests = api.requests
  const apiUrl = await listen(api.server)
  // MCP_PUBLIC_URL must name the port before the server starts, so reserve one.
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
  mcpUrl = `${config.publicUrl}/mcp`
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

async function connect(
  url: string,
  negotiation: (typeof ERAS)[number]["negotiation"],
  token = "good"
): Promise<Client> {
  const client = new Client(
    { name: "test-client", version: "1.0.0" },
    { versionNegotiation: { mode: negotiation.mode } }
  )
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } }
    })
  )
  return client
}

function structured(result: unknown): Record<string, unknown> {
  return (result as { structuredContent: Record<string, unknown> }).structuredContent
}

test("POST /mcp without a bearer is 401 pointing at the resource metadata, with the scopes to request", async () => {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
  })
  assert.equal(res.status, 401)
  assert.equal(
    res.headers.get("www-authenticate"),
    `Bearer resource_metadata="${config.publicUrl}/.well-known/oauth-protected-resource/mcp", scope="openid email offline_access"`
  )
})

test("GET and DELETE /mcp are 405", async () => {
  for (const method of ["GET", "DELETE"]) {
    const res = await fetch(mcpUrl, { method, headers: { Authorization: "Bearer good" } })
    assert.equal(res.status, 405, method)
  }
})

test("/healthz is 200 without auth", async () => {
  const res = await fetch(`${config.publicUrl}/healthz`)
  assert.equal(res.status, 200)
})

test("protected-resource metadata names the /mcp resource, one issuer and the scopes, at both paths", async () => {
  for (const path of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp"
  ]) {
    const res = await fetch(`${config.publicUrl}${path}`)
    assert.equal(res.status, 200, path)
    assert.deepEqual(await res.json(), {
      resource: `${config.publicUrl}/mcp`,
      authorization_servers: ["https://issuer.example.test/auth/v1"],
      scopes_supported: ["openid", "email", "offline_access"],
      bearer_methods_supported: ["header"]
    })
  }
})

test("/.well-known/openai-apps-challenge returns the OpenAI domain verification token as plain text without auth", async () => {
  const res = await fetch(`${config.publicUrl}/.well-known/openai-apps-challenge`)
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type") ?? "", /^text\/plain/)
  assert.equal(await res.text(), "_xuKxsjKcvRKJpEynbjwmz8BTjtARm72yRZ8QqweEcQ")
})

test("a foreign Host header is rejected", async () => {
  const { request } = await import("node:http")
  const status = await new Promise<number>((resolve, reject) => {
    const req = request(
      mcpUrl,
      { method: "POST", headers: { Host: "evil.example", Authorization: "Bearer good" } },
      (res) => resolve(res.statusCode ?? 0)
    )
    req.on("error", reject)
    req.end("{}")
  })
  assert.equal(status, 403)
})

// The parts of the conformance scenarios server-stateless and caching that apply
// to this server; the rest of those scenarios need SDK fixture tools.
function modernToolsList(meta: Record<string, unknown>, version = "2026-07-28"): Promise<Response> {
  return fetch(mcpUrl, {
    method: "POST",
    headers: {
      Authorization: "Bearer good",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": version,
      "Mcp-Method": "tools/list"
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: meta } })
  })
}

test("[2026-07-28] tools/list carries caching hints", async () => {
  const res = await modernToolsList({
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {}
  })
  assert.equal(res.status, 200)
  const { result } = (await res.json()) as { result: { ttlMs?: unknown; cacheScope?: unknown } }
  assert.equal(typeof result.ttlMs, "number")
  assert.ok(result.cacheScope === "private" || result.cacheScope === "public")
})

test("[2026-07-28] a request whose _meta lacks clientCapabilities is 400 -32602", async () => {
  const res = await modernToolsList({ "io.modelcontextprotocol/protocolVersion": "2026-07-28" })
  assert.equal(res.status, 400)
  assert.equal(((await res.json()) as { error: { code: number } }).error.code, -32602)
})

test("[2026-07-28] an unsupported protocol version is 400 naming the supported ones", async () => {
  const res = await modernToolsList(
    {
      "io.modelcontextprotocol/protocolVersion": "2099-01-01",
      "io.modelcontextprotocol/clientCapabilities": {}
    },
    "2099-01-01"
  )
  assert.equal(res.status, 400)
  const { error } = (await res.json()) as { error: { data: { supported: string[] } } }
  assert.ok(error.data.supported.includes("2026-07-28"))
})

for (const { era, negotiation } of ERAS) {
  test(`[${era}] the server tells the agent to observe until done, in the same turn`, async () => {
    const client = await connect(mcpUrl, negotiation)
    const instructions = client.getInstructions() ?? ""
    assert.match(instructions, /Neither you nor the user is notified when a run or builder turn finishes/)
    assert.match(instructions, /keep calling it with the after value from each result until done is true/)
    assert.match(instructions, /never tell the user you will check back/)
    assert.match(instructions, /answer it, then call observe again/)
    assert.match(instructions, /enter_in_dashboard/)
    await client.close()
  })

  test(`[${era}] every tool has a title; only build, call_write and run may change data`, async () => {
    const client = await connect(mcpUrl, negotiation)
    const { tools } = await client.listTools()
    assert.deepEqual(tools.map((t) => t.name).sort(), ["build", "call_read", "call_write", "observe", "run", "search", "whoami"])
    const writers = ["build", "call_write", "run"]
    for (const tool of tools) {
      assert.ok(tool.title, `${tool.name} title`)
      // Claude's directory review reads the listing name from annotations.title, not the top-level title.
      assert.equal(tool.annotations?.title, tool.title, `${tool.name} annotations.title`)
      assert.equal(tool.annotations?.readOnlyHint, !writers.includes(tool.name), `${tool.name} readOnlyHint`)
      // OpenAI's plugin review rejects a tool unless all three hints are explicit booleans; MCP defaults would read a missing destructiveHint as true.
      for (const hint of ["readOnlyHint", "destructiveHint", "openWorldHint"] as const) {
        assert.equal(typeof tool.annotations?.[hint], "boolean", `${tool.name} ${hint} is explicit`)
      }
      assert.equal(tool.annotations?.destructiveHint, writers.includes(tool.name), `${tool.name} destructiveHint`)
    }
    for (const tool of tools.filter((t) => writers.includes(t.name))) {
      // Each can cause irreversible effects: build's builder acts in a live browser on real sites.
      assert.equal(tool.annotations?.destructiveHint, true, `${tool.name} destructiveHint`)
    }
    // build and run only act in a workspace. call_read and call_write take one for the operations that need it.
    for (const tool of tools.filter((t) => ["build", "run", "call_read", "call_write"].includes(t.name))) {
      const required = tool.inputSchema.required?.includes("workspace_id")
      assert.equal(required, !tool.name.startsWith("call_"), `${tool.name} workspace_id required`)
      assert.ok("workspace_id" in (tool.inputSchema.properties ?? {}), `${tool.name} takes workspace_id`)
    }
    // observe reads the workspace from its handle.
    for (const tool of tools.filter((t) => ["observe", "search", "whoami"].includes(t.name))) {
      assert.ok(!("workspace_id" in (tool.inputSchema.properties ?? {})), `${tool.name} takes no workspace_id`)
    }
    for (const tool of tools) {
      const alwaysLoad = tool._meta?.["anthropic/alwaysLoad"]
      assert.equal(alwaysLoad, ["build", "run", "observe"].includes(tool.name) ? true : undefined, `${tool.name} alwaysLoad`)
    }
    await client.close()
  })

  test(`[${era}] search's description lists the areas from the spec's tags`, async () => {
    const client = await connect(mcpUrl, negotiation)
    const { tools } = await client.listTools()
    assert.match(tools.find((t) => t.name === "search")!.description ?? "", /Areas: Workflows, Runs, Builder\./)
    await client.close()
  })

  test(`[${era}] whoami forwards the token and identifies the server`, async () => {
    apiRequests.length = 0
    const logged: string[] = []
    const realLog = console.log
    console.log = (...args: unknown[]) => logged.push(args.join(" "))
    const client = await connect(mcpUrl, negotiation)
    const result = await client.callTool({ name: "whoami", arguments: {} })
    console.log = realLog
    assert.ok(logged.length > 0, "request lines logged")
    assert.ok(!logged.some((line) => line.includes("good")), "token never logged")
    assert.deepEqual(structured(result), {
      user_id: "u1",
      email: "u1@example.test",
      workspaces: WORKSPACES.map(({ id, name, organization_name, role }) => ({ id, name, organization: organization_name, role }))
    })
    assert.deepEqual(apiRequests.map((r) => r.path).sort(), ["/me/workspaces", "/users/me"])
    for (const { headers } of apiRequests) {
      assert.equal(headers.authorization, "Bearer good")
      assert.equal(headers["x-cloudcruise-client"], `mcp/${VERSION}`)
      assert.equal(headers["x-workspace-id"], undefined)
      // Only 2026-07-28 clients send their name on every request.
      assert.equal(
        headers["x-cloudcruise-agent"],
        era === "2026-07-28" ? "test-client" : undefined
      )
    }
    await client.close()
  })

  test(`[${era}] whoami with a rejected token is a tool error asking to reconnect`, async () => {
    const client = await connect(mcpUrl, negotiation, "expired")
    const result = (await client.callTool({ name: "whoami", arguments: {} })) as {
      isError?: boolean
      content: { text: string }[]
    }
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /Reconnect/)
    assert.doesNotMatch(result.content[0].text, /expired|127\.0\.0\.1|localhost/)
    await client.close()
  })
}

interface ToolResult {
  isError?: boolean
  content: { text: string }[]
}

async function tool(name: string, args: Record<string, unknown>, token = "good"): Promise<ToolResult> {
  const client = await connect(mcpUrl, ERAS[1].negotiation, token)
  try {
    return (await client.callTool({ name, arguments: args })) as ToolResult
  } finally {
    await client.close()
  }
}

test("search returns tagged operations with input schemas and no output schemas", async () => {
  const result = await tool("search", { query: "show the last failed run" })
  const found = JSON.parse(result.content[0].text) as Record<string, unknown>[]

  assert.equal(found[0].name, "runs.list")
  assert.ok(found.length <= 5)
  assert.deepEqual(Object.keys(found[0]).sort(), ["description", "hints", "input", "name", "needs_workspace_id", "summary", "tool"])
  assert.equal(found[0].needs_workspace_id, true)
  assert.equal(found[0].tool, "call_read")
  assert.ok(!found.some((op) => ["workflows.delete"].includes(op.name as string)), "cli-only stays hidden")
  const input = found[0].input as { properties: Record<string, unknown> }
  assert.ok("status" in input.properties)
})

test("search names call_write for an operation that changes data", async () => {
  const result = await tool("search", { query: "start a run" })
  const found = JSON.parse(result.content[0].text) as { name: string; tool: string }[]
  assert.equal(found.find((op) => op.name === "runs.start")?.tool, "call_write")
})

for (const [name, operation, args, other] of [
  ["call_read", "runs.start", { body: { workflow_id: "6f1d2c3a-0b4e-4c5d-9e8f-1a2b3c4d5e6f", run_input_variables: {} } }, "call_write"],
  ["call_write", "workflows.list", {}, "call_read"]
] as const) {
  test(`${name} refuses ${operation} without sending it and names ${other}`, async () => {
    apiRequests.length = 0
    const result = await tool(name, { workspace_id: WORKSPACE, operation, arguments: args })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, new RegExp(`^${operation.replace(".", "\\.")} (only reads|changes) data: call it with ${other}\\. Nothing was sent\\.`))
    assert.equal(apiRequests.length, 0)
  })
}

test("search with no match says so", async () => {
  const result = await tool("search", { query: "zebra" })
  assert.equal(result.isError, undefined)
  assert.match(result.content[0].text, /No operations match/)
})

test("call_read runs an operation with the caller's token and returns its data", async () => {
  apiRequests.length = 0
  const result = await tool("call_read", { workspace_id: WORKSPACE,
    operation: "runs.list",
    arguments: { status: "execution.failed", limit: 1 }
  })

  assert.equal(result.isError, undefined)
  assert.deepEqual(
    JSON.parse(result.content[0].text).map((r: { session_id: string }) => r.session_id),
    ["run_7d1a"]
  )
  assert.equal(apiRequests.length, 1)
  assert.equal(apiRequests[0].path, "/runs?status=execution.failed&limit=1")
  assert.equal(apiRequests[0].headers.authorization, "Bearer good")
  assert.equal(apiRequests[0].headers["x-workspace-id"], WORKSPACE)
})

test("call_read acts in the workspace it is given", async () => {
  apiRequests.length = 0
  const other = WORKSPACES[1].id
  const result = await tool("call_read", { workspace_id: other, operation: "workflows.list" })
  assert.equal(result.isError, undefined)
  assert.deepEqual(apiRequests.map((r) => [r.path, r.headers["x-workspace-id"]]), [["/workflows", other]])
})

test("call_read with a workspace_id that isn't a UUID is an input error naming the field, and sends nothing", async () => {
  apiRequests.length = 0
  const result = await tool("call_read", { operation: "workflows.list", workspace_id: "billing" })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /Input validation error[\s\S]*workspace_id/)
  assert.equal(apiRequests.length, 0)
})

// PE-2769: an agent with no workspace id must be able to find one.
test("search shows that workspaces.list_mine needs no workspace_id", async () => {
  const result = await tool("search", { query: "list my workspaces" })
  const found = JSON.parse(result.content[0].text) as { name: string; needs_workspace_id: boolean }[]
  const mine = found.find((op) => op.name === "workspaces.list_mine")
  assert.ok(mine, "workspaces.list_mine found")
  assert.equal(mine.needs_workspace_id, false)
})

for (const [label, args] of [
  ["without workspace_id", { operation: "workspaces.list_mine" }],
  // What the model sent in the prod report: the API's guard 404s any unknown x-workspace-id.
  ["with a made-up workspace_id", { operation: "workspaces.list_mine", workspace_id: "00000000-0000-0000-0000-000000000000" }]
] as const) {
  test(`call_read workspaces.list_mine ${label} returns the user's workspaces, sent with no x-workspace-id`, async () => {
    apiRequests.length = 0
    const result = await tool("call_read", args)
    assert.equal(result.isError, undefined, result.content[0].text)
    assert.deepEqual(JSON.parse(result.content[0].text), WORKSPACES)
    assert.equal(apiRequests.length, 1)
    assert.equal(apiRequests[0].path, "/me/workspaces")
    assert.equal(apiRequests[0].headers["x-workspace-id"], undefined)
  })
}

test("call_read of a workspace operation without workspace_id names workspaces.list_mine, and sends nothing", async () => {
  apiRequests.length = 0
  const result = await tool("call_read", { operation: "workflows.list" })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /^workflows\.list acts in a workspace: pass workspace_id\. Call workspaces\.list_mine first/)
  assert.match(result.content[0].text, /whoami tool/)
  assert.equal(apiRequests.length, 0)
})

// The API answers 404 for a workspace the user can't reach, whether or not it exists (PE-2387). The agent
// must see the status, the code and the message naming the id, and no reconnect hint: signing in again won't help.
test("call_read in a workspace the user isn't in passes the API's 404, code and message through", async () => {
  const workspace = "0f0e0d0c-0b0a-4908-8706-050403020100"
  const result = await tool("call_read", { workspace_id: workspace, operation: "workflows.list" })
  assert.equal(result.isError, true)
  assert.match(
    result.content[0].text,
    new RegExp(`workflows\\.list failed \\(404 NOT_FOUND\\): Workspace ${workspace} not found or you don't have access`)
  )
  assert.doesNotMatch(result.content[0].text, /Reconnect/)
})

test("call_write sends the body for a write", async () => {
  apiRequests.length = 0
  const body = { workflow_id: "6f1d2c3a-0b4e-4c5d-9e8f-1a2b3c4d5e6f", run_input_variables: { month: "2026-10" } }
  const result = await tool("call_write", { workspace_id: WORKSPACE, operation: "runs.start", arguments: { body } })

  const { session_id } = JSON.parse(result.content[0].text)
  assert.match(session_id, /^run_/)
  assert.deepEqual(apiRequests.map((r) => [r.method, r.path, r.body]), [["POST", "/run", body]])
  const run = await tool("call_read", { workspace_id: WORKSPACE, operation: "runs.get", arguments: { session_id } })
  assert.equal(JSON.parse(run.content[0].text).status, "execution.queued")
})

test("call_write with no content from the API says it is done", async () => {
  const result = await tool("call_write", { workspace_id: WORKSPACE,
    operation: "builder.message",
    arguments: { session_id: "b1", body: { message: "Add a login step" } }
  })
  assert.equal(result.isError, undefined)
  assert.match(result.content[0].text, /^Done\./)
})

test("call_write refuses an operation not tagged for mcp without sending it", async () => {
  apiRequests.length = 0
  for (const operation of ["workflows.delete", "vault.create", "nope"]) {
    const result = await tool("call_write", { workspace_id: WORKSPACE, operation, arguments: { workflow_id: "x" } })
    assert.equal(result.isError, true, operation)
    assert.match(result.content[0].text, new RegExp(`No operation named ${operation}`))
  }
  assert.equal(apiRequests.length, 0)
})

test("call_read with arguments that don't fit returns the schema without sending", async () => {
  apiRequests.length = 0
  const result = await tool("call_read", { workspace_id: WORKSPACE, operation: "runs.get", arguments: { id: "run_8f2c" } })

  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /unknown argument `id`.*missing `session_id`.*Schema:/)
  assert.equal(apiRequests.length, 0)
})

test("call_read passes the API's error through", async () => {
  const notFound = await tool("call_read", { workspace_id: WORKSPACE, operation: "runs.get", arguments: { session_id: "run_0000" } })
  assert.equal(notFound.isError, true)
  assert.match(notFound.content[0].text, /runs\.get failed \(404\): Run not found/)
})

for (const [token, expected] of [
  ["expired", /Reconnect the CloudCruise connector/],
  ["noprivs", /\(401\): Missing privileges/],
  ["mfa", /\(403\): MFA challenge required/]
] as const) {
  test(`call_read with token "${token}" says ${expected}`, async () => {
    const result = await tool("call_read", { workspace_id: WORKSPACE, operation: "workflows.list" }, token)
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, expected)
    if (token !== "expired") assert.doesNotMatch(result.content[0].text, /Reconnect/)
  })

  test(`whoami with token "${token}" says ${expected}`, async () => {
    const result = await tool("whoami", {}, token)
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, token === "expired" ? expected : /Missing privileges|MFA challenge required/)
  })
}

test("requests with different tokens share one spec fetch", async () => {
  const before = api.specFetches
  await Promise.all([tool("search", { query: "workflows" }), tool("search", { query: "runs" }, "noprivs")])
  // The spec was fetched when the server first started; within the TTL, no request fetches it again.
  assert.equal(api.specFetches, before)
  assert.ok(before >= 1)
})

test("a request the client aborts is still logged, as unfinished", async () => {
  const own = await startMcp()
  // A run that never changes holds observe until the client gives up.
  api.scriptRun("run_held", [{ status: "execution.start" }])
  const handle = `v1:run:${WORKSPACE}:run_held`
  const logged: string[] = []
  const realLog = console.log
  console.log = (...args: unknown[]) => logged.push(args.join(" "))
  try {
    const controller = new AbortController()
    const call = fetch(own.url, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: "Bearer good",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": "observe"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "observe",
          arguments: { handle, after: "r0.start" },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {}
          }
        }
      })
    })
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(logged.length, 0, "nothing logged while observe waits")
    controller.abort()
    await assert.rejects(call)
    await new Promise((resolve) => setTimeout(resolve, 300))
  } finally {
    console.log = realLog
  }
  const lines = logged.map((line) => JSON.parse(line) as Record<string, unknown>)
  assert.equal(lines.length, 1, "logged once")
  assert.equal(lines[0].path, "/mcp")
  assert.equal(lines[0].finished, false)
  await own.instance.closeMcp()
  own.instance.server.closeAllConnections()
  await new Promise((resolve) => own.instance.server.close(resolve))
})

test("a normal request is logged once, as finished", async () => {
  const logged: string[] = []
  const realLog = console.log
  console.log = (...args: unknown[]) => logged.push(args.join(" "))
  try {
    await fetch(`${config.publicUrl}/healthz`).then((res) => res.text())
    await new Promise((resolve) => setTimeout(resolve, 100))
  } finally {
    console.log = realLog
  }
  const lines = logged.map((line) => JSON.parse(line) as Record<string, unknown>)
  assert.equal(lines.length, 1)
  assert.equal(lines[0].status, 200)
  assert.equal(lines[0].finished, true)
})

test("startup fails naming a missing variable", () => {
  const run = spawnSync(process.execPath, [new URL("../dist/main.js", import.meta.url).pathname], {
    env: { PATH: process.env.PATH, CLOUDCRUISE_API_BASE_URL: "https://api.example.test" },
    encoding: "utf8"
  })
  assert.equal(run.status, 1)
  assert.match(run.stderr, /CLOUDCRUISE_OAUTH_ISSUER is required/)
})

test("config rejects URLs fetch can't use", () => {
  const env = {
    CLOUDCRUISE_OAUTH_ISSUER: "https://issuer.example.test",
    MCP_PUBLIC_URL: "https://mcp.example.test"
  }
  assert.throws(
    () => loadConfig({ ...env, CLOUDCRUISE_API_BASE_URL: "ftp://api.example.test" }),
    /must be an http or https URL/
  )
  assert.throws(
    () => loadConfig({ ...env, CLOUDCRUISE_API_BASE_URL: "https://u:p@api.example.test" }),
    /must not contain credentials/
  )
})

test("config rejects a trailing slash", () => {
  assert.throws(
    () =>
      loadConfig({
        CLOUDCRUISE_API_BASE_URL: "https://api.example.test/",
        CLOUDCRUISE_OAUTH_ISSUER: "https://issuer.example.test",
        MCP_PUBLIC_URL: "https://mcp.example.test"
      }),
    /CLOUDCRUISE_API_BASE_URL must have no trailing slash/
  )
})

test("config derives the dashboard from a deployed API host, and takes an explicit one", () => {
  const env = { CLOUDCRUISE_OAUTH_ISSUER: "https://issuer.example.test", MCP_PUBLIC_URL: "https://mcp.example.test" }
  const app = (api: string, override?: string) =>
    loadConfig({ ...env, CLOUDCRUISE_API_BASE_URL: api, ...(override ? { CLOUDCRUISE_APP_URL: override } : {}) }).appUrl
  assert.equal(app("https://api.cloudcruise.com"), "https://app.cloudcruise.com")
  assert.equal(app("https://staging-api.cloudcruise.app"), "https://staging.cloudcruise.app")
  assert.equal(app("https://dev-api.cloudcruise.app"), "https://dev.cloudcruise.app")
  // No guess for a host that names no dashboard: results then carry no links.
  assert.equal(app("http://localhost:27980"), undefined)
  assert.equal(app("http://localhost:27980", "http://localhost:3000"), "http://localhost:3000")
  assert.throws(() => app("https://api.cloudcruise.com", "http://localhost:3000/"), /CLOUDCRUISE_APP_URL must have no trailing slash/)
})
