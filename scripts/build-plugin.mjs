#!/usr/bin/env node
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"

const root = join(import.meta.dirname, "..")
const pluginDir = join(root, "plugin")
const outDir = join(root, "out")
const args = process.argv.slice(2)

const manifest = JSON.parse(readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf8"))
const openai = JSON.parse(readFileSync(join(root, "plugin-src", "openai.json"), "utf8"))

function copySkills(dest) {
  mkdirSync(join(dest, "skills"), { recursive: true })
  for (const entry of readdirSync(join(root, "skills"))) {
    if (entry === "_shared" || entry === "README.md") continue
    execFileSync("cp", ["-RL", join(root, "skills", entry), join(dest, "skills", entry)])
  }
}

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name)
    if (lstatSync(p).isSymbolicLink()) throw new Error(`symlink in generated plugin: ${p}`)
    return d.isDirectory() ? walk(p) : [p]
  })
}

function verify(dest) {
  const files = walk(dest)
  for (const skill of readdirSync(join(dest, "skills"))) {
    if (!existsSync(join(dest, "skills", skill, "SKILL.md"))) throw new Error(`skills/${skill} has no SKILL.md`)
  }
  return files
}

function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n")
}

function buildClaude(dest) {
  mkdirSync(join(dest, ".claude-plugin"), { recursive: true })
  writeJson(join(dest, ".claude-plugin", "plugin.json"), { ...manifest, icon: "./icon.svg" })
  cpSync(join(root, "assets", "icon.svg"), join(dest, "icon.svg"))
  cpSync(join(root, "plugin-src", "README.md"), join(dest, "README.md"))
  cpSync(join(root, "LICENSE"), join(dest, "LICENSE"))
  copySkills(dest)
  return verify(dest)
}

function openaiGaps() {
  const gaps = []
  if (!openai.mcp.auth.client.clientId) gaps.push("plugin-src/openai.json mcp.auth.client.clientId (prod ChatGPT OAuth client)")
  if (!openai.extensions["com.openai"].review.demo_recording_url) gaps.push("review.demo_recording_url (demo video)")
  const short = openai.extensions["com.openai"].interface.shortDescription
  if (short.length > 30) gaps.push(`interface.shortDescription is ${short.length} characters, limit 30`)
  return gaps
}

function buildOpenai(dest) {
  const { displayName, icon, ...portable } = manifest
  writeJson(join(dest, "plugin.json"), {
    $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
    ...portable,
    extensions: openai.extensions
  })
  const { url, auth } = openai.mcp
  writeJson(join(dest, "mcp.json"), {
    $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
    mcpServers: {
      cloudcruise: { type: "streamable-http", url, extensions: { "com.openai": { auth } } }
    }
  })
  mkdirSync(join(dest, "assets"))
  cpSync(join(root, "assets", "logo-512.png"), join(dest, "assets", "logo.png"))
  copySkills(dest)
  return verify(dest)
}

function diff(expected, actual) {
  const list = (dir) => (existsSync(dir) ? walk(dir).map((p) => relative(dir, p)).sort() : [])
  const a = list(expected)
  const b = list(actual)
  const changed = [...new Set([...a, ...b])].filter(
    (f) => !a.includes(f) || !b.includes(f) || !readFileSync(join(expected, f)).equals(readFileSync(join(actual, f)))
  )
  return changed
}

if (args.includes("--check")) {
  const tmp = mkdtempSync(join(tmpdir(), "cc-plugin-"))
  buildClaude(tmp)
  const changed = diff(tmp, pluginDir)
  if (changed.length) {
    console.error(`plugin/ is out of date (${changed.join(", ")}). Run: node scripts/build-plugin.mjs`)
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
