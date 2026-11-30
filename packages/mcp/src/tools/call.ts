import { CallError } from "@cloudcruise/strata"
import type { McpServer } from "@modelcontextprotocol/server"
import * as z from "zod/v4"
import { RECONNECT, TOKEN_REJECTED, errorResult, strata, text, workspaceIdInput, type ToolContext } from "./common.js"

export function registerCall(server: McpServer, tool: ToolContext): void {
  server.registerTool(
    "call",
    {
      title: "Call a CloudCruise operation",
      description:
        "Run a CloudCruise API operation found with `search`, as the signed-in user. Pass its name and arguments that fit its input schema: path and query parameters at the top level, the request body under `body`. Pass workspace_id for operations whose search result says needs_workspace_id; workspaces.list_mine lists the user's workspaces and needs none.",
      inputSchema: z.object({
        operation: z.string().describe("The operation's name from search, e.g. workflows.list"),
        arguments: z.record(z.string(), z.unknown()).optional().describe("Arguments that fit the operation's input schema"),
        workspace_id: workspaceIdInput
          .optional()
          .describe(
            "The workspace to act in. Required when the operation's search result says needs_workspace_id; ignored otherwise."
          )
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
    },
    async ({ operation, arguments: args, workspace_id }, ctx) => {
      try {
        const { data } = await strata(tool, ctx, workspace_id).call(operation, args ?? {})
        return text(data === undefined ? "Done. The API returned no content." : JSON.stringify(data))
      } catch (err) {
        // Anything else thrown becomes an error result with its message, via the SDK.
        if (err instanceof CallError && err.status === 401 && TOKEN_REJECTED.test(err.message)) {
          return errorResult(RECONNECT)
        }
        if (err instanceof CallError && err.kind === "workspace_required") {
          return errorResult(
            `${operation} acts in a workspace: pass workspace_id. Call workspaces.list_mine first to list the user's workspaces; it needs no workspace_id. The whoami tool lists them too.`
          )
        }
        throw err
      }
    }
  )
}
