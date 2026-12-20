import { McpServer } from "@modelcontextprotocol/server"
import type { Config } from "../config.js"
import { registerBuild, type BuildTiming } from "./build.js"
import { registerCall } from "./call.js"
import { VERSION, type ServerProfile } from "./common.js"
import { registerObserve, type ObserveTiming } from "./observe.js"
import { registerRun } from "./run.js"
import { registerRunTools } from "./runs.js"
import { registerSearch } from "./search.js"
import { registerVaultTools } from "./vault.js"
import { registerWhoami } from "./whoami.js"
import { registerWorkflowTools } from "./workflows.js"

export { VERSION } from "./common.js"
export type { BuildTiming } from "./build.js"
export type { ObserveTiming } from "./observe.js"

export type { ServerProfile } from "./common.js"

export interface TestHooks {
  /** How observe paces its reads; only tests change it. */
  observeTiming?: ObserveTiming
  /** How often build reports progress while a builder starts; only tests change it. */
  buildTiming?: BuildTiming
}

/** One server per HTTP request: the token is that request's, never shared. */
export async function createServer(
  config: Config,
  token: string,
  hooks: TestHooks = {},
  profile: ServerProfile = "full"
): Promise<McpServer> {
  const server = new McpServer({ name: "cloudcruise", version: VERSION })
  const tool = { config, token, profile }
  if (profile === "openai") {
    registerWhoami(server, tool)
    registerWorkflowTools(server, tool)
    registerRun(server, tool)
    registerObserve(server, tool, hooks.observeTiming)
    registerRunTools(server, tool)
    registerBuild(server, tool, hooks.buildTiming)
    registerVaultTools(server, tool)
    return server
  }
  await registerSearch(server, tool)
  registerCall(server, tool)
  registerWhoami(server, tool)
  registerRun(server, tool)
  registerObserve(server, tool, hooks.observeTiming)
  registerBuild(server, tool, hooks.buildTiming)
  return server
}
