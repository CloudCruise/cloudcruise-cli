import { CallError } from "@cloudcruise/strata"
import type { McpServer } from "@modelcontextprotocol/server"
import * as z from "zod/v4"
import { RECONNECT, TOKEN_REJECTED, errorResult, strata, text, workspaceIdInput, type ToolContext } from "./common.js"

// Reads and writes are separate tools, so each carries honest annotations and a
// client can allow reads without allowing writes. Strata refuses, without sending,
// an operation whose spec hints put it in the other tool.
const TOOLS = {
  call_read: {
    title: "Read with a CloudCruise operation",
    description:
      "Run a read-only CloudCruise API operation found with `search` (its result says tool call_read), as the signed-in user. It changes no data. Pass its name and arguments that fit its input schema: path and query parameters at the top level, the request body under `body`.",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    options: { readOnly: true },
    other: "call_write"
  },
  call_write: {
    title: "Change data with a CloudCruise operation",
    description:
      "Run a CloudCruise API operation that creates, changes or deletes data, found with `search` (its result says tool call_write), as the signed-in user. Pass its name and arguments that fit its input schema: path and query parameters at the top level, the request body under `body`.",
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    options: { writeOnly: true },
    other: "call_read"
  }
} as const

export type CallTool = keyof typeof TOOLS

export function registerCall(server: McpServer, tool: ToolContext): void {
  for (const [name, spec] of Object.entries(TOOLS)) {
    server.registerTool(
      name,
      {
        title: spec.title,
        description: spec.description,
        inputSchema: z.object({
          operation: z.string().describe("The operation's name from search, e.g. workflows.list"),
          arguments: z.record(z.string(), z.unknown()).optional().describe("Arguments that fit the operation's input schema"),
          workspace_id: workspaceIdInput
            .optional()
            .describe(
              "The workspace to act in. Required when the operation's search result says needs_workspace_id; ignored otherwise."
            )
        }),
        annotations: { title: spec.title, ...spec.annotations }
      },
      async ({ operation, arguments: args, workspace_id }, ctx) => {
        try {
          const { data } = await strata(tool, ctx, workspace_id).call(operation, args ?? {}, spec.options)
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
          if (err instanceof CallError && (err.kind === "not_read_only" || err.kind === "read_only")) {
            const what = err.kind === "read_only" ? "only reads data" : "changes data"
            return errorResult(`${operation} ${what}: call it with ${spec.other}. Nothing was sent.`)
          }
          throw err
        }
      }
    )
  }
}

/** The tool that runs an operation with these hints. */
export function callToolFor(hints: { readOnlyHint: boolean }): CallTool {
  return hints.readOnlyHint ? "call_read" : "call_write"
}
