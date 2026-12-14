import type { McpServer } from "@modelcontextprotocol/server"
import * as z from "zod/v4"
import { apiFailure, client, structured, workspaceIdInput, type ToolContext } from "./common.js"

interface VaultSummaryRow {
  permissioned_user_id: string
  domain: string
  user_alias?: string | null
  updated_at?: string | null
}

const vaultEntrySchema = z.object({
  permissioned_user_id: z.string(),
  domain: z.string(),
  display_name: z.string().nullable(),
  updated_at: z.string().nullable()
})

export function registerVaultTools(server: McpServer, tool: ToolContext): void {
  server.registerTool(
    "list_vault_entries",
    {
      title: "List vault entries",
      description:
        "List saved credential references in a CloudCruise workspace (permissioned_user_id, domain, display name, and last update). Returns metadata only—never passwords, tokens, or secrets. Use permissioned_user_id and domain when passing a credential reference to run or build.",
      inputSchema: z.object({
        workspace_id: workspaceIdInput,
        domain: z
          .string()
          .min(1)
          .optional()
          .describe("Optional case-insensitive substring filter on the entry domain.")
      }),
      outputSchema: z.object({
        entries: z.array(vaultEntrySchema)
      }),
      annotations: { title: "List vault entries", readOnlyHint: true, destructiveHint: false, openWorldHint: false }
    },
    async ({ workspace_id, domain }, ctx) => {
      const api = client(tool, ctx, workspace_id)
      try {
        const rows = await api.get<VaultSummaryRow[]>("/vault/summaries")
        const needle = domain?.toLowerCase()
        const entries = rows
          .filter((row) => !needle || row.domain.toLowerCase().includes(needle))
          .map((row) => ({
            permissioned_user_id: row.permissioned_user_id,
            domain: row.domain,
            display_name: row.user_alias ?? null,
            updated_at: row.updated_at ?? null
          }))
        return structured({ entries })
      } catch (err) {
        return apiFailure(err)
      }
    }
  )
}
