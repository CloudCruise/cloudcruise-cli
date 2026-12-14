import { afterEach, test } from "node:test"
import assert from "node:assert/strict"
import { CallError, SpecCache, Strata, StrataClient } from "../dist/index.js"
import { BASE, editOperation, fakeBackend, setup } from "./helpers.ts"

const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
})

const START = { body: { workflow_id: "wf-1", run_input_variables: { name: "Ada" } } }

async function callError(promise: Promise<unknown>): Promise<CallError> {
  const err = await promise.then(
    () => assert.fail("expected the call to throw"),
    (e: unknown) => e
  )
  assert.ok(err instanceof CallError, `expected CallError, got ${String(err)}`)
  for (const word of ["etag", "version", "snapshot", "cache", BASE.toLowerCase()]) {
    assert.equal(err.message.toLowerCase().includes(word), false, `message mentions "${word}": ${err.message}`)
  }
  return err
}

// Spec cache

test("uses the spec for the TTL, then revalidates with If-None-Match", async () => {
  const backend = fakeBackend()
  const { strata, clock } = setup()

  await strata.search("workflow")
  clock.now = 299_999
  await strata.search("workflow")
  assert.equal(backend.specRequests.length, 1)
  assert.equal(backend.specRequests[0].has("if-none-match"), false)
  assert.equal(backend.specRequests[0].has("authorization"), false)
  assert.equal(backend.specRequests[0].get("x-cloudcruise-client"), "test/1.0.0")

  clock.now = 300_000
  await strata.search("workflow")
  assert.equal(backend.specRequests.length, 2)
  assert.equal(backend.specRequests[1].get("if-none-match"), 'W/"v1"')
})

test("a 304 keeps the spec; a 200 replaces it", async () => {
  const backend = fakeBackend()
  const { strata, clock } = setup()

  assert.deepEqual((await strata.search("runs.get")).map((o) => o.name)[0], "runs.get")

  clock.now = 300_000
  assert.equal((await strata.search("runs.get"))[0].name, "runs.get")
  assert.equal(backend.specRequests.length, 2)

  backend.spec = editOperation(backend.spec, "/run/{sessionId}", "get", (op) => {
    op["x-strata-surfaces"] = ["cli"]
  })
  backend.etag = 'W/"v2"'
  clock.now = 600_000
  const found = (await strata.search("runs.get")).map((o) => o.name)
  assert.equal(found.includes("runs.get"), false)
})

test("concurrent cold requests share one spec fetch", async () => {
  const backend = fakeBackend()
  const specs = new SpecCache({ client: "test/1.0.0" })

  await Promise.all(
    Array.from({ length: 10 }, (_, i) => setup({ specs, token: `user-${i}` }).strata.search("workflow"))
  )

  assert.equal(backend.specRequests.length, 1)
})

test("a failed refresh keeps serving the old spec and retries after 30 s", async () => {
  const backend = fakeBackend()
  const { strata, clock } = setup()
  await strata.search("workflow")

  backend.specFailure = 503
  clock.now = 300_000
  assert.equal((await strata.search("list workflows"))[0].name, "workflows.list")
  clock.now = 329_999
  await strata.search("workflow")
  assert.equal(backend.specRequests.length, 2)

  backend.specFailure = "throw"
  clock.now = 330_000
  assert.equal((await strata.search("list workflows"))[0].name, "workflows.list")
  assert.equal(backend.specRequests.length, 3)
})

test("with no spec yet and the fetch failing, search finds nothing and call is unavailable", async () => {
  const backend = fakeBackend()
  backend.specFailure = "throw"
  const { strata, clock } = setup()

  assert.deepEqual(await strata.search("list workflows"), [])
  const err = await callError(strata.call("workflows.list", {}))
  assert.equal(err.kind, "unavailable")
  assert.equal(err.message, "Could not reach the CloudCruise API for workflows.list.")
  assert.equal(backend.apiCalls.length, 0)
  assert.equal(backend.specRequests.length, 1)

  backend.specFailure = undefined
  clock.now = 29_999
  assert.deepEqual(await strata.search("list workflows"), [])
  assert.equal(backend.specRequests.length, 1)

  clock.now = 30_000
  assert.equal((await strata.search("list workflows"))[0].name, "workflows.list")
  await strata.call("workflows.list", {})
  assert.equal(backend.apiCalls.length, 1)
})

test("two callers on one cache send their own tokens and fetch the spec once", async () => {
  const backend = fakeBackend()
  const specs = new SpecCache({ client: "test/1.0.0" })
  const a = setup({ specs, token: "token-a" }).strata
  const b = setup({ specs, token: "token-b" }).strata

  await Promise.all([a.call("workflows.list", {}), b.call("workflows.list", {})])

  assert.equal(backend.specRequests.length, 1)
  assert.deepEqual(
    backend.apiCalls.map((c) => c.headers.get("authorization")).sort(),
    ["Bearer token-a", "Bearer token-b"]
  )
})

test("during an outage, revalidation waits out the retry interval too", async () => {
  const backend = fakeBackend()
  const { strata, clock } = setup()
  await strata.search("workflow")

  backend.specFailure = "throw"
  backend.api = () => Response.json({ message: "Workflow not found" }, { status: 404 })
  clock.now = 300_000
  for (let i = 0; i < 5; i++) {
    assert.equal((await callError(strata.call("workflows.get", { workflowId: "w" }))).kind, "api_error")
  }
  assert.equal(backend.specRequests.length, 2)

  clock.now = 330_000
  await callError(strata.call("workflows.get", { workflowId: "w" }))
  assert.equal(backend.specRequests.length, 3)
})

test("a spec fetch that hangs times out and the old spec is kept", { timeout: 2000 }, async () => {
  const backend = fakeBackend()
  const clock = { now: 0 }
  const specs = new SpecCache({ client: "test/1.0.0", now: () => clock.now, timeoutMs: 20 })
  const { strata } = setup({ specs })
  await strata.search("workflow")

  const fake = globalThis.fetch
  globalThis.fetch = ((input: string, init: RequestInit = {}) =>
    String(input).endsWith("/openapi.json")
      ? new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason)))
      : fake(input, init)) as typeof fetch
  clock.now = 300_000

  assert.equal((await strata.search("list workflows"))[0].name, "workflows.list")
  assert.equal(backend.specRequests.length, 1)
})

// Building the request

test("sends the method, path, query and body with the caller's headers", async () => {
  const backend = fakeBackend()
  backend.api = () => Response.json({ session_id: "s-1" }, { status: 202 })
  const { strata } = setup()

  const result = await strata.call("runs.start", START)

  assert.deepEqual(result, { status: 202, data: { session_id: "s-1" } })
  assert.equal(backend.apiCalls[0].method, "POST")
  assert.equal(backend.apiCalls[0].url, `${BASE}/run`)
  assert.deepEqual(backend.apiCalls[0].body, START.body)
  assert.equal(backend.apiCalls[0].headers.get("authorization"), "Bearer tok")
  assert.equal(backend.apiCalls[0].headers.get("content-type"), "application/json")
})

test("encodes path values and repeats array query values", async () => {
  const backend = fakeBackend()
  const { strata } = setup()

  await strata.call("workflows.get", { workflowId: "a/b c" })
  await strata.call("workflows.list", { limit: 5, tags: ["x", "y z"] })

  assert.equal(backend.apiCalls[0].url, `${BASE}/workflows/a%2Fb%20c`)
  assert.equal(backend.apiCalls[1].url, `${BASE}/workflows?limit=5&tags=x&tags=y+z`)
  assert.equal(backend.apiCalls[1].body, undefined)
})

test("x-strata-defaults fill in left-out query parameters and show as the schema default; a value the caller sends wins", async () => {
  const backend = fakeBackend()
  backend.spec = editOperation(backend.spec, "/workflows", "get", (op) => {
    op["x-strata-defaults"] = { limit: 50 }
  })
  const { strata } = setup()

  const [op] = await strata.search("workflows.list")
  assert.equal(op.name, "workflows.list")
  assert.deepEqual((op.input.properties as any).limit, {
    type: "integer",
    description: "Most workflows to return.",
    default: 50
  })

  await strata.call("workflows.list", {})
  await strata.call("workflows.list", { limit: 5 })
  assert.equal(backend.apiCalls[0].url, `${BASE}/workflows?limit=50`)
  assert.equal(backend.apiCalls[1].url, `${BASE}/workflows?limit=5`)
})

test("a default on a required query parameter makes it optional for the caller, and the default is sent", async () => {
  const backend = fakeBackend()
  backend.spec = editOperation(backend.spec, "/workflows", "get", (op) => {
    op.parameters[0].required = true
    op["x-strata-defaults"] = { limit: 50 }
  })
  const { strata } = setup()

  const [op] = await strata.search("workflows.list")
  assert.equal(((op.input.required as string[] | undefined) ?? []).includes("limit"), false)
  await strata.call("workflows.list", {})
  assert.equal(backend.apiCalls[0].url, `${BASE}/workflows?limit=50`)
})

test("a query default never makes a path parameter of the same name optional, so call can't send undefined in the path", async () => {
  const backend = fakeBackend()
  backend.spec = editOperation(backend.spec, "/workflows/{workflowId}", "get", (op) => {
    op.parameters = [
      ...(op.parameters ?? []),
      { name: "workflowId", in: "query", required: false, schema: { type: "string" } }
    ]
    op["x-strata-defaults"] = { workflowId: "wf-default" }
  })
  const { strata } = setup()

  const [op] = await strata.search("workflows.get")
  assert.ok((op.input.required as string[]).includes("workflowId"))
  const err = await callError(strata.call("workflows.get", {}))
  assert.equal(err.kind, "invalid_arguments")
  assert.equal(backend.apiCalls.length, 0)
})

test("x-strata-defaults for a name that is not a query parameter, or a non-scalar value, are ignored", async () => {
  const backend = fakeBackend()
  backend.spec = editOperation(backend.spec, "/workflows/{workflowId}", "get", (op) => {
    op["x-strata-defaults"] = { workflowId: "wf-default", view: "summary" }
  })
  backend.spec = editOperation(backend.spec, "/workflows", "get", (op) => {
    op["x-strata-defaults"] = { tags: ["x"] }
  })
  const { strata } = setup()

  await strata.call("workflows.get", { workflowId: "wf-1" })
  await strata.call("workflows.list", {})
  assert.equal(backend.apiCalls[0].url, `${BASE}/workflows/wf-1`)
  assert.equal(backend.apiCalls[1].url, `${BASE}/workflows`)
})

test("a 204 returns no data; a text body returns text", async () => {
  const backend = fakeBackend()
  const { strata } = setup({ surface: "cli" })

  backend.api = () => new Response(null, { status: 204 })
  assert.deepEqual(await strata.call("workflows.delete", { workflowId: "w" }), { status: 204, data: undefined })

  backend.api = () => new Response("ok", { status: 200 })
  assert.deepEqual(await strata.call("workflows.get", { workflowId: "w" }), { status: 200, data: "ok" })
})

// Checks before sending

test("rejects arguments that don't fit the shape without sending", async () => {
  const backend = fakeBackend()
  const { strata } = setup()

  const cases: [string, unknown, string][] = [
    ["runs.start", {}, "missing `body`"],
    ["runs.start", { ...START, session: "x" }, "unknown argument `session`"],
    ["workflows.get", {}, "missing `workflowId`"],
    ["workflows.get", { workflowId: { id: 1 } }, "`workflowId` must be a string or number"],
    ["workflows.list", { tags: [{}] }, "`tags` must be a string, number, boolean or a list of them"],
    ["workflows.list", { body: {} }, "unknown argument `body`"],
    ["workflows.list", null, "arguments must be an object"],
    ["workflows.get", { workflowId: ".." }, '`workflowId` can\'t be ".."'],
    ["workflows.get", { workflowId: "." }, '`workflowId` can\'t be "."'],
    ["workflows.get", { workflowId: "" }, '`workflowId` can\'t be ""'],
    ["workflows.get", { workflowId: "a\uD800b" }, "`workflowId` contains characters that can't go in a URL"],
    ["workflows.list", { toString: 1 }, "unknown argument `toString`"],
    ["workflows.list", { constructor: 1 }, "unknown argument `constructor`"]
  ]
  for (const [name, args, problem] of cases) {
    const err = await callError(strata.call(name, args))
    assert.equal(err.kind, "invalid_arguments", name)
    assert.ok(err.message.includes(problem), err.message)
    assert.ok(err.message.includes("Schema: {"), err.message)
  }
  assert.equal(backend.apiCalls.length, 0)
})

test("leaves value checks to the API", async () => {
  const backend = fakeBackend()
  const { strata } = setup()

  await strata.call("runs.start", { body: { workflow_id: 42, priority_level: "MID" } })

  assert.equal(backend.apiCalls.length, 1)
})

test("an unknown name is refreshed once, then reported", async () => {
  const backend = fakeBackend()
  const { strata } = setup()

  const err = await callError(strata.call("runs.strat", {}))

  assert.equal(err.kind, "unknown_operation")
  assert.equal(err.message, "No operation named runs.strat. Search for it.")
  assert.equal(backend.specRequests.length, 2)
  assert.equal(backend.apiCalls.length, 0)
})

test("an operation added since the last fetch is found and sent once", async () => {
  const backend = fakeBackend()
  const { strata } = setup()
  await strata.search("workflow")

  backend.spec = editOperation(backend.spec, "/users/me", "get", (op) => {
    op["x-strata-surfaces"] = ["mcp"]
    op["x-strata-name"] = "users.me"
  })
  backend.etag = 'W/"v2"'
  await strata.call("users.me", {})

  assert.equal(backend.apiCalls.length, 1)
})

test("operations tagged for another surface, [] or nothing can't be called", async () => {
  const backend = fakeBackend()
  const { strata } = setup()

  for (const name of ["workflows.delete", "vault.create", "users.me"]) {
    assert.equal((await callError(strata.call(name, {}))).kind, "unknown_operation")
  }
  assert.equal(backend.apiCalls.length, 0)
})

test("readOnly refuses a write without sending it and allows a read", async () => {
  const backend = fakeBackend()
  const { strata } = setup()

  const err = await callError(strata.call("runs.start", START, { readOnly: true }))
  assert.equal(err.kind, "not_read_only")
  assert.equal(backend.apiCalls.length, 0)

  await strata.call("workflows.list", {}, { readOnly: true })
  assert.equal(backend.apiCalls.length, 1)
})

test("writeOnly refuses a read without sending it and allows a write", async () => {
  const backend = fakeBackend()
  const { strata } = setup()

  const err = await callError(strata.call("workflows.list", {}, { writeOnly: true }))
  assert.equal(err.kind, "read_only")
  assert.equal(backend.apiCalls.length, 0)

  await strata.call("runs.start", START, { writeOnly: true })
  assert.equal(backend.apiCalls.length, 1)
})

// Drift and API errors

test("a 4xx after the operation changed reports the new schema and does not retry", async () => {
  const backend = fakeBackend()
  const { strata } = setup()
  await strata.search("runs.start")

  backend.spec = editOperation(backend.spec, "/run", "post", (op) => {
    op.requestBody.content["application/json"].schema = {
      type: "object",
      required: ["workflow"],
      properties: { workflow: { type: "string" } }
    }
  })
  backend.etag = 'W/"v2"'
  backend.api = () => Response.json({ message: ["property workflow_id should not exist"] }, { status: 400 })

  const err = await callError(strata.call("runs.start", START))

  assert.equal(err.kind, "api_changed")
  assert.ok(err.message.startsWith("runs.start changed since you looked it up."), err.message)
  assert.ok(err.message.includes('"required":["workflow"]'), err.message)
  assert.deepEqual(err.operation?.input.required, ["body"])
  assert.equal(backend.apiCalls.length, 1)
  assert.equal(backend.specRequests.at(-1)?.get("if-none-match"), 'W/"v1"')
})

test("a 4xx after the operation was removed says so", async () => {
  const backend = fakeBackend()
  const { strata } = setup()
  await strata.search("runs.start")

  backend.spec = editOperation(backend.spec, "/run", "post", (op) => {
    op["x-strata-surfaces"] = []
  })
  backend.etag = 'W/"v2"'
  backend.api = () => new Response("Not Found", { status: 404 })

  const err = await callError(strata.call("runs.start", START))

  assert.equal(err.kind, "api_changed")
  assert.equal(err.message, "runs.start no longer exists. Search again.")
})

test("a 400 with the operation unchanged passes the API's message with the schema", async () => {
  const backend = fakeBackend()
  const { strata } = setup()
  backend.api = () =>
    Response.json(
      { statusCode: 400, message: ["workflow_id must be a string", "priority_level must be HIGH or LOW"] },
      { status: 400 }
    )

  const err = await callError(strata.call("runs.start", START))

  assert.equal(err.kind, "api_error")
  assert.equal(err.status, 400)
  assert.ok(
    err.message.startsWith(
      "The API rejected the arguments for runs.start (400): workflow_id must be a string; priority_level must be HIGH or LOW. Schema: {"
    ),
    err.message
  )
  assert.equal(backend.specRequests.length, 2)
  assert.equal(backend.apiCalls.length, 1)
})

test("a change to another operation is not reported as a change", async () => {
  const backend = fakeBackend()
  const { strata } = setup()
  await strata.search("runs.start")

  backend.spec = editOperation(backend.spec, "/workflows", "get", (op) => {
    op.parameters = []
  })
  backend.etag = 'W/"v2"'
  backend.api = () => Response.json({ message: "bad" }, { status: 422 })

  assert.equal((await callError(strata.call("runs.start", START))).kind, "api_error")
})

test("a 401 or 403 passes the API's message without checking the spec", async () => {
  const backend = fakeBackend()
  const { strata } = setup()
  await strata.search("runs.start")
  // Even with the operation changed, an auth failure isn't reported as a change.
  backend.spec = editOperation(backend.spec, "/run", "post", (op) => {
    op.requestBody.content["application/json"].schema = { type: "object", properties: {} }
  })
  backend.etag = 'W/"v2"'

  for (const [status, message] of [[401, "Invalid or expired token"], [403, "MFA challenge required"]] as const) {
    backend.api = () => Response.json({ message }, { status })
    const specRequests = backend.specRequests.length

    const err = await callError(strata.call("runs.start", START))

    assert.equal(err.kind, "api_error")
    assert.equal(err.status, status)
    assert.equal(err.message, `runs.start failed (${status}): ${message}`)
    assert.equal(backend.specRequests.length, specRequests)
  }
})

test("other 4xx return the API's message without a schema", async () => {
  const backend = fakeBackend()
  const { strata } = setup()
  backend.api = () => Response.json({ message: "Workflow not found" }, { status: 404 })

  const err = await callError(strata.call("workflows.get", { workflowId: "w" }))

  assert.equal(err.kind, "api_error")
  assert.equal(err.status, 404)
  assert.equal(err.message, "workflows.get failed (404): Workflow not found")
  assert.equal(err.operation, undefined)
})

// The API's machine code tells an agent which kind of failure it hit (NOT_FOUND vs FORBIDDEN), so it travels
// with the status in the message and on the error.
test("an error with a code carries it in the message and on the error", async () => {
  const backend = fakeBackend()
  const { strata } = setup()
  backend.api = () =>
    Response.json({ message: "Workspace w not found or you don't have access", code: "NOT_FOUND" }, { status: 404 })

  const err = await callError(strata.call("workflows.get", { workflowId: "w" }))

  assert.equal(err.status, 404)
  assert.equal(err.code, "NOT_FOUND")
  assert.equal(err.message, "workflows.get failed (404 NOT_FOUND): Workspace w not found or you don't have access")
})

test("a 5xx does not check the spec", async () => {
  const backend = fakeBackend()
  const { strata } = setup()
  backend.api = () => new Response("", { status: 502 })

  const err = await callError(strata.call("workflows.list", {}))

  assert.equal(err.kind, "api_error")
  assert.equal(err.message, "workflows.list failed (502): no details")
  assert.equal(backend.specRequests.length, 1)
})

test("a shape error against a changed operation reports the change, without sending", async () => {
  const backend = fakeBackend()
  const { strata } = setup()
  await strata.search("runs.start")

  backend.spec = editOperation(backend.spec, "/run", "post", (op) => {
    op.parameters = [{ name: "preview", in: "query", required: false, schema: { type: "boolean" } }]
  })
  backend.etag = 'W/"v2"'

  const err = await callError(strata.call("runs.start", { ...START, dry: true }))

  assert.equal(err.kind, "api_changed")
  assert.ok(err.message.includes('"preview"'), err.message)
  assert.equal(backend.apiCalls.length, 0)
})

test("arguments that fit the operation as it is now are sent", async () => {
  const backend = fakeBackend()
  const { strata } = setup()
  await strata.search("runs.start")

  backend.spec = editOperation(backend.spec, "/run", "post", (op) => {
    op.parameters = [{ name: "preview", in: "query", required: false, schema: { type: "boolean" } }]
  })
  backend.etag = 'W/"v2"'
  await strata.call("runs.start", { ...START, preview: true })

  assert.equal(backend.apiCalls.length, 1)
  assert.equal(backend.apiCalls[0].url, `${BASE}/run?preview=true`)
})

test("a network failure is unavailable, and warns that a write may have run", async () => {
  const backend = fakeBackend()
  const { strata } = setup()
  backend.api = () => {
    throw new TypeError("fetch failed")
  }

  const write = await callError(strata.call("runs.start", START))
  const read = await callError(strata.call("workflows.list", {}))

  assert.equal(write.kind, "unavailable")
  assert.equal(
    write.message,
    "Could not reach the CloudCruise API for runs.start. It may have run; check before calling it again."
  )
  assert.equal(read.message, "Could not reach the CloudCruise API for workflows.list.")
  assert.equal(backend.apiCalls.length, 2)
})

// Workspace scope

test("search shows each operation's scope; no x-strata-scope reads as workspace", async () => {
  fakeBackend()
  const { strata } = setup()

  const [mine] = await strata.search("workspaces.list_mine")
  const [list] = await strata.search("workflows.list")
  const [steps] = await strata.search("runs.steps")

  assert.equal(mine.name, "workspaces.list_mine")
  assert.equal(mine.scope, "user")
  assert.equal(list.scope, "workspace")
  assert.equal(steps.scope, "workspace")
})

test("an unknown x-strata-scope reads as workspace", async () => {
  const backend = fakeBackend()
  backend.spec = editOperation(backend.spec, "/me/workspaces", "get", (op) => {
    op["x-strata-scope"] = "organization"
  })
  const { strata } = setup()

  const [mine] = await strata.search("workspaces.list_mine")

  assert.equal(mine.scope, "workspace")
})

test("a workspace operation from a bearer caller with no workspace is refused without sending", async () => {
  const backend = fakeBackend()
  const { strata } = setup({ workspaceId: null })

  const err = await callError(strata.call("workflows.list", {}))

  assert.equal(err.kind, "workspace_required")
  assert.match(err.message, /workflows\.list acts in a workspace/)
  assert.equal(err.operation?.name, "workflows.list")
  assert.equal(backend.apiCalls.length, 0)
})

test("a workspace operation from an API key with no workspace is sent: the key carries its workspace", async () => {
  const backend = fakeBackend()
  const specs = new SpecCache({ client: "test/1.0.0" })
  const client = new StrataClient({ baseUrl: BASE, token: "key", authScheme: "api-key", client: "test/1.0.0" })

  await new Strata({ client, surface: "mcp", specs }).call("workflows.list", {})

  assert.equal(backend.apiCalls.length, 1)
  assert.equal(backend.apiCalls[0].headers.has("x-workspace-id"), false)
})

test("a user operation is sent without x-workspace-id, with or without a workspace", async () => {
  const backend = fakeBackend()

  await setup({ workspaceId: null }).strata.call("workspaces.list_mine", {})
  await setup({ workspaceId: "00000000-0000-0000-0000-000000000000" }).strata.call("workspaces.list_mine", {})

  assert.equal(backend.apiCalls.length, 2)
  for (const call of backend.apiCalls) {
    assert.equal(call.url, `${BASE}/me/workspaces`)
    assert.equal(call.headers.has("x-workspace-id"), false)
    assert.equal(call.headers.get("authorization"), "Bearer tok")
  }
})

test("a workspace operation sends the caller's workspace", async () => {
  const backend = fakeBackend()

  await setup({ workspaceId: "ws-9" }).strata.call("workflows.list", {})

  assert.equal(backend.apiCalls[0].headers.get("x-workspace-id"), "ws-9")
})

test("an API-key caller with a workspace still sends a user operation without x-workspace-id", async () => {
  const backend = fakeBackend()
  const specs = new SpecCache({ client: "test/1.0.0" })
  const client = new StrataClient({ baseUrl: BASE, token: "key", authScheme: "api-key", workspaceId: "ws-1", client: "test/1.0.0" })

  await new Strata({ client, surface: "mcp", specs }).call("workspaces.list_mine", {})

  assert.equal(backend.apiCalls[0].headers.has("x-workspace-id"), false)
  assert.equal(backend.apiCalls[0].headers.get("cc-key"), "key")
})

test("arguments that fit only a changed operation are checked against its new scope, without sending", async () => {
  const backend = fakeBackend()
  const { strata, clock } = setup({ workspaceId: null })
  await strata.search("workspaces.list_mine")

  // The operation gains a query parameter and now acts in a workspace.
  backend.spec = editOperation(backend.spec, "/me/workspaces", "get", (op) => {
    op["x-strata-scope"] = "workspace"
    op.parameters = [{ name: "role", in: "query", schema: { type: "string" } }]
  })
  backend.etag = 'W/"v2"'
  clock.now = 1

  const err = await callError(strata.call("workspaces.list_mine", { role: "owner" }))

  assert.equal(err.kind, "workspace_required")
  assert.equal(backend.apiCalls.length, 0)
})
