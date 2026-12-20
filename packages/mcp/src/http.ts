import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { createMcpHandler } from "@modelcontextprotocol/server"
import { hostHeaderValidation, originValidation, toNodeHandler } from "@modelcontextprotocol/node"
import type { Config } from "./config.js"
import { createServer as createMcpServer, type ServerProfile, type TestHooks } from "./tools/index.js"

const OPENAI_APPS_CHALLENGE_PATH = "/.well-known/openai-apps-challenge"
const OPENAI_APPS_CHALLENGE_TOKEN = "_xuKxsjKcvRKJpEynbjwmz8BTjtARm72yRZ8QqweEcQ"

// Clients request exactly these. Without them they fall back to every scope
// the authorization server lists, which includes `phone`.
const SCOPES = ["openid", "email", "offline_access"]

export interface McpHttpServer {
  server: Server
  /** Aborts in-flight MCP exchanges (e.g. long polls) so the process can exit. */
  closeMcp: () => Promise<void>
}

interface Endpoint {
  path: string
  metadataUrl: string
  metadataJson: string
  handler: ReturnType<typeof createMcpHandler>
  nodeHandler: ReturnType<typeof toNodeHandler>
}

function buildEndpoint(config: Config, hooks: TestHooks, path: string, profile: ServerProfile): Endpoint {
  const resource = `${config.publicUrl}${path}`
  const metadataUrl = `${config.publicUrl}/.well-known/oauth-protected-resource${path}`
  const metadataJson = JSON.stringify({
    resource,
    authorization_servers: [config.oauthIssuer],
    scopes_supported: SCOPES,
    bearer_methods_supported: ["header"]
  })
  // The SDK never reads the Authorization header; the gate below hands it the
  // token as authInfo, and each request gets its own McpServer bound to it.
  const handler = createMcpHandler(({ authInfo, requestInfo }) =>
    createMcpServer(config, authInfo?.token ?? "", hooks, profile, requestInfo?.headers.get("user-agent") ?? undefined)
  )
  return {
    path,
    metadataUrl,
    metadataJson,
    handler,
    nodeHandler: toNodeHandler(handler)
  }
}

export function createHttpServer(config: Config, hooks: TestHooks = {}): McpHttpServer {
  const full = buildEndpoint(config, hooks, "/mcp", "full")
  const openai = buildEndpoint(config, hooks, "/openai/mcp", "openai")
  const endpoints = new Map<string, Endpoint>([
    [full.path, full],
    [openai.path, openai]
  ])
  const metadataByPath = new Map<string, string>([
    ["/.well-known/oauth-protected-resource", full.metadataJson],
    ["/.well-known/oauth-protected-resource/mcp", full.metadataJson],
    ["/.well-known/oauth-protected-resource/openai/mcp", openai.metadataJson]
  ])

  const publicHost = new URL(config.publicUrl).hostname
  const validateHost = hostHeaderValidation([publicHost])
  const validateOrigin = originValidation([publicHost])

  const server = createServer((req, res) => {
    const started = Date.now()
    // "close" fires once per response, also when the client drops the request
    // before it finishes; "finish" alone would leave aborted calls unlogged.
    res.on("close", () => logRequest(req, res, started))

    const path = (req.url ?? "/").split("?")[0]
    if (path === "/healthz" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/plain" }).end("ok")
      return
    }
    const metadata = metadataByPath.get(path)
    if (metadata && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(metadata)
      return
    }
    if (path === OPENAI_APPS_CHALLENGE_PATH && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/plain" }).end(OPENAI_APPS_CHALLENGE_TOKEN)
      return
    }
    const endpoint = endpoints.get(path)
    if (!endpoint) {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("not found")
      return
    }
    if (!validateHost(req, res) || !validateOrigin(req, res)) return

    // GET and DELETE fall through to the SDK, which answers them with 405.
    if (req.method === "POST") {
      const token = bearerToken(req)
      if (!token) {
        res
          .writeHead(401, {
            "Content-Type": "application/json",
            "WWW-Authenticate": `Bearer resource_metadata="${endpoint.metadataUrl}", scope="${SCOPES.join(" ")}"`
          })
          .end(JSON.stringify({ error: "unauthorized", error_description: "Bearer token required" }))
        return
      }
      // Not validated here: the API authorizes every call made with it.
      Object.assign(req, { auth: { token, clientId: "", scopes: [] } })
    }
    void endpoint.nodeHandler(req, res)
  })

  return {
    server,
    closeMcp: async () => {
      await Promise.all([full.handler.close(), openai.handler.close()])
    }
  }
}

function bearerToken(req: IncomingMessage): string | undefined {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? "")
  return match?.[1]
}

// Logs no header but the User-Agent, which says which client paces its waits how; the
// Authorization header carries the user's token.
function logRequest(req: IncomingMessage, res: ServerResponse, started: number): void {
  console.log(
    JSON.stringify({
      method: req.method,
      path: (req.url ?? "/").split("?")[0],
      status: res.statusCode,
      finished: res.writableFinished,
      ms: Date.now() - started,
      ua: req.headers["user-agent"]?.slice(0, 80)
    })
  )
}
