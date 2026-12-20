import { ApiError, type StrataClient } from "@cloudcruise/strata"
import type { CallToolResult, McpServer, ServerContext } from "@modelcontextprotocol/server"
import * as z from "zod/v4"
import { apiFailure, client, errorResult, formatHandle, structured, workspaceIdInput, type ToolContext } from "./common.js"
import { links, linksSchema } from "./links.js"
import { END, GONE, STOP, builderPath, formatTurnCursor, isGone, successorOf, turnCursor, type TurnState } from "./turn.js"

/** How often build reports progress while the builder browser starts; tests pass a shorter one. */
export interface BuildTiming {
  progressMs: number
}

export const BUILD_TIMING: BuildTiming = { progressMs: 10_000 }

// Each endpoint names the vault list it serves: /openai/mcp has no call tools.
function vaultList(tool: ToolContext): string {
  return tool.profile === "openai" ? "list_vault_entries" : "call_read with operation vault.list_summaries"
}

const inputFor = (tool: ToolContext) => z.object({
  workspace_id: workspaceIdInput,
  action: z
    .enum(["send", "interrupt", "end"])
    .optional()
    .describe(
      "send (the default) sends a message or answers a question; interrupt stops the running turn of conversation_id; end closes conversation_id and its browser"
    ),
  conversation_id: z.guid().optional().describe("The conversation to continue. Omit to start a new one."),
  message: z.string().min(1).optional().describe("What to tell the builder"),
  responses: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "Answers to the builder's question, keyed by each field's answer_key as observe returned it (the field's name, not its variableName). For a credential field (type auth), pass { permissioned_user_id, domain } of a vault entry."
    ),
  workflow_id: z.guid().optional().describe("Start from this workflow instead of a blank one"),
  name: z.string().min(1).optional().describe("Name for a new workflow"),
  start_url: z.url().optional().describe("Where a new workflow starts"),
  credential: z
    .object({
      permissioned_user_id: z.string().min(1),
      domain: z.string().min(1)
    })
    .optional()
    .describe(
      `The vault login the builder signs in with, for a new conversation: the permissioned_user_id and domain of a vault entry, as ${vaultList(tool)} lists them.`
    )
})

type Input = z.infer<ReturnType<typeof inputFor>>

// The builder keeps working after build returns, and nothing wakes the agent when it stops.
const FOLLOW = "The builder is working, and no one is notified when it finishes. Call observe now"
const UNTIL_DONE = ", and keep calling it until done is true before you reply."

export function registerBuild(server: McpServer, tool: ToolContext, timing: BuildTiming = BUILD_TIMING): void {
  server.registerTool(
    "build",
    {
      title: "Build a workflow",
      description: `Work with the CloudCruise workflow builder agent: send it a message, starting a new builder conversation or continuing one, or answer its question; or stop its running turn, or end the conversation. The builder works in a live browser and edits the workflow. Before starting a conversation on a site that needs a login, list the vault (${vaultList(tool)}) and pass the entry whose domain matches start_url as credential; the builder can't use a stored login it isn't given. A message or answer returns the conversation_id, a handle and links.builder, the conversation's page in the CloudCruise dashboard, where the user can watch the builder and enter secrets; to follow the turn, use observe, which returns the workflow_id once the builder has saved the workflow. ${STOP} ${END}`,
      inputSchema: inputFor(tool),
      outputSchema: z.object({
        conversation_id: z.string(),
        handle: z.string().optional(),
        workflow_id: z.string().optional(),
        after: z.string().optional(),
        next: z.string().optional(),
        conversation_cleared: z.boolean().optional(),
        statusMessage: z.string().optional(),
        interrupted: z.boolean().optional(),
        ended: z.boolean().optional(),
        answers: z.array(z.object({ field: z.string(), answer: z.unknown() })).optional(),
        unanswered: z.array(z.string()).optional(),
        links: linksSchema
      }),
      annotations: { title: "Build a workflow", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      _meta: { "anthropic/alwaysLoad": true }
    },
    async (args, ctx) => {
      const problem = checkInput(args)
      if (problem) return errorResult(problem)
      const api = client(tool, ctx, args.workspace_id)
      if (args.action === "interrupt" || args.action === "end") return control(api, args.action, args.conversation_id!)
      const handle = (id: string) => formatHandle({ kind: "turn", workspaceId: args.workspace_id, id })
      try {
        let id = args.conversation_id ?? (await start(api, args, ctx, timing))
        if (!id) return errorResult("The CloudCruise API started no builder conversation: its reply had no conversation id.")
        let cleared = false
        // The writes return once the turn reads as processing, naming the open turn, so the
        // cursor comes from their replies; no read follows that could fail after the turn started.
        let turnId: string | undefined
        let echoed: Echo | undefined
        if (args.responses) {
          const answered = await answer(api, id, args.responses)
          if ("refused" in answered) return answered.refused
          turnId = answered.turnId
          echoed = { answers: answered.answers, unanswered: answered.unanswered }
        } else {
          let sent: string | undefined
          try {
            sent = await send(api, id, args.message!)
          } catch (err) {
            // A new conversation exists now: hand back its handle so a retry doesn't start another.
            if (!args.conversation_id) return keptHandle(handle(id), "The conversation started, but the message failed", id, err, tool.config.appUrl)
            // As the CLI's send does: a cleared conversation's message belongs to the one it continues as.
            const successor = successorOf(err)
            if (!successor) throw err
            try {
              sent = await send(api, successor, args.message!)
            } catch (err) {
              return keptHandle(handle(successor), "The conversation was cleared and continues as a new one, but the message failed", successor, err, tool.config.appUrl)
            }
            id = successor
            cleared = true
          }
          turnId = sent
        }
        const out: Record<string, unknown> = { handle: handle(id), conversation_id: id }
        // A new conversation's workflow isn't saved yet, so its id can't run; one started from a workflow can.
        if (args.workflow_id) out.workflow_id = args.workflow_id
        out.links = links(tool.config.appUrl, { conversationId: id, workflowId: args.workflow_id })
        if (turnId) {
          out.after = formatTurnCursor(turnCursor({ phase: "processing", turnId }))
          out.next = `${FOLLOW} with this handle and after${UNTIL_DONE}`
        } else {
          out.next = `${FOLLOW} with this handle, without after${UNTIL_DONE}`
        }
        if (!args.conversation_id) {
          out.statusMessage = args.credential
            ? `Started with the vault login ${args.credential.permissioned_user_id} on ${args.credential.domain}.`
            : `Started without a vault login. If the site needs one, end this conversation (build with action end) and start again with credential from ${vaultList(tool)}, or answer the builder's login question with that entry.`
        }
        if (echoed) {
          out.answers = echoed.answers
          out.unanswered = echoed.unanswered
          if (echoed.unanswered.length) {
            out.statusMessage = `Sent. No answer for ${echoed.unanswered.map((n) => `"${n}"`).join(", ")}: the builder treats ${echoed.unanswered.length === 1 ? "it" : "them"} as unknown.`
          }
        }
        if (cleared) {
          out.conversation_cleared = true
          out.statusMessage = "That conversation was cleared; the message went to the one it continues as, which this handle names."
        }
        return structured(out)
      } catch (err) {
        return failure(err)
      }
    }
  )
}

function checkInput(args: Input): string | undefined {
  if (args.action === "interrupt" || args.action === "end") {
    if (!args.conversation_id) return `${args.action} acts on a conversation: pass its conversation_id.`
    if (args.message !== undefined || args.responses !== undefined || args.workflow_id || args.name || args.start_url) {
      return `${args.action} takes only workspace_id and conversation_id.`
    }
    return undefined
  }
  if ((args.message === undefined) === (args.responses === undefined)) {
    return "Pass either message or responses, not both and not neither."
  }
  if (args.conversation_id) {
    if (args.workflow_id || args.name || args.start_url || args.credential) {
      return "workflow_id, name, start_url and credential start a new conversation; omit them when continuing one with conversation_id."
    }
    return undefined
  }
  if (args.responses) return "responses answer a question in an existing conversation: pass its conversation_id."
  if (args.workflow_id) {
    if (args.name || args.start_url) return "Starting from workflow_id takes the workflow's own name and start URL; omit name and start_url."
    return undefined
  }
  if (!args.name || !args.start_url) {
    return "A new conversation needs name and start_url, or workflow_id to start from an existing workflow."
  }
  return undefined
}

// The API returns only once the builder browser is up, which can take about a minute.
// A progress notification opens the response as a stream, so clients that drop a call
// silent for 60 s keep this one; the later ones keep it from looking idle.
async function start(api: StrataClient, args: Input, ctx: ServerContext, timing: BuildTiming): Promise<string | undefined> {
  // Both starts bind the vault login the same way; the builder signs in with it.
  const login = args.credential
    ? { permissionedUserId: args.credential.permissioned_user_id, authUrl: args.credential.domain }
    : {}
  const started = args.workflow_id
    ? api.post<{ conversationId?: unknown }>("/workflow-builder/agent/session/from-workflow", {
        workflowId: args.workflow_id,
        // Empty template inputs leave the builder's selectors with nothing to match.
        useExampleInputs: true,
        ...login
      })
    : api.post<{ conversationId?: unknown }>("/workflow-builder/agent/session", { name: args.name, startUrl: args.start_url, ...login })
  const progressToken = ctx.mcpReq._meta?.progressToken
  let timer: ReturnType<typeof setInterval> | undefined
  if (progressToken !== undefined) {
    let progress = 0
    const report = () =>
      void ctx.mcpReq
        .notify({
          method: "notifications/progress",
          params: { progressToken, progress: progress++, message: "Starting the builder browser" }
        })
        .catch(() => {})
    report()
    timer = setInterval(report, timing.progressMs)
  }
  try {
    // Only the id is read: the reply also carries the live browser's viewer token.
    const { conversationId } = await started
    return typeof conversationId === "string" && conversationId ? conversationId : undefined
  } finally {
    clearInterval(timer)
  }
}

// /message and /respond name the open turn: the new one, or the one an answer continues.
// An API that predates the field names none, and the caller observes without after.
function openTurn(reply: { turnId?: unknown } | undefined): string | undefined {
  return typeof reply?.turnId === "string" && reply.turnId ? reply.turnId : undefined
}

/** Sends a message; returns the open turn's id. */
async function send(api: StrataClient, id: string, text: string): Promise<string | undefined> {
  return openTurn(await api.post<{ turnId?: unknown }>(builderPath(id, "message"), { text }))
}

async function answer(
  api: StrataClient,
  id: string,
  responses: Record<string, unknown>
): Promise<{ refused: CallToolResult } | ({ turnId?: string } & Echo)> {
  let state: TurnState
  try {
    state = await api.get<TurnState>(builderPath(id, "turn-state"))
  } catch (err) {
    if (!isGone(err)) throw err
    const successor = successorOf(err)
    return {
      refused: errorResult(
        successor
          ? `This conversation was cleared and continues as ${successor}. Its question belonged to the old one: send a message to ${successor} with build instead.`
          : `${GONE} Start a new one with build.`
      )
    }
  }
  if (state.phase !== "awaiting-human-input" || !state.humanInput) {
    return { refused: errorResult("The builder isn't waiting on a question; send a message instead.") }
  }
  const keyed = keyByField(state.humanInput.fields ?? [], responses)
  if ("refused" in keyed) return keyed
  const fields = state.humanInput.fields ?? []
  const reply = await api.post<{ turnId?: unknown; unanswered?: unknown }>(builderPath(id, "respond"), {
    messageId: state.humanInput.messageId,
    responses: keyed.responses
  })
  return { turnId: openTurn(reply), ...echo(fields, keyed.responses, reply?.unanswered) }
}

interface Echo {
  answers: { field: string; answer: unknown }[]
  unanswered: string[]
}

// Each answer goes back beside its field, and every field left out is named, so a partial
// answer never reads as a full one. The API's own list wins when it sends one.
function echo(fields: Record<string, unknown>[], responses: Record<string, unknown>, fromApi: unknown): Echo {
  const answers = Object.entries(responses).map(([field, answer]) => ({ field, answer }))
  const blank = (v: unknown) => v === undefined || v === null || (typeof v === "string" && v.trim() === "")
  const unanswered =
    Array.isArray(fromApi) && fromApi.every((n) => typeof n === "string")
      ? (fromApi as string[])
      : fields
          .filter((f) => f.type !== "error" && typeof f.name === "string" && blank(responses[f.name]))
          .map((f) => f.name as string)
  return { answers: answers.filter((a) => !blank(a.answer)), unanswered }
}

// The builder reads each answer by its field's name only. An answer under any other key,
// such as the variableName observe shows beside it, would be stored and never read.
function keyByField(
  fields: Record<string, unknown>[],
  responses: Record<string, unknown>
): { refused: CallToolResult } | { responses: Record<string, unknown> } {
  const names = fields.map((f) => f.name).filter((n): n is string => typeof n === "string")
  if (names.length === 0) return { responses }
  const hints = Object.keys(responses)
    .filter((key) => !names.includes(key) && !key.includes("\u0000"))
    .map((key) => {
      const owner = fields.find((f) => f.variableName === key)
      return owner ? `"${key}" is the variableName of "${owner.name}"` : `"${key}" names no field`
    })
  if (hints.length === 0) return { responses }
  return {
    refused: errorResult(
      `${hints.join("; ")}. Key each answer by the field's answer_key: ${names.map((n) => `"${n}"`).join(", ")}.`
    )
  }
}

// Interrupt and end never follow a cleared conversation to its successor: that would stop
// or close a conversation the caller didn't name. They say where it continues instead.
async function control(api: StrataClient, action: "interrupt" | "end", id: string): Promise<CallToolResult> {
  try {
    if (action === "interrupt") {
      await api.post(builderPath(id, "interrupt"))
      return structured({
        conversation_id: id,
        interrupted: true,
        next: "The conversation stays open: send the next message with build."
      })
    }
    await api.delete(`/workflow-builder/agent/${id}`)
    return structured({ conversation_id: id, ended: true })
  } catch (err) {
    const successor = successorOf(err)
    if (successor) {
      return errorResult(
        `This conversation was cleared and continues as ${successor}; nothing was changed. To ${action} that one, call build with action ${action} and conversation_id ${successor}.`
      )
    }
    return failure(err)
  }
}

// The conversation exists but the message didn't reach it: an error that still carries the handle.
function keptHandle(handle: string, what: string, id: string, err: unknown, appUrl: string | undefined): CallToolResult {
  const reason = failure(err).content.map((c) => (c.type === "text" ? c.text : "")).join(" ")
  const out = {
    handle,
    conversation_id: id,
    links: links(appUrl, { conversationId: id }),
    next: `Send the message again with build and conversation_id ${id}.`
  }
  return {
    isError: true,
    content: [{ type: "text", text: `${what}: ${reason} ${out.next} ${JSON.stringify(out)}` }],
    structuredContent: out
  }
}

function failure(err: unknown): CallToolResult {
  if (err instanceof ApiError) {
    if (err.code === "SESSION_BUSY") {
      return errorResult("The builder is still working on the last message. Follow it with observe, then send again.")
    }
    if (err.code === "ALREADY_ANSWERED") return errorResult("That question was already answered.")
    if (isGone(err)) return errorResult(`${GONE} Start a new one with build.`)
  }
  return apiFailure(err)
}
