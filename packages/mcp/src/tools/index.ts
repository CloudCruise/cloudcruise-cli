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

// Sent once, in initialize. A client can't be woken when a run or builder turn finishes,
// so the agent has to stay in its turn and observe until it does.
export const INSTRUCTIONS = `CloudCruise automates websites with workflows. run starts a workflow run; build talks to the builder agent, which builds and edits workflows in a live browser. Both keep working after the tool returns, often for several minutes.

Neither you nor the user is notified when a run or builder turn finishes. You only learn of it by calling observe. So:
- After run or build, call observe with the handle, then keep calling it with the after value from each result until done is true. Do this in the same turn, before you reply. Each call waits for a change, so calling again at once is right.
- Don't end your turn while done is false unless observe's next tells you to, and never tell the user you will check back, follow up or let them know later: nothing will bring you back.
- A paused run (status execution.paused) waits on a person: a paused workflow, a paused vault credential, or a closed run window. Observe returns holds with the reason; tell the user, offer to unpause as its next says, and end your turn.
- A running run can also wait on a person: a recovery decision, or data the workflow asks a person for, such as an approval or a value it cannot look up. Observe returns waiting; tell the user what it asks and where in the dashboard they answer it, never answer it yourself, and end your turn.
- A one-line progress note to the user between observe calls is fine; then call observe again.
- If the user interrupts with a question, answer it, then call observe again with the last handle and after.
- When observe returns a question, follow its next. Fields marked enter_in_dashboard (passwords, MFA codes) are typed by the user in the CloudCruise dashboard, never sent by you: tell the user, then keep observing; done stays false until they do. Other fields need the user's answer: relay the question and end your turn, then answer with build and observe again.`

/** One server per HTTP request: the token is that request's, never shared. */
export async function createServer(
  config: Config,
  token: string,
  hooks: TestHooks = {},
  profile: ServerProfile = "full",
  userAgent?: string
): Promise<McpServer> {
  const server = new McpServer({ name: "cloudcruise", version: VERSION }, { instructions: INSTRUCTIONS })
  const tool = { config, token, profile, userAgent }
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
