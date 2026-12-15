import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { Command } from "commander"
import { registerSnapshotCommands } from "../dist/src/commands/snapshot.js"

const CLI = fileURLToPath(new URL("../dist/bin/cloudcruise.js", import.meta.url))

function runCli(args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf-8",
    env: { ...process.env, NO_UPDATE_NOTIFIER: "1", CLOUDCRUISE_SKILLS_AUTO_UPDATE: "0" }
  })
}

test("snapshot command registers only fetch (suggest and test removed)", () => {
  const program = new Command()
  registerSnapshotCommands(program)

  const snapshot = program.commands.find((c) => c.name() === "snapshot")
  assert.ok(snapshot, "expected snapshot command to be registered")

  const subcommands = snapshot.commands.map((c) => c.name())
  assert.deepEqual(subcommands, ["fetch"])
})

test("CLI snapshot --help lists fetch and omits suggest and test", () => {
  const res = runCli(["snapshot", "--help"])
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /\bfetch\b/)
  assert.doesNotMatch(res.stdout, /\bsuggest\b/)
  assert.doesNotMatch(res.stdout, /\btest\b/)
})

test("CLI snapshot fetch --help succeeds and documents options", () => {
  const res = runCli(["snapshot", "fetch", "--help"])
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /--output-dir/)
  assert.match(res.stdout, /--html/)
  assert.match(res.stdout, /--image/)
})

test("CLI rejects removed snapshot suggest and snapshot test subcommands", () => {
  for (const args of [
    ["snapshot", "suggest"],
    ["snapshot", "test", "//button"]
  ]) {
    const res = runCli(args)
    assert.notEqual(res.status, 0, `expected non-zero exit for ${args.join(" ")}`)
    assert.match(res.stderr, /unknown command/i)
  }
})
