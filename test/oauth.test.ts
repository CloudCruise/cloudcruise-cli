import { test, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:net"
import { spawn } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  resolveOAuthSettings,
  decodeAccessToken,
  mergeRefreshedOAuthTokens,
  runBrowserAuthFlow,
  MFA_NOT_PASSED_MESSAGE,
  type OAuthSettings,
} from "../dist/src/core/oauth.js"

// ---- helpers ---------------------------------------------------------------

const PROD_ISSUER = "https://hrcczpkvvknatvtuwksw.supabase.co/auth/v1"
const STAGING_ISSUER = "https://pzxtgorsekxsydltstsb.supabase.co/auth/v1"

function b64url(input: string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "")
}

// Minimal unsigned JWT with the given payload — decodeAccessToken only reads
// the payload segment, it never verifies the signature.
function makeJwt(payload: Record<string, unknown>): string {
  return `${b64url(JSON.stringify({ alg: "none", typ: "JWT" }))}.${b64url(
    JSON.stringify(payload),
  )}.sig`
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.once("error", reject)
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      s.close(() => resolve(port))
    })
  })
}

// Clear env that resolveOAuthSettings reads so tests are deterministic
// regardless of the shell that runs them.
const OAUTH_ENV_KEYS = [
  "CLOUDCRUISE_OAUTH_ISSUER",
  "CLOUDCRUISE_OAUTH_CLIENT_ID",
  "CLOUDCRUISE_BASE_URL",
  "CLOUDCRUISE_OAUTH_SCOPE",
  "CLOUDCRUISE_ENV",
  "CLOUDCRUISE_OAUTH_TOKEN_AUTH_METHOD",
]
let savedEnv: Record<string, string | undefined> = {}
beforeEach(() => {
  savedEnv = {}
  for (const k of OAUTH_ENV_KEYS) {
    savedEnv[k] = process.env[k]
    delete process.env[k]
  }
})
afterEach(() => {
  for (const k of OAUTH_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
})

const baseOpts = {
  clientId: "test-client",
  baseUrl: "https://api.example.com",
}

// ---- decodeAccessToken -----------------------------------------------------

test("decodeAccessToken returns the JWT payload claims", () => {
  const claims = decodeAccessToken(makeJwt({ aal: "aal2", sub: "u1" }))
  assert.equal(claims.aal, "aal2")
  assert.equal(claims.sub, "u1")
})

test("decodeAccessToken returns {} for a malformed token", () => {
  assert.deepEqual(decodeAccessToken("not-a-jwt"), {})
})

test("mergeRefreshedOAuthTokens preserves refresh token when response omits one", () => {
  const current = {
    accessToken: "old-access",
    refreshToken: "existing-refresh",
    expiresAt: Date.now() - 1,
    tokenType: "bearer",
    scope: "email",
  }

  const merged = mergeRefreshedOAuthTokens(current, {
    access_token: "new-access",
    expires_in: 3600,
    token_type: "bearer",
  })

  assert.equal(merged.accessToken, "new-access")
  assert.equal(merged.refreshToken, "existing-refresh")
  assert.equal(merged.tokenType, "bearer")
  assert.equal(merged.scope, "email")
  assert.ok((merged.expiresAt ?? 0) > Date.now())
})

test("mergeRefreshedOAuthTokens stores rotated refresh token", () => {
  const merged = mergeRefreshedOAuthTokens(
    {
      accessToken: "old-access",
      refreshToken: "old-refresh",
    },
    {
      access_token: "new-access",
      refresh_token: "new-refresh",
    },
  )

  assert.equal(merged.accessToken, "new-access")
  assert.equal(merged.refreshToken, "new-refresh")
})

test("mergeRefreshedOAuthTokens clears stale expiry when response omits expires_in", () => {
  const merged = mergeRefreshedOAuthTokens(
    {
      accessToken: "old-access",
      refreshToken: "old-refresh",
      expiresAt: Date.now() - 1,
    },
    {
      access_token: "new-access",
    },
  )

  assert.equal(merged.accessToken, "new-access")
  assert.equal(merged.refreshToken, "old-refresh")
  assert.equal(merged.expiresAt, undefined)
})

// ---- resolveOAuthSettings: built-in endpoint defaults ----------------------

test("resolveOAuthSettings defaults to the bundled prod endpoints with no opts/env", () => {
  const s = resolveOAuthSettings({})
  assert.equal(s.issuer, PROD_ISSUER)
  assert.equal(s.clientId, "9bc36be8-60c1-4138-94d7-e5d9a9659e2b")
  assert.equal(s.baseUrl, "https://api.cloudcruise.com")
  assert.equal("anonKey" in s, false)
})

test("explicit --issuer/--client-id/--base-url override the bundled defaults", () => {
  const s = resolveOAuthSettings({
    issuer: STAGING_ISSUER,
    clientId: "custom-client",
    baseUrl: "https://staging-api.cloudcruise.app",
  })
  assert.equal(s.issuer, STAGING_ISSUER)
  assert.equal(s.clientId, "custom-client")
  assert.equal(s.baseUrl, "https://staging-api.cloudcruise.app")
})

test("CLOUDCRUISE_OAUTH_* env vars override the bundled defaults", () => {
  process.env.CLOUDCRUISE_OAUTH_ISSUER = STAGING_ISSUER
  process.env.CLOUDCRUISE_OAUTH_CLIENT_ID = "env-client"
  process.env.CLOUDCRUISE_BASE_URL = "https://env.example.com"
  const s = resolveOAuthSettings({})
  assert.equal(s.issuer, STAGING_ISSUER)
  assert.equal(s.clientId, "env-client")
  assert.equal(s.baseUrl, "https://env.example.com")
})

test("non-production --env is not bundled and requires explicit endpoints", () => {
  // Only production is baked into the open-source CLI; --env staging must not
  // silently fall back to production, it must demand explicit configuration.
  assert.throws(
    () => resolveOAuthSettings({ environment: "staging" }),
    /requires --issuer and --client-id/,
  )
})

test("CLOUDCRUISE_ENV is honored when no environment is passed", () => {
  // A non-production CLOUDCRUISE_ENV changes the outcome (prod default would
  // resolve cleanly), proving the env var reaches the resolver.
  process.env.CLOUDCRUISE_ENV = "staging"
  assert.throws(
    () => resolveOAuthSettings({}),
    /requires --issuer and --client-id/,
  )
})

test("an explicit environment overrides CLOUDCRUISE_ENV", () => {
  process.env.CLOUDCRUISE_ENV = "staging"
  const s = resolveOAuthSettings({ environment: "production" })
  assert.equal(s.issuer, PROD_ISSUER)
  assert.equal(s.baseUrl, "https://api.cloudcruise.com")
})

test("an unknown --env without an explicit issuer is rejected", () => {
  assert.throws(
    () => resolveOAuthSettings({ environment: "dev" }),
    /requires --issuer and --client-id/,
  )
})

test("an overridden issuer never inherits production's clientId/baseUrl", () => {
  // The staging issuer's clientId and baseUrl are not bundled, so it must
  // error rather than graft production's onto it.
  assert.throws(
    () => resolveOAuthSettings({ issuer: STAGING_ISSUER }),
    /requires --issuer and --client-id|requires --base-url/,
  )
})

test("a custom issuer requires explicit client-id/base-url (no prod grafting)", () => {
  assert.throws(
    () => resolveOAuthSettings({ issuer: "https://custom.example.com/auth/v1" }),
    /requires --issuer and --client-id|requires --base-url/,
  )
})

// ---- runBrowserAuthFlow integration (server + mocked GoTrue and API) -------

interface FlowMock {
  aal: "aal1" | "aal2"
  // Response of the CloudCruise API's GET /me/workspaces.
  workspaces?: { status: number; body: unknown } | "network-error"
}

// Routes GoTrue and API calls to canned responses while letting localhost
// requests (the test driving the callback server) hit the real fetch. GoTrue's
// /user and /factors routes fail the test: login must never call them.
function mockBackends(settings: OAuthSettings, cfg: FlowMock) {
  const real = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const u = String(url)
    if (u.startsWith(settings.issuer)) {
      calls.push(u)
      if (u.endsWith("/oauth/token")) {
        return new Response(
          JSON.stringify({
            access_token: makeJwt({ aal: cfg.aal, sub: "u1" }),
            refresh_token: "r1",
            expires_in: 3600,
          }),
          { status: 200 },
        )
      }
      return new Response("unexpected GoTrue call", { status: 500 })
    }
    if (u.startsWith(settings.baseUrl)) {
      calls.push(u)
      const w = cfg.workspaces ?? { status: 200, body: [] }
      if (w === "network-error") throw new TypeError("fetch failed")
      return new Response(JSON.stringify(w.body), { status: w.status })
    }
    return real(url as never, init)
  }) as typeof fetch
  return {
    calls,
    restore: () => {
      globalThis.fetch = real
    },
  }
}

async function makeSettings(): Promise<OAuthSettings> {
  const port = await freePort()
  return {
    environment: "test",
    issuer: STAGING_ISSUER,
    clientId: "test-client",
    tokenEndpointAuthMethod: "none",
    baseUrl: "https://api.example.com",
    redirectUri: `http://127.0.0.1:${port}/callback`,
    scope: "email",
  }
}

function assertNoGoTrueMfaCalls(calls: string[]) {
  for (const u of calls) {
    assert.ok(!u.endsWith("/user"), `login called GoTrue /user: ${u}`)
    assert.ok(!u.includes("/factors"), `login called GoTrue /factors: ${u}`)
  }
}

test("runBrowserAuthFlow: aal2 token resolves with no MFA check", async () => {
  const settings = await makeSettings()
  const mock = mockBackends(settings, { aal: "aal2" })
  try {
    const flow = runBrowserAuthFlow(settings, "verifier", "state-xyz")
    const res = await fetch(`${settings.redirectUri}?code=abc&state=state-xyz`)
    assert.equal(res.status, 200)
    const token = await flow
    assert.equal(decodeAccessToken(token.access_token).aal, "aal2")
    assert.deepEqual(mock.calls, [`${settings.issuer}/oauth/token`])
  } finally {
    mock.restore()
  }
})

test("runBrowserAuthFlow: aal1 token of an MFA user fails with an MFA message", async () => {
  const settings = await makeSettings()
  const mock = mockBackends(settings, {
    aal: "aal1",
    workspaces: {
      status: 403,
      body: { statusCode: 403, code: "MFA_REQUIRED", message: "This token has not passed MFA." },
    },
  })
  try {
    const flow = runBrowserAuthFlow(settings, "verifier", "state-xyz")
    const rejection = assert.rejects(
      () => flow,
      (err: Error) => err.message === MFA_NOT_PASSED_MESSAGE,
    )
    const res = await fetch(`${settings.redirectUri}?code=abc&state=state-xyz`)
    assert.equal(res.status, 400)
    await rejection
    assert.ok(mock.calls.includes(`${settings.baseUrl}/me/workspaces`))
    assertNoGoTrueMfaCalls(mock.calls)
  } finally {
    mock.restore()
  }
})

test("runBrowserAuthFlow: aal1 token of a non-MFA user resolves", async () => {
  const settings = await makeSettings()
  const mock = mockBackends(settings, {
    aal: "aal1",
    workspaces: { status: 200, body: [{ workspace_id: "w1" }] },
  })
  try {
    const flow = runBrowserAuthFlow(settings, "verifier", "state-xyz")
    const res = await fetch(`${settings.redirectUri}?code=abc&state=state-xyz`)
    assert.equal(res.status, 200)
    const token = await flow
    assert.equal(decodeAccessToken(token.access_token).aal, "aal1")
    assert.ok(mock.calls.includes(`${settings.baseUrl}/me/workspaces`))
    assertNoGoTrueMfaCalls(mock.calls)
  } finally {
    mock.restore()
  }
})

for (const [label, workspaces] of [
  ["500", { status: 500, body: { code: "INTERNAL" } }],
  ["403 without MFA_REQUIRED", { status: 403, body: { code: "FORBIDDEN" } }],
  ["network error", "network-error"],
] as const) {
  test(`runBrowserAuthFlow: MFA check ${label} does not block login`, async () => {
    const settings = await makeSettings()
    const mock = mockBackends(settings, { aal: "aal1", workspaces })
    try {
      const flow = runBrowserAuthFlow(settings, "verifier", "state-xyz")
      const res = await fetch(`${settings.redirectUri}?code=abc&state=state-xyz`)
      assert.equal(res.status, 200)
      await flow
      assert.ok(mock.calls.includes(`${settings.baseUrl}/me/workspaces`))
    } finally {
      mock.restore()
    }
  })
}

test("runBrowserAuthFlow: mismatched state is rejected", async () => {
  const settings = await makeSettings()
  const mock = mockBackends(settings, { aal: "aal2" })
  try {
    const flow = runBrowserAuthFlow(settings, "verifier", "expected-state")
    const rejection = assert.rejects(() => flow, /state/i)
    const res = await fetch(`${settings.redirectUri}?code=abc&state=WRONG`)
    assert.equal(res.status, 400)
    await rejection
  } finally {
    mock.restore()
  }
})

// ---- login flags (spawned CLI) ---------------------------------------------

function runCli(args: string[]) {
  const home = mkdtempSync(join(tmpdir(), "cloudcruise-test-"))
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    CLOUDCRUISE_SKILLS_AUTO_UPDATE: "0",
  }
  delete env.CLOUDCRUISE_ENCRYPTION_KEY
  delete env.CLOUDCRUISE_API_KEY
  const child = spawn(process.execPath, ["dist/bin/cloudcruise.js", ...args], { env })
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (chunk) => (stdout += chunk))
  child.stderr.on("data", (chunk) => (stderr += chunk))
  child.stdin.end()
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) =>
    child.on("close", (code) => resolve({ code, stdout, stderr })),
  )
}

test("login --mfa-code prints a deprecation notice and still forces a full login", async () => {
  // --no-browser makes the OAuth path fail at once without network, which
  // shows --mfa-code kept login off the profile-update path that
  // --workspace-id alone would take.
  const result = await runCli([
    "login", "--mfa-code", "123456", "--workspace-id", "w1", "--no-browser",
  ])
  assert.match(result.stderr, /--mfa-code is deprecated and ignored/)
  assert.notEqual(result.code, 0)
  assert.match(result.stdout + result.stderr, /Headless OAuth/)
})

test("login rejects the removed --anon-key option", async () => {
  const result = await runCli(["login", "--anon-key", "k", "--workspace-id", "w1"])
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /unknown option '--anon-key'/)
})
