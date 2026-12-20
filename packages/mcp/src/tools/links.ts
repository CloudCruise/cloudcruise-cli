import * as z from "zod/v4"

/** What a result can link to in the CloudCruise dashboard. */
export interface LinkTargets {
  conversationId?: string
  workflowId?: string
  runId?: string
  vault?: boolean
}

export interface Links {
  builder?: string
  workflow?: string
  run?: string
  vault?: string
}

/** Dashboard URLs for the given ids, or undefined when the server knows no dashboard. */
export function links(appUrl: string | undefined, to: LinkTargets): Links | undefined {
  if (!appUrl) return undefined
  const out: Links = {}
  if (to.conversationId) out.builder = `${appUrl}/workflows/builder/${encodeURIComponent(to.conversationId)}`
  if (to.workflowId) out.workflow = `${appUrl}/workflows/${encodeURIComponent(to.workflowId)}`
  // The dashboard has no page per run: the runs list opens the one its sessionId names.
  if (to.runId) out.run = `${appUrl}/runs?sessionId=${encodeURIComponent(to.runId)}`
  if (to.vault) out.vault = `${appUrl}/vault`
  return Object.keys(out).length ? out : undefined
}

/** The links field of a tool's outputSchema. */
export const linksSchema = z
  .object({ builder: z.string(), workflow: z.string(), run: z.string(), vault: z.string() })
  .partial()
  .optional()
