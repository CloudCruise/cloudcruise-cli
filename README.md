# CloudCruise CLI

[![MIT License](https://img.shields.io/badge/License-MIT-red.svg?style=flat-square)](https://opensource.org/licenses/MIT)
![NPM Downloads](https://img.shields.io/npm/dw/@cloudcruise/cli)
[![GitHub Repo stars](https://img.shields.io/github/stars/CloudCruise/cloudcruise-cli?style=flat-square&logo=GitHub&label=cloudcruise-cli)](https://github.com/CloudCruise/cloudcruise-cli)
[![Discord](https://img.shields.io/discord/1227480834945318933?style=flat-square&logo=Discord&logoColor=white&label=Discord&color=%23434EE4)](https://discord.com/invite/MHjbUqedZF)
[![YC W24](https://img.shields.io/badge/Y%20Combinator-W24-orange?style=flat-square)](https://www.ycombinator.com/companies/cloudcruise)

CLI for managing [CloudCruise](https://cloudcruise.com) browser automation workflows and runs. Designed for coding agents to fix and edit CloudCruise workflows.
## Install

```bash
npm install -g @cloudcruise/cli
```

## Setup

Copy [.env.example](./.env.example) to `.env`, fill in the environment you want, then run `cloudcruise login`.


## Coding Agent Integration

**Claude Code** — install the plugin from this repo's marketplace:

```
/plugin marketplace add CloudCruise/cloudcruise-cli
/plugin install cloudcruise@cloudcruise
```

This registers all six skills (workflow build, test, debug, CLI and DSL reference) and keeps them updated with `/plugin update cloudcruise`.

**Devin** — an org admin adds this repo to the plugin manifest at **Settings → Resources → Plugins → Configuration**:

```json
{
  "requiredPlugins": ["CloudCruise/cloudcruise-cli"]
}
```

Installs for the whole org from the next session; use `optionalPlugins` instead to make it opt-in. Devin reads the `.claude-plugin/plugin.json` manifest directly. Requires plugin access on your Devin org (currently closed beta — support@cognition.ai).

**Other agents (Cursor, or Claude Code without plugins)** — install the skill files directly:

```bash
cloudcruise install --skills                  # Claude Code + Cursor
cloudcruise install --skills --target claude   # Claude Code only
cloudcruise install --skills --target cursor   # Cursor only
```

## Staying Up to Date

- **CLI:** the CLI tells you, and your coding agent, when a newer version exists. Update with `npm i -g @cloudcruise/cli@latest`. `CI` and `NO_UPDATE_NOTIFIER` turn the check off.
- **Skills:** after a CLI upgrade, the next command refreshes the skills that `cloudcruise install --skills` wrote into the current project. The workflow DSL skill comes from [docs.cloudcruise.com](https://docs.cloudcruise.com) and refreshes when the site serves a new version. Skills you edited are left alone; `cloudcruise install --skills` overwrites them. Plugin-installed skills update with the plugin.

To turn off the skills refresh, set this in `~/.cloudcruise/config.json`:

```json
{ "settings": { "skillsAutoUpdate": false } }
```

`CLOUDCRUISE_SKILLS_AUTO_UPDATE=0` or `=1` overrides the setting. With the refresh off, the CLI warns about outdated skills instead.

## Quick Start

```bash
# List all workflows in your workspace
cloudcruise workflows list

# Get a workflow
cloudcruise workflows get <workflow_id> > workflow.json

# Start a run (returns { session_id } immediately; poll run get for completion)
cloudcruise run start <workflow_id>

# Start a debug run with snapshots on every node
cloudcruise run start <workflow_id> --debug

# Run the workflow but skip final submit/save actions (validates writes without submitting)
cloudcruise run start <workflow_id> --dry-run

# Start a run without workspace notifications (Slack/email) for this run
cloudcruise run start <workflow_id> --no-notifications

# Inspect a run (poll until the status is terminal)
cloudcruise run get <session_id>

# Update a workflow
cloudcruise workflows update <workflow_id> --file workflow.json --version-note "Fixed login selector"
```

## Debugging with Snapshots

After a `--debug` run, use snapshot commands to diagnose failures:

```bash
# Download HTML snapshot, screenshots, and metadata for a node
cloudcruise snapshot fetch <session_id> <node_id>

# Suggest unique XPath selectors for interactive elements
cloudcruise snapshot suggest <session_id> <node_id>

# Test an XPath selector against a snapshot
cloudcruise snapshot test '//button[@id="submit"]' <session_id> <node_id>

# Work with a local HTML file instead of fetching from the API
cloudcruise snapshot suggest --file ./snapshots/page.html
cloudcruise snapshot test '//input[@name="email"]' --file ./snapshots/page.html
```

## All Commands

| Command | Description |
| --- | --- |
| `login` | Browser OAuth + PKCE login |
| `logout` | Remove credentials for the active profile |
| `whoami` | Show the authenticated account |
| `auth login` | Browser OAuth + PKCE login |
| `auth status` | Check authentication (`--profile`) |
| `auth logout` | Remove credentials (`--profile`, `--all`) |
| `auth switch <name>` | Set the active profile |
| `auth profiles` | List all profiles |
| `auth workspace use <id>` | Set the active workspace for a profile |
| `workspaces list` | List workspaces for the active auth |
| `workspaces show` | Show the active workspace for a profile |
| `workspaces use <id>` | Set the active workspace for a profile |
| `workspaces clear` | Clear the active workspace for a profile |
| `workflows list` | List workflows (`--full` for details, `--folder <path>` to scope to a folder) |
| `workflows folders` | List workflow folders (`--path` to scope, `--search`) |
| `workflows get <id>` | Get workflow definition (`--version <version\|range>`, `--branch <name\|id>`; `--version-number <n>` is legacy for latest `n.x.x`) |
| `workflows versions <id>` | List workflow version history |
| `workflows update <id>` | Update workflow (`--file`, `--stdin`, `--version-note`, `--force`, `--branch`, `--release-version`, `--bypass-protection`); exits 13 if the body's `version_id` is no longer the latest |
| `workflows delete <id...>` | Permanently delete workflows (no confirmation); prints one result per id, exits non-zero if any failed |
| `branches list` | List a workflow's branches; `is_default` marks the default (`--workflow`) |
| `branches create <name>` | Create a branch (`--workflow`, `--from <branch>`, `--from-version <version>`) |
| `branches delete <branch>` | Delete a non-default branch (`--workflow`, `--close-open-prs`) |
| `branches set-default <branch>` | Make a branch the default (`--workflow`) |
| `prs list` | List pull requests (`--workflow`, `--state open\|merged\|closed\|all`) |
| `prs view <pr>` | Show a pull request and its approvals (`--workflow`) |
| `prs create` | Open a pull request (`--workflow`, `--head`, `--base`, `--title`) |
| `prs diff <pr>` | Merge preview: conflicts with keys and summaries, `match_heads` (`--merged`, `--resolutions-template`) |
| `prs approve <pr>` | Approve a pull request (not your own) |
| `prs close <pr>` | Close a pull request |
| `prs merge <pr>` | Merge (`--resolve <key>=source\|target\|delete`, `--take`, `--resolutions-file`, `--match-heads`, `--admin`) |
| `components list` | List workflow components (`--full`) |
| `components get <id>` | Get component (`--version-number`) |
| `components versions <id>` | List component versions (`--limit`) |
| `components usage <id>` | List workflows using this component |
| `components create` | Create component (`--name`, `--file`, `--stdin`) |
| `components rename <id>` | Rename a component (`--name`) |
| `components update <id>` | Update component (`--file`, `--stdin`, `--version-note`, `--no-propagate`, `--source-workflow-id`) |
| `components delete <id>` | Delete a component |
| `error-codes list` | List workspace error codes (`--workflow-id`) |
| `error-codes get <id>` | Get one workspace error code by id |
| `error-codes create` | Find-or-create an error code by name (`--code`, `--description`, `--enriched-description`, `--action alert\|retry\|pause_workflow\|pause_credential`, or one JSON object via `--file`/`--stdin`, which also takes `retries` and `retry_after`) |
| `error-codes update <id>` | Update an error code (same flags as create) |
| `run start <id>` | Start a run, returns session_id immediately (`--wait`, `--timeout-seconds`, `--poll-seconds`, `--live-view`, `--debug`, `--input`, `--version`, `--branch <name\|id>`) |
| `run wait <id>` | Wait for a run to finish, pause, or ask for a decision (exit codes: `0` success, `1` failed/stopped, `7` pending decision, `9` timeout, `15` paused; `--timeout-seconds`, `--poll-seconds`, `--live-view`) |
| `run get <id>` | Get run status and results (one-shot read) |
| `run list` | List runs (`--workflow`, `--credential`, `--status`, `--limit`, `--since`) |
| `run interrupt <id>` | Stop a running session |
| `run paused` | List paused workflows and credentials, workflows held by a closed run window, and how many runs each holds (`--runs` for their session IDs) |
| `run unpause` | Unpause workflows (`--workflow`) or credentials (`--credential`), or everything (`--all`), so held runs resume |
| `run decision <id>` | Show the decision the recovery agent is waiting on for a run (Decision Required): question, fields and options, `answer_by`, in the `agent.decision_requested` shape |
| `run answer-decision <id>` | Answer a Decision Required question the recovery agent asked during a run (`--decision-id`, `--value <field=value>`, `--text`, `--directive`) |
| `run respond <id>` | Submit user interaction data to a run waiting on a `USER_INTERACTION` node (`--data`, `--file`, `--stdin`) |
| `run live-view <id>` | Get a fresh live-view connection (viewer URL + one-time auth token) for an active session |
| `run errors <id>` | Error analytics (`--since`, `--limit`) |
| `run snapshots <id> <node_id>` | Get debug snapshot metadata |
| `run network <id>` | Get all recorded network traffic of a run (`--include-noise`, `--output`) |
| `snapshot fetch <sid> <nid>` | Download HTML, screenshots, metadata (`--html`, `--image`) |
| `snapshot suggest [sid] [nid]` | Suggest XPath selectors (`--file`, `--filter`) |
| `snapshot test <xpath> [sid] [nid]` | Test XPath against snapshot (`--file`, `--count`) |
| `vault list` | List vault entries (`--full`) |
| `vault get` | Get vault entry (`--user-id`, `--domain`, `--decrypt`); additional fields as name and type unless `--decrypt` |
| `vault create` | Create vault entry (`--user-id`, `--domain`, `--user-name`, `--password`, `--tfa-method` (repeatable), `--additional-fields-file`, `--security-questions-file`, `--secret-provider-id`, `--secret-ref`, `--pin` (repeatable, with `--file`/`--stdin`)) |
| `vault update` | Update vault entry fields, including provider-backed bindings; `--pin <setting>` (repeatable, with `--file`/`--stdin` whose payload carries the value) stores a setting as the entry's own value even when it equals its domain's; `--no-tfa-method` removes every TFA method |
| `vault tfa-code` | Current 2FA code of an entry (`--user-id`, `--domain`, `--method`, `--field`) |
| `vault clear-state` | Clear browser state for a credential (`--user-id`, `--domain`) |
| `vault site-settings list` | List domain settings: the defaults every vault entry on a domain inherits, with `entry_count` and per-setting override counts |
| `vault site-settings update` | Set a domain's defaults (`--domain`, `--max-concurrency`, `--allow-multiple-sessions`, `--prevent-concurrency-during-login`, `--expiry-time-from-last-use`, `--expiry-time-from-session-data-set`, `--persist-cookies`, `--persist-local-storage`, `--persist-session-storage`, `--skip-csrf-cookies`, `--cookie-domain-to-store`, `--login-workflow-id`); `--clear <setting>` (repeatable) removes a default by sending `null` |
| `vault site-settings entries` | List the entries on a domain and the settings each sets itself (`--domain`) |
| `vault site-settings apply-defaults` | Make entries read every setting from the domain (`--domain`, `--entry-id` repeatable; every entry on the domain without it) |
| `vault site-settings overrides` | Show the settings an entry sets itself (`--user-id`, `--domain`) |
| `vault site-settings reset-overrides` | Make an entry read the listed settings from its domain again (`--user-id`, `--domain`, `--key` repeatable) |
| `vault encrypt` / `decrypt` | Encrypt or decrypt values locally |
| `secret-providers list` | List secret-provider connections |
| `secret-providers items <provider-id>` | List items visible to a secret-provider connection |
| `builder start` | Start builder conversation (`--start-url`, `--name`, `--vault-user-id`, `--vault-domain`) |
| `builder send <message>` | Send instruction to builder agent |
| `builder respond` | Reply to agent input requests (`--message-id`, `--value-stdin`) |
| `builder status` | Check conversation status (`/status` taxonomy; exit code encodes the state — 0/7/8/9) |
| `builder conversations list` | List live builder conversations for the workspace |
| `builder conversations get [id]` | Get an archived conversation transcript, live or ended (`--limit` tails, `0` for metadata only; `--snapshot`, `--include-system`, `--output`) |
| `builder workflow` | Get current workflow definition |
| `builder messages` | Get conversation history (`--limit`, `--offset`, `--no-tail`) |
| `builder save` | Persist workflow to database (`-m/--message` sets the version note) |
| `builder interrupt` | Stop agent processing |
| `builder end` | End conversation and clean up |
| `utils uuid` | Generate UUIDs for node IDs (`--count`) |
| `install --skills` | Install skill files for coding agents (`--target`) |

The CLI uses a loopback redirect on `http://127.0.0.1` during login and stores reusable credentials in the OS keychain.
`run list` defaults to the last 24 hours when `--since` is omitted. Use values like `24h`, `7d`, or `30m` to adjust the time window.

## License

MIT
