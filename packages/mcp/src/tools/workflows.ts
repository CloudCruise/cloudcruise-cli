import type { McpServer } from "@modelcontextprotocol/server"
import * as z from "zod/v4"
import { apiFailure, client, structured, workspaceIdInput, type ToolContext } from "./common.js"

interface WorkflowSummaryRow {
  id: string
  name?: string | null
  description?: string | null
  folder_path?: string | null
  updated_at?: string | null
}

interface WorkflowFolderEntry {
  name: string
  path: string
  workflow_count: number
}

interface WorkflowFolderResponse {
  folderPath?: string
  folders?: WorkflowFolderEntry[]
  workflows?: WorkflowSummaryRow[]
  workflowTotal?: number
  page?: number
  pageSize?: number
}

interface WorkflowDetailRow {
  id?: string
  name?: string | null
  description?: string | null
  folder_path?: string | null
  version?: string | null
}

interface WorkflowMetadataRow {
  input_schema?: Record<string, unknown>
  vault_schema?: Record<string, unknown>
  version?: string | null
}

const workflowSummarySchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  description: z.string().nullable(),
  folder_path: z.string().nullable(),
  updated_at: z.string().nullable()
})

const folderEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  workflow_count: z.number()
})

function pickWorkflow(row: WorkflowSummaryRow) {
  return {
    id: row.id,
    name: row.name ?? null,
    description: row.description ?? null,
    folder_path: row.folder_path ?? null,
    updated_at: row.updated_at ?? null
  }
}

export function registerWorkflowTools(server: McpServer, tool: ToolContext): void {
  server.registerTool(
    "list_workflows",
    {
      title: "List workflows",
      description:
        "List workflows in a CloudCruise workspace, newest first. Filter by folder path or search by workflow name or ID. Returns compact workflow summaries (id, name, description, folder_path, updated_at) without node graphs.",
      inputSchema: z.object({
        workspace_id: workspaceIdInput,
        search: z
          .string()
          .min(1)
          .optional()
          .describe("Search workflows by name or ID across the workspace (or under folder, if set)."),
        folder: z
          .string()
          .min(1)
          .optional()
          .describe("List workflows inside a specific folder path, e.g. \"Billing/Invoices\"."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum workflows to return per page (default 50, max 100)."),
        cursor: z
          .guid()
          .optional()
          .describe("Last workflow id from the previous page (used when search and folder are not set)."),
        page: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Zero-based page number (used when search or folder is set).")
      }),
      outputSchema: z.object({
        workflows: z.array(workflowSummarySchema),
        folders: z.array(folderEntrySchema).optional(),
        total: z.number().optional(),
        page: z.number().optional(),
        page_size: z.number().optional(),
        next_cursor: z.string().optional()
      }),
      annotations: { title: "List workflows", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
    },
    async ({ workspace_id, search, folder, limit, cursor, page }, ctx) => {
      const api = client(tool, ctx, workspace_id)
      const pageSize = limit ?? 50
      try {
        if (search !== undefined || folder !== undefined) {
          const params = new URLSearchParams({ page_size: String(pageSize) })
          if (search !== undefined) params.set("search", search)
          if (folder !== undefined) params.set("folder_path", folder)
          if (page !== undefined) params.set("page", String(page))
          const res = await api.get<WorkflowFolderResponse>(`/workflows/folders?${params.toString()}`)
          const out: Record<string, unknown> = {
            workflows: (res.workflows ?? []).map(pickWorkflow),
            total: res.workflowTotal ?? (res.workflows?.length ?? 0),
            page: res.page ?? (page ?? 0),
            page_size: res.pageSize ?? pageSize
          }
          if (res.folders?.length) {
            out.folders = res.folders.map((f) => ({
              name: f.name,
              path: f.path,
              workflow_count: f.workflow_count
            }))
          }
          return structured(out)
        }

        const params = new URLSearchParams({ view: "summary", limit: String(pageSize) })
        if (cursor !== undefined) params.set("cursor", cursor)
        const rows = await api.get<WorkflowSummaryRow[]>(`/workflows?${params.toString()}`)
        const workflows = rows.map(pickWorkflow)
        const out: Record<string, unknown> = { workflows }
        if (workflows.length === pageSize && workflows.at(-1)?.id) {
          out.next_cursor = workflows.at(-1)!.id
        }
        return structured(out)
      } catch (err) {
        return apiFailure(err)
      }
    }
  )

  server.registerTool(
    "get_workflow",
    {
      title: "Get a workflow",
      description:
        "Get a workflow's name, description, folder, version, input schema, and required vault credentials. Use this before calling run to check what inputs the workflow expects.",
      inputSchema: z.object({
        workspace_id: workspaceIdInput,
        workflow_id: z.guid().describe("The workflow ID."),
        version: z
          .string()
          .min(1)
          .optional()
          .describe("Optional exact semver or range (e.g. \"2.1.0\" or \"2.x\") instead of the default branch head.")
      }),
      outputSchema: z.object({
        workflow_id: z.string(),
        name: z.string().nullable(),
        description: z.string().nullable(),
        folder_path: z.string().nullable(),
        version: z.string().nullable(),
        input_schema: z.record(z.string(), z.unknown()),
        vault_schema: z.record(z.string(), z.unknown())
      }),
      annotations: { title: "Get a workflow", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
    },
    async ({ workspace_id, workflow_id, version }, ctx) => {
      const api = client(tool, ctx, workspace_id)
      const metadataPath = version
        ? `/workflows/${workflow_id}/metadata?${new URLSearchParams({ version }).toString()}`
        : `/workflows/${workflow_id}/metadata`
      try {
        const [detail, metadata] = await Promise.all([
          api.get<WorkflowDetailRow>(`/workflows/${workflow_id}`),
          api.get<WorkflowMetadataRow>(metadataPath)
        ])
        return structured({
          workflow_id,
          name: detail.name ?? null,
          description: detail.description ?? null,
          folder_path: detail.folder_path ?? null,
          version: metadata.version ?? detail.version ?? null,
          input_schema: metadata.input_schema ?? {},
          vault_schema: metadata.vault_schema ?? {}
        })
      } catch (err) {
        return apiFailure(err)
      }
    }
  )
}
