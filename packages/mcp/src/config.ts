export interface Config {
  port: number
  /** CloudCruise API origin the forwarded token is sent to. */
  apiBaseUrl: string
  /** Supabase Auth issuer, named as the only authorization server. */
  oauthIssuer: string
  /** Public origin of this server; the protected resource is `${publicUrl}/mcp`. */
  publicUrl: string
  /** Dashboard origin that tool results link to; without one, results carry no links. */
  appUrl?: string
}

/** Reads config from env and throws naming the first missing or malformed variable. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const port = Number(env.PORT ?? "8080")
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`PORT must be an integer port, got "${env.PORT}"`)
  }
  const apiBaseUrl = url(env, "CLOUDCRUISE_API_BASE_URL")
  const appUrl = env.CLOUDCRUISE_APP_URL ? url(env, "CLOUDCRUISE_APP_URL") : appUrlFor(apiBaseUrl)
  return {
    port,
    apiBaseUrl,
    oauthIssuer: url(env, "CLOUDCRUISE_OAUTH_ISSUER"),
    publicUrl: url(env, "MCP_PUBLIC_URL"),
    ...(appUrl ? { appUrl } : {})
  }
}

// Each deployed API sits beside its dashboard: api.cloudcruise.com serves
// app.cloudcruise.com, staging-api.cloudcruise.app serves staging.cloudcruise.app.
// Any other host (localhost, a dev stack) names no dashboard: set CLOUDCRUISE_APP_URL.
export function appUrlFor(apiBaseUrl: string): string | undefined {
  const api = new URL(apiBaseUrl)
  const match = /^(?:(api)|([a-z0-9-]+)-api)\.(.+)$/.exec(api.hostname)
  if (!match) return undefined
  api.hostname = `${match[1] ? "app" : match[2]}.${match[3]}`
  return api.origin
}

function url(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]
  if (!value) {
    throw new Error(`${name} is required`)
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(`${name} must be an absolute URL, got "${value}"`)
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`${name} must be an http or https URL, got "${value}"`)
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${name} must not contain credentials`)
  }
  if (value.endsWith("/") || parsed.search || parsed.hash) {
    throw new Error(`${name} must have no trailing slash, query or fragment, got "${value}"`)
  }
  return value
}
