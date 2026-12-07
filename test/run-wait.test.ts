import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  classifyRunWaitState,
  DEFAULT_RUN_WAIT_TIMEOUT_SECONDS,
  formatRunProgressLine,
  inlinePendingDecision,
  isRunFinalized,
  matchPausedContext,
  parseWaitOptions,
  runDashboardUrl,
  shouldCheckPendingDecision,
  shouldFetchLiveView,
  validateRunStartWaitFlags
} from "../dist/src/commands/run.js"
import { ExitCode } from "../dist/src/core/exit.js"

function runCli(args: string[]) {
  const home = mkdtempSync(join(tmpdir(), "cloudcruise-test-"))
  const child = spawn(process.execPath, ["dist/bin/cloudcruise.js", ...args], {
    env: { ...process.env, HOME: home, CLOUDCRUISE_API_KEY: "test_key" }
  })
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (chunk) => (stdout += chunk))
  child.stderr.on("data", (chunk) => (stderr += chunk))
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) =>
    child.on("close", (code) => resolve({ code, stdout, stderr }))
  )
}

async function startServer(
  handler: (req: { method?: string; url?: string; body?: unknown }) => {
    status?: number
    body: unknown
  }
) {
  const requests: { method?: string; url?: string; body?: unknown }[] = []
  const server = createServer((req, res) => {
    let raw = ""
    req.on("data", (chunk) => (raw += chunk))
    req.on("end", () => {
      const parsed = raw ? JSON.parse(raw) : undefined
      const entry = { method: req.method, url: req.url, body: parsed }
      requests.push(entry)
      const reply = handler(entry)
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" })
      res.end(JSON.stringify(reply.body))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  return { baseUrl: `http://127.0.0.1:${port}`, requests, server }
}

// ── Unit tests ───────────────────────────────────────────────────────────────

test("parseWaitOptions defaults to 90s timeout and backoff polling", () => {
  assert.deepEqual(parseWaitOptions({}), {
    timeoutMs: DEFAULT_RUN_WAIT_TIMEOUT_SECONDS * 1000,
    pollMs: undefined
  })
})

test("parseWaitOptions accepts zero timeout and fractional poll seconds, and refuses invalid values", () => {
  assert.deepEqual(parseWaitOptions({ timeoutSeconds: "0", pollSeconds: "0.05" }), {
    timeoutMs: 0,
    pollMs: 50
  })
  assert.throws(() => parseWaitOptions({ timeoutSeconds: "-1" }), { name: "UsageError" })
  assert.throws(() => parseWaitOptions({ timeoutSeconds: "abc" }), { name: "UsageError" })
  assert.throws(() => parseWaitOptions({ timeoutSeconds: "2147484" }), {
    name: "UsageError",
    message: /at most 2147483 seconds/
  })
  assert.throws(() => parseWaitOptions({ pollSeconds: "0" }), { name: "UsageError" })
  assert.throws(() => parseWaitOptions({ pollSeconds: "-2" }), { name: "UsageError" })
  assert.throws(() => parseWaitOptions({ pollSeconds: "2147484" }), {
    name: "UsageError",
    message: /at most 2147483 seconds/
  })
})

test("validateRunStartWaitFlags rejects wait-only flags unless --wait is also passed", () => {
  assert.equal(validateRunStartWaitFlags({}), undefined)
  assert.throws(() => validateRunStartWaitFlags({ timeoutSeconds: "30" }), {
    name: "UsageError",
    message: /require --wait/
  })
  assert.throws(() => validateRunStartWaitFlags({ pollSeconds: "5" }), {
    name: "UsageError",
    message: /require --wait/
  })
  assert.throws(() => validateRunStartWaitFlags({ liveView: true }), {
    name: "UsageError",
    message: /require --wait/
  })
  assert.deepEqual(validateRunStartWaitFlags({ wait: true, timeoutSeconds: "45" }), {
    timeoutMs: 45_000,
    pollMs: undefined
  })
})

test("isRunFinalized trusts finalized_at when present so an unfinalized execution.failed keeps waiting for a possible requeue", () => {
  assert.equal(isRunFinalized({ status: "execution.failed", finalized_at: null }), false)
  assert.equal(
    isRunFinalized({ status: "execution.failed", finalized_at: "2026-12-01T00:00:00Z" }),
    true
  )
  assert.equal(isRunFinalized({ status: "execution.success" }), true)
  assert.equal(isRunFinalized({ status: "execution.stopped" }), true)
  assert.equal(isRunFinalized({ status: "execution.start" }), false)
})

test("shouldCheckPendingDecision and shouldFetchLiveView only fire on active non-finalized runs", () => {
  assert.equal(shouldCheckPendingDecision({ status: "execution.queued", finalized_at: null }), false)
  assert.equal(shouldCheckPendingDecision({ status: "execution.paused", finalized_at: null }), false)
  assert.equal(shouldCheckPendingDecision({ status: "execution.requeued", finalized_at: null }), false)
  assert.equal(shouldCheckPendingDecision({ status: "execution.start", finalized_at: null }), true)
  assert.equal(shouldCheckPendingDecision({ status: "execution.step", finalized_at: null }), true)
  assert.equal(
    shouldCheckPendingDecision({ status: "execution.success", finalized_at: "2026-12-01T00:00:00Z" }),
    false
  )
  assert.equal(
    shouldCheckPendingDecision({ status: "execution.start", finalized_at: null, pending_decision: null }),
    false
  )
  assert.equal(
    shouldCheckPendingDecision({
      status: "execution.start",
      finalized_at: null,
      pending_decision: { decision_id: "dec_1" }
    }),
    false
  )
  assert.deepEqual(
    inlinePendingDecision({
      status: "execution.start",
      finalized_at: null,
      pending_decision: { decision_id: "dec_1", question: "Continue?" }
    }),
    { decision_id: "dec_1", question: "Continue?" }
  )
  assert.equal(inlinePendingDecision({ status: "execution.start", finalized_at: null, pending_decision: null }), null)
  assert.equal(inlinePendingDecision({ status: "execution.start", finalized_at: null }), null)
  assert.equal(shouldFetchLiveView({ status: "execution.queued", finalized_at: null }), false)
  assert.equal(shouldFetchLiveView({ status: "execution.start", finalized_at: null }), true)
})

test("classifyRunWaitState maps terminal, decision, paused and in-progress states to the ExitCode contract", () => {
  const ok = { status: "execution.success", finalized_at: "2026-12-01T00:00:00Z", data: { a: 1 } }
  assert.deepEqual(classifyRunWaitState(ok, null), {
    kind: "success",
    exitCode: ExitCode.SUCCESS,
    json: ok
  })

  const failed = { status: "execution.failed", finalized_at: "2026-12-01T00:00:00Z", errors: [{ message: "boom" }] }
  assert.deepEqual(classifyRunWaitState(failed, null), {
    kind: "failed",
    exitCode: ExitCode.FAILURE,
    json: failed
  })

  const stopped = { status: "execution.stopped", finalized_at: "2026-12-01T00:00:00Z" }
  assert.deepEqual(classifyRunWaitState(stopped, null), {
    kind: "failed",
    exitCode: ExitCode.FAILURE,
    json: stopped
  })

  const dec = { decision_id: "dec_1", question: "Pick one" }
  assert.deepEqual(classifyRunWaitState({ status: "execution.start", finalized_at: null }, dec), {
    kind: "decision",
    exitCode: ExitCode.AWAITING_HUMAN_INPUT,
    decision: dec
  })

  assert.deepEqual(classifyRunWaitState({ status: "execution.paused", finalized_at: null }, null), {
    kind: "paused",
    exitCode: ExitCode.RUN_PAUSED
  })

  assert.equal(classifyRunWaitState({ status: "execution.start", finalized_at: null }, null), null)
  assert.equal(classifyRunWaitState({ status: "execution.failed", finalized_at: null }, null), null)
})

test("formatRunProgressLine prints on first read, status change and requeue, and stays quiet on unchanged ticks", () => {
  assert.equal(
    formatRunProgressLine("sess_1", { status: "execution.queued", session_retries: 0 }, undefined, "https://app.cloudcruise.com/runs?sessionId=sess_1"),
    "run sess_1: execution.queued (attempt 1) — https://app.cloudcruise.com/runs?sessionId=sess_1\n"
  )
  assert.equal(
    formatRunProgressLine("sess_1", { status: "execution.queued", session_retries: 0 }, { status: "execution.queued", retries: 0 }),
    undefined
  )
  assert.equal(
    formatRunProgressLine("sess_1", { status: "execution.start", session_retries: 0 }, { status: "execution.queued", retries: 0 }),
    "run sess_1: execution.queued -> execution.start (attempt 1)\n"
  )
  assert.equal(
    formatRunProgressLine("sess_1", { status: "execution.requeued", session_retries: 1 }, { status: "execution.start", retries: 0 }),
    "run sess_1: requeued (attempt 2, status execution.requeued)\n"
  )
})

test("runDashboardUrl infers prod/staging, honors appUrl, and omits localhost without appUrl", () => {
  assert.equal(
    runDashboardUrl(undefined, "https://api.cloudcruise.com", "sess_1"),
    "https://app.cloudcruise.com/runs?sessionId=sess_1"
  )
  assert.equal(
    runDashboardUrl(undefined, "https://staging-api.cloudcruise.app", "sess_1"),
    "https://staging.cloudcruise.com/runs?sessionId=sess_1"
  )
  assert.equal(runDashboardUrl(undefined, "http://127.0.0.1:27980", "sess_1"), undefined)
  assert.equal(
    runDashboardUrl("http://localhost:3000", "http://127.0.0.1:27980", "sess_1"),
    "http://localhost:3000/runs?sessionId=sess_1"
  )
})

test("matchPausedContext reports run_window resumes_at and manual/credential pause reasons for the session", () => {
  const windowCtx = matchPausedContext("sess_w", "wf_window", {
    pausedWorkflows: {
      "dispatcher:pause:workflow:ws_1:wf_window": {
        source: "run_window",
        reason: "Outside run window",
        resumes_at: Date.UTC(2026, 11, 2, 14, 0, 0)
      }
    },
    heldRuns: {
      total: 1,
      unattributed: 0,
      workflows: {
        "dispatcher:pause:workflow:ws_1:wf_window": { count: 1, session_ids: ["sess_w"] }
      }
    }
  })
  assert.equal(windowCtx.paused.workflows.length, 1)
  assert.match(windowCtx.hint, /2026-12-02T14:00:00\.000Z/)
  assert.match(windowCtx.hint, /run window/)

  const credCtx = matchPausedContext("sess_c", undefined, {
    pausedCredentials: {
      "dispatcher:pause:credential:ws_1:bot:portal.example.com": {
        reason: "Account locked",
        source: "error_code"
      }
    },
    heldRuns: {
      total: 1,
      unattributed: 0,
      credentials: {
        "dispatcher:pause:credential:ws_1:bot:portal.example.com": { count: 1, session_ids: ["sess_c"] }
      }
    }
  })
  assert.equal(credCtx.paused.credentials.length, 1)
  assert.match(credCtx.hint, /Account locked/)
})

// ── End-to-end CLI tests ─────────────────────────────────────────────────────

test("run wait polls until finalized execution.success, checks pending decisions only while active, and prints the final run JSON at exit 0", async () => {
  let runGets = 0
  const { baseUrl, requests, server } = await startServer((req) => {
    if (req.url === "/run/sess_1") {
      runGets++
      if (runGets === 1) {
        return { body: { session_id: "sess_1", status: "execution.queued", finalized_at: null, session_retries: 0 } }
      }
      if (runGets === 2) {
        return { body: { session_id: "sess_1", status: "execution.start", finalized_at: null, session_retries: 0 } }
      }
      return {
        body: {
          session_id: "sess_1",
          status: "execution.success",
          finalized_at: "2026-12-01T00:00:05Z",
          session_retries: 0,
          data: { total: 42 }
        }
      }
    }
    if (req.url === "/run/sess_1/decision/pending") {
      return { body: { decision: null, answered_decision_id: null } }
    }
    return { status: 404, body: { message: "not found" } }
  })

  try {
    const result = await runCli([
      "run",
      "wait",
      "sess_1",
      "--poll-seconds",
      "0.01",
      "--timeout-seconds",
      "5",
      "--base-url",
      baseUrl
    ])
    assert.equal(result.code, ExitCode.SUCCESS)
    const out = JSON.parse(result.stdout)
    assert.equal(out.status, "execution.success")
    assert.deepEqual(out.data, { total: 42 })
    assert.match(result.stderr, /execution\.queued/)
    assert.match(result.stderr, /execution\.queued -> execution\.start/)
    assert.match(result.stderr, /execution\.start -> execution\.success/)
    const decisionChecks = requests.filter((r) => r.url === "/run/sess_1/decision/pending")
    assert.equal(decisionChecks.length, 1)
  } finally {
    server.close()
  }
})

test("run wait keeps polling across an unfinalized execution.failed + requeue until finalized success", async () => {
  let runGets = 0
  const { baseUrl, server } = await startServer((req) => {
    if (req.url === "/run/sess_r") {
      runGets++
      if (runGets === 1) {
        return { body: { session_id: "sess_r", status: "execution.failed", finalized_at: null, session_retries: 0 } }
      }
      if (runGets === 2) {
        return { body: { session_id: "sess_r", status: "execution.requeued", finalized_at: null, session_retries: 1 } }
      }
      return {
        body: {
          session_id: "sess_r",
          status: "execution.success",
          finalized_at: "2026-12-01T00:01:00Z",
          session_retries: 1,
          data: { ok: true }
        }
      }
    }
    if (req.url === "/run/sess_r/decision/pending") {
      return { body: { decision: null, answered_decision_id: null } }
    }
    return { status: 404, body: {} }
  })

  try {
    const result = await runCli([
      "run",
      "wait",
      "sess_r",
      "--poll-seconds",
      "0.01",
      "--timeout-seconds",
      "5",
      "--base-url",
      baseUrl
    ])
    assert.equal(result.code, ExitCode.SUCCESS)
    assert.equal(JSON.parse(result.stdout).session_retries, 1)
    assert.match(result.stderr, /requeued \(attempt 2/)
  } finally {
    server.close()
  }
})

test("run wait exits 1 with the final run JSON when the run finishes in execution.failed", async () => {
  const { baseUrl, server } = await startServer((req) => {
    if (req.url === "/run/sess_fail") {
      return {
        body: {
          session_id: "sess_fail",
          status: "execution.failed",
          finalized_at: "2026-12-01T00:00:10Z",
          errors: [{ message: "Selector not found" }]
        }
      }
    }
    return { status: 404, body: {} }
  })

  try {
    const result = await runCli(["run", "wait", "sess_fail", "--base-url", baseUrl])
    assert.equal(result.code, ExitCode.FAILURE)
    const out = JSON.parse(result.stdout)
    assert.equal(out.status, "execution.failed")
    assert.equal(out.errors[0].message, "Selector not found")
  } finally {
    server.close()
  }
})

test("run wait exits 7 (AWAITING_HUMAN_INPUT) with the pending decision and answer-decision hint when a decision is pending", async () => {
  const decision = {
    decision_id: "dec_42",
    question: "Which patient record should we open?",
    fields: [{ id: "choice", type: "select", options: [{ id: "newest", label: "Newest" }] }]
  }
  const { baseUrl, server } = await startServer((req) => {
    if (req.url === "/run/sess_dec") {
      return { body: { session_id: "sess_dec", status: "execution.start", finalized_at: null, session_retries: 0 } }
    }
    if (req.url === "/run/sess_dec/decision/pending") {
      return { body: { decision, answered_decision_id: null } }
    }
    return { status: 404, body: {} }
  })

  try {
    const result = await runCli(["run", "wait", "sess_dec", "--base-url", baseUrl])
    assert.equal(result.code, ExitCode.AWAITING_HUMAN_INPUT)
    const out = JSON.parse(result.stdout)
    assert.equal(out.session_id, "sess_dec")
    assert.equal(out.waiting_for, "decision")
    assert.deepEqual(out.decision, decision)
    assert.match(out.hint, /cloudcruise run answer-decision sess_dec --decision-id dec_42/)
  } finally {
    server.close()
  }
})

test("run wait ignores a 404 from /decision/pending (older backend) and still resolves when the run finishes", async () => {
  let runGets = 0
  const { baseUrl, server } = await startServer((req) => {
    if (req.url === "/run/sess_old") {
      runGets++
      return {
        body:
          runGets === 1
            ? { session_id: "sess_old", status: "execution.start" }
            : { session_id: "sess_old", status: "execution.success", data: { done: true } }
      }
    }
    return { status: 404, body: { message: "Cannot GET /run/sess_old/decision/pending" } }
  })

  try {
    const result = await runCli([
      "run",
      "wait",
      "sess_old",
      "--poll-seconds",
      "0.01",
      "--timeout-seconds",
      "5",
      "--base-url",
      baseUrl
    ])
    assert.equal(result.code, ExitCode.SUCCESS)
    assert.deepEqual(JSON.parse(result.stdout).data, { done: true })
  } finally {
    server.close()
  }
})

test("run wait exits 15 (RUN_PAUSED) with paused workflow/credential context when status is execution.paused", async () => {
  const { baseUrl, server } = await startServer((req) => {
    if (req.url === "/run/sess_p") {
      return {
        body: {
          session_id: "sess_p",
          workflow_id: "wf_1",
          status: "execution.paused",
          finalized_at: null
        }
      }
    }
    if (req.url === "/runs/paused") {
      return {
        body: {
          pausedWorkflows: {
            "dispatcher:pause:workflow:ws_1:wf_1": {
              source: "manual",
              reason: "Site maintenance"
            }
          },
          heldRuns: {
            total: 1,
            unattributed: 0,
            workflows: {
              "dispatcher:pause:workflow:ws_1:wf_1": { count: 1, session_ids: ["sess_p"] }
            }
          }
        }
      }
    }
    return { status: 404, body: {} }
  })

  try {
    const result = await runCli(["run", "wait", "sess_p", "--base-url", baseUrl])
    assert.equal(result.code, ExitCode.RUN_PAUSED)
    const out = JSON.parse(result.stdout)
    assert.equal(out.status, "execution.paused")
    assert.equal(out.paused.workflows[0].reason, "Site maintenance")
    assert.match(out.hint, /Site maintenance/)
  } finally {
    server.close()
  }
})

test("run wait exits 9 (TIMEOUT) with compact JSON and re-arm hint when the timeout elapses while still running", async () => {
  const { baseUrl, server } = await startServer((req) => {
    if (req.url === "/run/sess_slow") {
      return { body: { session_id: "sess_slow", status: "execution.start", finalized_at: null, session_retries: 0 } }
    }
    if (req.url === "/run/sess_slow/decision/pending") {
      return { body: { decision: null, answered_decision_id: null } }
    }
    return { status: 404, body: {} }
  })

  try {
    const result = await runCli([
      "run",
      "wait",
      "sess_slow",
      "--poll-seconds",
      "0.02",
      "--timeout-seconds",
      "0.05",
      "--base-url",
      baseUrl
    ])
    assert.equal(result.code, ExitCode.TIMEOUT)
    const out = JSON.parse(result.stdout)
    assert.equal(out.session_id, "sess_slow")
    assert.equal(out.status, "execution.start")
    assert.equal(out.timed_out, true)
    assert.match(out.hint, /cloudcruise run wait sess_slow/)
  } finally {
    server.close()
  }
})

test("run wait --live-view retries past an initial 404, mints once once active, logs to stderr, and includes live_view on decision", async () => {
  let liveViewAttempts = 0
  let runGets = 0
  const { baseUrl, server } = await startServer((req) => {
    if (req.url === "/run/sess_lv") {
      runGets++
      return { body: { session_id: "sess_lv", status: "execution.start", finalized_at: null, session_retries: 0 } }
    }
    if (req.url === "/run/sess_lv/decision/pending") {
      // End deterministically on tick 3 (after attempt 2 minted live_view) so we also verify no 3rd mint happens.
      if (runGets >= 3) {
        return {
          body: {
            decision: { decision_id: "dec_after_lv", question: "Continue?" },
            answered_decision_id: null
          }
        }
      }
      return { body: { decision: null, answered_decision_id: null } }
    }
    if (req.url === "/live/sessions/sess_lv/connection") {
      liveViewAttempts++
      if (liveViewAttempts === 1) {
        return { status: 404, body: { message: "not ready" } }
      }
      return {
        body: {
          url: "https://dcv.example.test/?authToken=tok_1#console-1",
          sessionId: "console-1",
          authToken: "tok_1"
        }
      }
    }
    return { status: 404, body: {} }
  })

  try {
    const result = await runCli([
      "run",
      "wait",
      "sess_lv",
      "--live-view",
      "--poll-seconds",
      "0.01",
      "--timeout-seconds",
      "5",
      "--base-url",
      baseUrl
    ])
    assert.equal(result.code, ExitCode.AWAITING_HUMAN_INPUT)
    assert.equal(liveViewAttempts, 2)
    assert.match(result.stderr, /live view: https:\/\/dcv\.example\.test\/\?authToken=tok_1#console-1/)
    const out = JSON.parse(result.stdout)
    assert.equal(out.live_view.url, "https://dcv.example.test/?authToken=tok_1#console-1")
    assert.equal(out.decision.decision_id, "dec_after_lv")
  } finally {
    server.close()
  }
})

test("run wait aborts stalled HTTP requests when --timeout-seconds elapses and still returns timeout JSON at exit 9", async () => {
  let runGets = 0
  const server = createServer((req, res) => {
    if (req.url === "/run/sess_stall") {
      runGets++
      if (runGets === 1) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ session_id: "sess_stall", status: "execution.start", finalized_at: null }))
        return
      }
      // Leave subsequent requests hanging until client aborts.
      return
    }
    if (req.url === "/run/sess_stall/decision/pending") {
      // Leave optional decision request hanging until client aborts.
      return
    }
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({}))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  const baseUrl = `http://127.0.0.1:${port}`

  try {
    const started = Date.now()
    const result = await runCli([
      "run",
      "wait",
      "sess_stall",
      "--poll-seconds",
      "0.01",
      "--timeout-seconds",
      "0.15",
      "--base-url",
      baseUrl
    ])
    const elapsed = Date.now() - started
    assert.equal(result.code, ExitCode.TIMEOUT)
    assert.ok(elapsed < 3000, `expected stalled request to abort near timeout, took ${elapsed}ms`)
    const out = JSON.parse(result.stdout)
    assert.equal(out.session_id, "sess_stall")
    assert.equal(out.status, "execution.start")
    assert.equal(out.timed_out, true)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test("run wait flushes large piped run results completely without truncating stdout", async () => {
  const bigValue = "x".repeat(300_000)
  const { baseUrl, server } = await startServer((req) => {
    if (req.url === "/run/sess_big") {
      return {
        body: {
          session_id: "sess_big",
          status: "execution.success",
          finalized_at: "2026-12-01T00:00:05Z",
          data: { payload: bigValue }
        }
      }
    }
    return { status: 404, body: {} }
  })

  try {
    const result = await runCli(["run", "wait", "sess_big", "--base-url", baseUrl])
    assert.equal(result.code, ExitCode.SUCCESS)
    const out = JSON.parse(result.stdout)
    assert.equal(out.data.payload.length, bigValue.length)
  } finally {
    server.close()
  }
})

test("run start --wait starts the run, logs the session id to stderr, and waits for completion", async () => {
  let runGets = 0
  const { baseUrl, requests, server } = await startServer((req) => {
    if (req.method === "POST" && req.url === "/run") {
      return { body: { session_id: "sess_started" } }
    }
    if (req.url === "/run/sess_started") {
      runGets++
      return {
        body:
          runGets === 1
            ? { session_id: "sess_started", status: "execution.queued", finalized_at: null }
            : {
                session_id: "sess_started",
                status: "execution.success",
                finalized_at: "2026-12-01T00:00:02Z",
                data: { result: "ok" }
              }
      }
    }
    return { status: 404, body: {} }
  })

  try {
    const result = await runCli([
      "run",
      "start",
      "wf_1",
      "--wait",
      "--poll-seconds",
      "0.01",
      "--timeout-seconds",
      "5",
      "--base-url",
      baseUrl
    ])
    assert.equal(result.code, ExitCode.SUCCESS)
    assert.match(result.stderr, /started run sess_started/)
    assert.deepEqual(JSON.parse(result.stdout).data, { result: "ok" })
    assert.equal(requests[0].method, "POST")
    assert.equal(requests[0].url, "/run")
  } finally {
    server.close()
  }
})

test("run start with --timeout-seconds but without --wait exits 2 before starting any run", async () => {
  const { baseUrl, requests, server } = await startServer(() => ({ body: { session_id: "should_not_start" } }))

  try {
    const result = await runCli(["run", "start", "wf_1", "--timeout-seconds", "10", "--base-url", baseUrl])
    assert.equal(result.code, ExitCode.BAD_ARGS)
    assert.equal(requests.length, 0)
  } finally {
    server.close()
  }
})

test("run wait reads pending_decision: null inline from GET /run/{id} in 1 GET per tick without calling /decision/pending", async () => {
  let runGets = 0
  const { baseUrl, requests, server } = await startServer((req) => {
    if (req.url === "/run/sess_inline_ok") {
      runGets++
      if (runGets === 1) {
        return {
          body: {
            session_id: "sess_inline_ok",
            status: "execution.start",
            finalized_at: null,
            session_retries: 0,
            pending_decision: null
          }
        }
      }
      return {
        body: {
          session_id: "sess_inline_ok",
          status: "execution.success",
          finalized_at: "2026-12-06T20:05:00Z",
          session_retries: 0,
          pending_decision: null,
          data: { ok: true }
        }
      }
    }
    return { status: 404, body: {} }
  })

  try {
    const result = await runCli([
      "run",
      "wait",
      "sess_inline_ok",
      "--poll-seconds",
      "0.01",
      "--timeout-seconds",
      "5",
      "--base-url",
      baseUrl
    ])
    assert.equal(result.code, ExitCode.SUCCESS)
    assert.deepEqual(JSON.parse(result.stdout).data, { ok: true })
    assert.equal(requests.filter((r) => r.url === "/run/sess_inline_ok/decision/pending").length, 0)
    assert.equal(requests.filter((r) => r.url === "/run/sess_inline_ok").length, 2)
  } finally {
    server.close()
  }
})

test("run wait exits 7 with inline pending_decision from GET /run/{id} without calling /decision/pending", async () => {
  const decision = {
    decision_id: "dec_inline_7",
    question: "Confirm patient match?",
    fields: [{ id: "choice", type: "single_choice" }],
    free_text: true
  }
  const { baseUrl, requests, server } = await startServer((req) => {
    if (req.url === "/run/sess_inline_dec") {
      return {
        body: {
          session_id: "sess_inline_dec",
          status: "execution.start",
          finalized_at: null,
          session_retries: 0,
          pending_decision: decision
        }
      }
    }
    return { status: 404, body: {} }
  })

  try {
    const result = await runCli(["run", "wait", "sess_inline_dec", "--base-url", baseUrl])
    assert.equal(result.code, ExitCode.AWAITING_HUMAN_INPUT)
    const out = JSON.parse(result.stdout)
    assert.equal(out.session_id, "sess_inline_dec")
    assert.equal(out.waiting_for, "decision")
    assert.deepEqual(out.decision, decision)
    assert.match(out.hint, /cloudcruise run answer-decision sess_inline_dec --decision-id dec_inline_7/)
    assert.equal(requests.filter((r) => r.url === "/run/sess_inline_dec/decision/pending").length, 0)
    assert.equal(requests.filter((r) => r.url === "/run/sess_inline_dec").length, 1)
  } finally {
    server.close()
  }
})
