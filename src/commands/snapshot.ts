import { Command } from "commander"
import { mkdirSync, writeFileSync } from "fs"
import { join } from "path"
import { resolveAuth } from "../core/auth.js"
import { ApiClient } from "../core/api-client.js"
import { outputJson, outputError } from "../core/output.js"
import { addAuthOptions, type AuthOptions } from "../core/auth-options.js"

interface SnapshotScreenshot {
  signed_screenshot_url: string
  node_display_name: string
  node_id: string
  timestamp: string
  error_screenshot: boolean
  retry_index: number
  full_length_screenshot: boolean
  metadata: Record<string, unknown>
}

interface DebugSnapshotResponse {
  page_snapshot_url?: string
  screenshots?: SnapshotScreenshot[]
}

interface RunResponse {
  screenshot_urls?: SnapshotScreenshot[]
}

function assertAllowedDownloadUrl(rawUrl: string): URL {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error(`Invalid snapshot download URL: ${rawUrl}`)
  }

  if (url.protocol !== "https:") {
    throw new Error(`Refusing non-HTTPS snapshot download URL: ${rawUrl}`)
  }

  const host = url.hostname.toLowerCase()
  const allowed =
    host === "cloudcruise.com" ||
    host.endsWith(".cloudcruise.com") ||
    host === "cloudcruise.app" ||
    host.endsWith(".cloudcruise.app") ||
    host.endsWith(".supabase.co") ||
    host.endsWith(".storage.supabase.co")

  if (!allowed) {
    throw new Error(`Refusing snapshot download from untrusted host: ${host}`)
  }

  return url
}

async function downloadFile(url: string): Promise<Buffer> {
  const safeUrl = assertAllowedDownloadUrl(url)
  const res = await fetch(safeUrl)
  if (!res.ok) {
    throw new Error(`Download failed (${res.status}): ${url}`)
  }
  return Buffer.from(await res.arrayBuffer())
}

function screenshotFilename(
  screenshot: SnapshotScreenshot,
  index: number
): string {
  const parts: string[] = ["screenshot"]
  if (screenshot.error_screenshot) parts.push("error")
  if (screenshot.full_length_screenshot) parts.push("full")
  if (screenshot.retry_index > 0) parts.push(`retry${screenshot.retry_index}`)
  if (index > 0) parts.push(String(index))
  return parts.join("_") + ".jpeg"
}

export function registerSnapshotCommands(program: Command): void {
  const snapshot = program
    .command("snapshot")
    .description("Work with debug snapshots from runs")

  addAuthOptions(
    snapshot
      .command("fetch <session_id> <node_id>")
      .description(
        "Download snapshot HTML, screenshots, and metadata for a node"
      )
      .option("--output-dir <dir>", "Directory to save files", "./snapshots")
      .option("--html", "Download only the HTML snapshot")
      .option("--image", "Download only the screenshot(s)")
  ).addHelpText("after", `
Examples:
  $ cloudcruise snapshot fetch sess_abc123 node_abc123
  $ cloudcruise snapshot fetch sess_abc123 node_abc123 --output-dir ./debug
  $ cloudcruise snapshot fetch sess_abc123 node_abc123 --html
  $ cloudcruise snapshot fetch sess_abc123 node_abc123 --image
`).action(
    async (
      sessionId: string,
      nodeId: string,
      opts: {
        outputDir: string
        html?: boolean
        image?: boolean
      } & AuthOptions
    ) => {
      try {
        const auth = await resolveAuth(opts)
        const client = new ApiClient(auth)

        const downloadAll = !opts.html && !opts.image
        const wantHtml = downloadAll || !!opts.html
        const wantImage = downloadAll || !!opts.image

        const snapshotData = await client.get<DebugSnapshotResponse>(
          `/run/${sessionId}/debug-snapshots/${nodeId}`
        )

        let screenshots = snapshotData.screenshots ?? []

        if (screenshots.length === 0) {
          const runData = await client.get<RunResponse>(
            `/run/${sessionId}`
          )
          screenshots =
            runData.screenshot_urls?.filter((s) => s.node_id === nodeId) ?? []
        }

        const dir = opts.outputDir
        mkdirSync(dir, { recursive: true })

        const saved: string[] = []

        if (wantHtml && snapshotData.page_snapshot_url) {
          const html = await downloadFile(snapshotData.page_snapshot_url)
          const htmlPath = join(dir, "page.html")
          writeFileSync(htmlPath, html)
          saved.push(htmlPath)
        }

        if (wantImage) {
          for (let i = 0; i < screenshots.length; i++) {
            const s = screenshots[i]
            const filename = screenshotFilename(s, i)
            const imgData = await downloadFile(s.signed_screenshot_url)
            const imgPath = join(dir, filename)
            writeFileSync(imgPath, imgData)
            saved.push(imgPath)
          }
        }

        const metadata = {
          session_id: sessionId,
          node_id: nodeId,
          node_name: screenshots[0]?.node_display_name ?? null,
          timestamp: screenshots[0]?.timestamp ?? null,
          has_html_snapshot: !!snapshotData.page_snapshot_url,
          screenshots: screenshots.map((s, i) => ({
            filename: screenshotFilename(s, i),
            error_screenshot: s.error_screenshot,
            full_length_screenshot: s.full_length_screenshot,
            retry_index: s.retry_index,
            metadata: s.metadata,
            timestamp: s.timestamp
          }))
        }

        if (downloadAll) {
          const metaPath = join(dir, "metadata.json")
          writeFileSync(metaPath, JSON.stringify(metadata, null, 2) + "\n")
          saved.push(metaPath)
        }

        outputJson({ saved, ...metadata })
      } catch (err: unknown) {
        outputError(err instanceof Error ? err.message : String(err))
        process.exit(1)
      }
    }
  )
}
