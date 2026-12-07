import type { McpServer } from "@modelcontextprotocol/server"
import * as z from "zod/v4"
import { apiFailure, client, errorResult, formatHandle, structured, workspaceIdInput, type ToolContext } from "./common.js"

const fieldValue = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])

const input = z.object({
  action: z
    .enum(["start", "respond"])
    .optional()
    .describe('What to do: "start" a new run (default) or "respond" to a pending recovery decision.'),
  workspace_id: workspaceIdInput,
  workflow_id: z.guid().optional().describe('The workflow to run (required for action "start").'),
  inputs: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('The workflow\'s input variables, matching its input schema (for action "start").'),
  run_id: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional()
    .describe('The run to answer a decision for (required for action "respond").'),
  decision_id: z
    .string()
    .min(1)
    .max(100)
    .optional()
    .describe('The decision_id from observe\'s pending_decision (required for action "respond").'),
  values: z
    .record(z.string(), fieldValue)
    .optional()
    .describe('Structured answers keyed by field id (for action "respond").'),
  text: z
    .string()
    .max(2000)
    .optional()
    .describe('Free-text instruction for the recovery agent (for action "respond").'),
  directive: z
    .enum(["requeue", "fail", "add_error_code"])
    .optional()
    .describe('Directive for the recovery agent: requeue, fail, or add_error_code (for action "respond").')
})

type Input = z.infer<typeof input>

export function registerRun(server: McpServer, tool: ToolContext): void {
  server.registerTool(
    "run",
    {
      title: "Run a workflow",
      description:
        'Start a run of a CloudCruise workflow with its input variables (action: "start", the default), or answer a pending recovery decision on an active run (action: "respond"). Returns at once with the run_id and a handle; to follow the run, use observe.',
      inputSchema: input,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      _meta: { "anthropic/alwaysLoad": true }
    },
    async (args, ctx) => {
      const problem = checkInput(args)
      if (problem) return errorResult(problem)
      const action = args.action ?? "start"
      try {
        if (action === "respond") {
          const body: Record<string, unknown> = { decision_id: args.decision_id }
          if (args.values && Object.keys(args.values).length > 0) body.values = args.values
          if (args.text && args.text.trim().length > 0) body.text = args.text
          if (args.directive) body.directive = args.directive
          const reply = await client(tool, ctx, args.workspace_id).post<{ status?: string; decision_id?: string }>(
            `/run/${encodeURIComponent(args.run_id!)}/decision/respond`,
            body
          )
          const decisionId =
            typeof reply?.decision_id === "string" && reply.decision_id ? reply.decision_id : args.decision_id!
          return structured({
            handle: formatHandle({ kind: "run", workspaceId: args.workspace_id, id: args.run_id! }),
            run_id: args.run_id!,
            decision_id: decisionId,
            status: "accepted",
            next: "Answer accepted. Call observe with this handle to continue following the run."
          })
        }

        const { session_id } = await client(tool, ctx, args.workspace_id).post<{ session_id: string }>("/run", {
          workflow_id: args.workflow_id,
          run_input_variables: args.inputs ?? {}
        })
        if (typeof session_id !== "string" || !session_id) {
          return errorResult("The CloudCruise API started no run: its reply had no session id.")
        }
        return structured({
          handle: formatHandle({ kind: "run", workspaceId: args.workspace_id, id: session_id }),
          run_id: session_id,
          next: "The run continues on its own. To follow it, call observe with this handle."
        })
      } catch (err) {
        return apiFailure(err)
      }
    }
  )
}

function checkInput(args: Input): string | undefined {
  const action = args.action ?? "start"
  if (action === "start") {
    if (
      args.run_id !== undefined ||
      args.decision_id !== undefined ||
      args.values !== undefined ||
      args.text !== undefined ||
      args.directive !== undefined
    ) {
      return 'run_id, decision_id, values, text and directive are only used with action "respond".'
    }
    if (!args.workflow_id) {
      return 'workflow_id is required when action is "start".'
    }
    return undefined
  }
  if (args.workflow_id !== undefined || args.inputs !== undefined) {
    return 'workflow_id and inputs are only used with action "start".'
  }
  if (!args.run_id) {
    return 'run_id is required when action is "respond".'
  }
  if (!args.decision_id || !args.decision_id.trim()) {
    return 'decision_id is required when action is "respond".'
  }
  const hasValues = args.values !== undefined && Object.keys(args.values).length > 0
  const hasText = args.text !== undefined && args.text.trim().length > 0
  if (!hasValues && !hasText && !args.directive) {
    return 'Provide at least one of values, text, or directive when action is "respond".'
  }
  return undefined
}
