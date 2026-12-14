import type { McpServer } from "@modelcontextprotocol/server"
import * as z from "zod/v4"
import { apiFailure, client, structured, workspaceIdInput, type ToolContext } from "./common.js"

const RUN_STATUSES = [
  "execution.queued",
  "execution.start",
  "execution.paused",
  "execution.requeued",
  "execution.success",
  "execution.failed",
  "execution.stopped"
] as const

interface FilteredRunRow {
  session_id: string
  workflow_id?: string | null
  status: string
  created_at?: string | null
  execution_start?: string | null
  execution_end?: string | null
  dry_run?: boolean | null
}

interface RunErrorRow {
  message?: string | null
  error_code?: string | null
  full_url?: string | null
  created_at?: string | null
}

interface RunVideoRow {
  signed_screen_recording_url: string
  signed_screen_recording_url_expires?: string | null
}

interface RunScreenshotRow {
  signed_screenshot_url: string
  node_display_name?: string | null
  error_screenshot?: boolean
  signed_screenshot_url_expires?: string | null
}

interface RunFileRow {
  file_name: string
  signed_file_url: string
  signed_file_url_expires?: string | null
}

interface RunDetailRow {
  session_id?: string
  workflow_id?: string | null
  status: string
  cumulative_duration?: number | null
  session_retries?: number | null
  created_at?: string | null
  finalized_at?: string | null
  details_expired?: boolean
  data?: unknown
  errors?: RunErrorRow[]
  video_urls?: RunVideoRow[]
  screenshot_urls?: RunScreenshotRow[]
  file_urls?: RunFileRow[] | null
}

interface InterruptResponse {
  success?: boolean
  status?: string
  message?: string
}

const runSummarySchema = z.object({
  run_id: z.string(),
  workflow_id: z.string().nullable(),
  status: z.string(),
  created_at: z.string().nullable(),
  execution_start: z.string().nullable(),
  execution_end: z.string().nullable(),
  dry_run: z.boolean().nullable()
})

export function registerRunTools(server: McpServer, tool: ToolContext): void {
  server.registerTool(
    "list_runs",
    {
      title: "List workflow runs",
      description:
        "List workflow runs in a CloudCruise workspace, newest first. Without start_time, returns runs from the last 24 hours. Use get_run with a run_id to read a run's output data, errors, screenshots, and screen recording.",
      inputSchema: z.object({
        workspace_id: workspaceIdInput,
        workflow_id: z.guid().optional().describe("Filter to runs of this workflow."),
        status: z.enum(RUN_STATUSES).optional().describe("Filter by execution status."),
        start_time: z
          .string()
          .optional()
          .describe("Earliest run creation time (ISO 8601). Defaults to 24 hours ago."),
        end_time: z.string().optional().describe("Latest run creation time (ISO 8601)."),
        keyword: z.string().min(1).optional().describe("Search keyword matching run inputs or details."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum runs to return (default 25, max 100)."),
        cursor: z
          .string()
          .optional()
          .describe("The created_at timestamp of the last run from the previous page.")
      }),
      outputSchema: z.object({
        runs: z.array(runSummarySchema),
        next_cursor: z.string().optional()
      }),
      annotations: { title: "List workflow runs", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
    },
    async ({ workspace_id, workflow_id, status, start_time, end_time, keyword, limit, cursor }, ctx) => {
      const api = client(tool, ctx, workspace_id)
      const pageSize = limit ?? 25
      const params = new URLSearchParams({ limit: String(pageSize) })
      if (workflow_id !== undefined) params.set("workflow_id", workflow_id)
      if (status !== undefined) params.set("status", status)
      if (start_time !== undefined) params.set("start_time", start_time)
      if (end_time !== undefined) params.set("end_time", end_time)
      if (keyword !== undefined) params.set("keyword", keyword)
      if (cursor !== undefined) params.set("cursor", cursor)
      try {
        const rows = await api.get<FilteredRunRow[]>(`/runs?${params.toString()}`)
        const runs = rows.map((r) => ({
          run_id: r.session_id,
          workflow_id: r.workflow_id ?? null,
          status: r.status,
          created_at: r.created_at ?? null,
          execution_start: r.execution_start ?? null,
          execution_end: r.execution_end ?? null,
          dry_run: r.dry_run ?? null
        }))
        const out: Record<string, unknown> = { runs }
        const lastCreatedAt = runs.at(-1)?.created_at
        if (runs.length === pageSize && lastCreatedAt) {
          out.next_cursor = lastCreatedAt
        }
        return structured(out)
      } catch (err) {
        return apiFailure(err)
      }
    }
  )

  server.registerTool(
    "get_run",
    {
      title: "Get a workflow run",
      description:
        "Get the status, duration, output data, errors, screenshots, files, and screen recording links for one CloudCruise workflow run.",
      inputSchema: z.object({
        run_id: z.string().min(1).describe("The run ID (session_id) returned by run, observe, or list_runs.")
      }),
      outputSchema: z.object({
        run_id: z.string(),
        workflow_id: z.string().nullable(),
        status: z.string(),
        cumulative_duration: z.number().nullable(),
        session_retries: z.number().nullable(),
        created_at: z.string().nullable(),
        finalized_at: z.string().nullable(),
        details_expired: z.boolean(),
        data: z.unknown(),
        errors: z.array(
          z.object({
            message: z.string().nullable(),
            error_code: z.string().nullable(),
            url: z.string().nullable(),
            created_at: z.string().nullable()
          })
        ),
        video_urls: z.array(
          z.object({
            url: z.string(),
            expires_at: z.string().nullable()
          })
        ),
        screenshot_urls: z.array(
          z.object({
            url: z.string(),
            node: z.string().nullable(),
            is_error: z.boolean(),
            expires_at: z.string().nullable()
          })
        ),
        file_urls: z.array(
          z.object({
            file_name: z.string(),
            url: z.string(),
            expires_at: z.string().nullable()
          })
        )
      }),
      annotations: { title: "Get a workflow run", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
    },
    async ({ run_id }, ctx) => {
      const api = client(tool, ctx)
      try {
        const r = await api.get<RunDetailRow>(`/run/${encodeURIComponent(run_id)}`)
        return structured({
          run_id: r.session_id ?? run_id,
          workflow_id: r.workflow_id ?? null,
          status: r.status,
          cumulative_duration: r.cumulative_duration ?? null,
          session_retries: r.session_retries ?? null,
          created_at: r.created_at ?? null,
          finalized_at: r.finalized_at ?? null,
          details_expired: r.details_expired ?? false,
          data: r.data ?? null,
          errors: (r.errors ?? []).map((e) => ({
            message: e.message ?? null,
            error_code: e.error_code ?? null,
            url: e.full_url ?? null,
            created_at: e.created_at ?? null
          })),
          video_urls: (r.video_urls ?? []).map((v) => ({
            url: v.signed_screen_recording_url,
            expires_at: v.signed_screen_recording_url_expires ?? null
          })),
          screenshot_urls: (r.screenshot_urls ?? []).map((s) => ({
            url: s.signed_screenshot_url,
            node: s.node_display_name ?? null,
            is_error: s.error_screenshot ?? false,
            expires_at: s.signed_screenshot_url_expires ?? null
          })),
          file_urls: Array.isArray(r.file_urls)
            ? r.file_urls.map((f) => ({
                file_name: f.file_name,
                url: f.signed_file_url,
                expires_at: f.signed_file_url_expires ?? null
              }))
            : []
        })
      } catch (err) {
        return apiFailure(err)
      }
    }
  )

  server.registerTool(
    "stop_run",
    {
      title: "Stop a workflow run",
      description:
        "Stop a running workflow run or remove a queued run from the queue. The run ends with status execution.stopped and cannot be resumed.",
      inputSchema: z.object({
        workspace_id: workspaceIdInput,
        run_id: z.string().min(1).describe("The run ID (session_id) to stop."),
        force: z
          .boolean()
          .optional()
          .describe("Set to true to stop immediately without waiting for workflow cancel cleanup.")
      }),
      outputSchema: z.object({
        run_id: z.string(),
        stopped: z.boolean(),
        status: z.string(),
        message: z.string()
      }),
      annotations: { title: "Stop a workflow run", readOnlyHint: false, destructiveHint: true, openWorldHint: false }
    },
    async ({ workspace_id, run_id, force }, ctx) => {
      const api = client(tool, ctx, workspace_id)
      const path = `/run/${encodeURIComponent(run_id)}/interrupt${force ? "?force=true" : ""}`
      try {
        const res = await api.post<InterruptResponse>(path)
        return structured({
          run_id,
          stopped: res.success ?? true,
          status: res.status ?? "stopping",
          message: res.message ?? "Run interrupt triggered"
        })
      } catch (err) {
        return apiFailure(err)
      }
    }
  )
}
