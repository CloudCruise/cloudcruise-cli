#!/usr/bin/env node
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"

const root = join(import.meta.dirname, "..")
const pluginDir = join(root, "plugin")
const outDir = join(root, "out")
const args = process.argv.slice(2)

const read = (...p) => JSON.parse(readFileSync(join(root, ...p), "utf8"))
const rootManifest = read(".claude-plugin", "plugin.json")
const source = read("plugin-src", "manifest.json")
const openai = read("plugin-src", "openai.json")

const manifest = {
  name: rootManifest.name,
  version: rootManifest.version,
  description: source.description,
  author: rootManifest.author,
  homepage: rootManifest.homepage,
  repository: rootManifest.repository,
  license: rootManifest.license,
  keywords: source.keywords
}

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name)
    if (lstatSync(p).isSymbolicLink()) throw new Error(`symlink in generated plugin: ${p}`)
    return d.isDirectory() ? walk(p) : [p]
  })
}

function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n")
}

function buildClaude(dest) {
  mkdirSync(join(dest, ".claude-plugin"), { recursive: true })
  writeJson(join(dest, ".claude-plugin", "plugin.json"), { ...manifest, icon: "./icon.svg", privacyPolicyUrl: openai.extensions["com.openai"].interface.privacyPolicyURL })
  writeJson(join(dest, ".mcp.json"), {
    mcpServers: { cloudcruise: { type: "http", url: source.mcp.url, oauth: source.mcp.claudeCode } }
  })
  cpSync(join(root, "assets", "icon.svg"), join(dest, "icon.svg"))
  cpSync(join(root, "plugin-src", "README.md"), join(dest, "README.md"))
  cpSync(join(root, "LICENSE"), join(dest, "LICENSE"))
  return walk(dest)
}

function buildOpenai(dest) {
  writeJson(join(dest, "plugin.json"), {
    $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
    ...manifest,
    extensions: openai.extensions
  })
  writeJson(join(dest, "mcp.json"), {
    $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
    mcpServers: {
      cloudcruise: { type: "streamable-http", url: source.mcp.url, extensions: { "com.openai": { auth: openai.mcp.auth } } }
    }
  })
  mkdirSync(join(dest, "assets"))
  cpSync(join(root, "assets", "logo-512.png"), join(dest, "assets", "logo.png"))
  return walk(dest)
}

function openaiGaps() {
  const gaps = []
  const meta = openai.extensions["com.openai"]
  if (!openai.mcp.auth.client.clientId) gaps.push("plugin-src/openai.json mcp.auth.client.clientId")
  if (!meta.review.demo_recording_url) gaps.push("review.demo_recording_url (demo video)")
  if (meta.interface.shortDescription.length > 30) gaps.push("interface.shortDescription is over 30 characters")
  return gaps
}

function diff(expected, actual) {
  const list = (dir) => (existsSync(dir) ? walk(dir).map((p) => relative(dir, p)).sort() : [])
  const a = list(expected)
  const b = list(actual)
  return [...new Set([...a, ...b])].filter(
    (f) => !a.includes(f) || !b.includes(f) || !readFileSync(join(expected, f)).equals(readFileSync(join(actual, f)))
  )
}

if (args.includes("--check")) {
  const tmp = mkdtempSync(join(tmpdir(), "cc-plugin-"))
  buildClaude(tmp)
  const changed = diff(tmp, pluginDir)
  if (changed.length) {
    console.error(`plugin/ is out of date (${changed.join(", ")}). Run: npm run build:plugin`)
    process.exit(1)
  }
  console.log("plugin/ is up to date")
} else if (args.includes("--openai")) {
  const staging = join(outDir, "openai-plugin")
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging, { recursive: true })
  const files = buildOpenai(staging)
  const gaps = openaiGaps()
  const zipPath = join(outDir, `cloudcruise-openai-plugin-v${manifest.version}${gaps.length ? "-DRAFT" : ""}.zip`)
  rmSync(zipPath, { force: true })
  execFileSync("zip", ["-q", "-r", "-X", zipPath, "."], { cwd: staging })
  console.log(`built ${zipPath} (${files.length} files, v${manifest.version})`)
  if (gaps.length) console.log(`DRAFT, missing:\n- ${gaps.join("\n- ")}`)
} else {
  rmSync(pluginDir, { recursive: true, force: true })
  const files = buildClaude(pluginDir)
  console.log(`wrote plugin/ (${files.length} files, v${manifest.version})`)
}
