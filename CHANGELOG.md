# Changelog

## Unreleased

### Added

- `builder repair <session_id>` starts a builder session that repairs a failed run (`POST /workflow-builder/agent/session/from-failed-run`). It repairs the error that ended the run unless `--error <id>` names another, and takes `--instructions`, `--input`, `--use-last-browser-state` and `--open-builder`. The builder starts diagnosing at once. Without `--error` it needs an API that defaults the error.
- `builder repair-eligibility <session_id> [--error <id>]` prints whether the run is still worth repairing: tier (`SHOW`, `WARN`, `SUPPRESS`), reason, signals and the default repair request (`GET /workflow-builder/agent/session/repair-eligibility`).

## 2.0.0

### Added

- `vault site-settings` manages domain settings, the defaults every vault entry on a domain inherits: `list` (`GET /vault/site-settings`), `update --domain <domain>` (`PATCH /vault/site-settings`), `entries --domain <domain>` (`GET /vault/site-settings/entries`), `apply-defaults --domain <domain>` (`PATCH /vault/site-settings/entries`), `overrides --user-id <id>` (`GET /vault/site-settings/overrides`) and `reset-overrides --user-id <id> --key <setting>` (`PATCH /vault/site-settings/overrides`). `update` takes one flag per setting and sends only those you pass; `--clear <setting>` (repeatable) sends an explicit `null` to remove a domain's default. `apply-defaults` takes `--entry-id` (repeatable) and resets every entry on the domain without it.
- `vault create` and `vault update` take `--pin <setting>` (repeatable) together with `--file` or `--stdin`, merged into the payload as `pinned_settings` next to the setting's value (a pin for a setting the payload gives no value for is a usage error): the setting is stored on the entry as its own value even when it equals the domain's, so a later change to the domain default does not reach it. A value equal to the domain's otherwise stays inherited.
- MCP `/openai/mcp` directory endpoint with 10 direct tools (`whoami`, `list_workflows`, `get_workflow`, `run`, `observe`, `stop_run`, `list_runs`, `get_run`, `build`, `list_vault_entries`), explicit `outputSchema` on shared tools, and OpenAI apps domain verification.
- MCP `build`, `run`, and `observe` return `links` with CloudCruise dashboard URLs; `build` accepts `credential: { permissioned_user_id, domain }` on start to bind a vault login up front.
- MCP server `instructions` and `observe` turn-keeping guidance (including holding through dashboard-only secret prompts, and stopping on `execution.paused` runs with `holds` details and unpause guidance).
- MCP `observe` stops when a run waits on a person: a recovery decision, or data to enter at a User Interaction step. It returns `waiting` (`kind`, `question`, `since`, `expires_at`, and `step` for an interaction) with the run's dashboard link, and tells the agent to relay the question and end its turn until the user has answered. Needs a backend that returns `waiting_for` on run detail; against an older one `observe` is unchanged.
- `run answer-decision --approve` accepts the proposed recovery on a Recovery Approval card, sending `approval: "accepted"`. Reject one with `--directive fail`; `--approve` with `--directive` is refused. `run decision` shows `approval` (`action`, `source`, `evidence`) when the pending decision is a Recovery Approval card.
- MCP `build` takes `action`: `send` (the default), `interrupt` to stop the running turn, or `end` to close the conversation and its browser. Interrupt and end never act on a cleared conversation's successor; they name it and change nothing. `build` and `observe` now point at these actions instead of `call` with `builder.interrupt` or `builder.end`, which plugin directory scanners flagged as operations the tool runs without exposing them.
- Strata `call` takes `writeOnly`, which refuses a read-only operation without sending it (`CallError` kind `read_only`).
- `run wait <session_id>` waits for a run to finish, pause, or ask for a recovery decision, polling `GET /run/{session_id}` (and `GET /run/{session_id}/decision/pending` while active) with 1, 2, 5, then 10s backoff (override with `--poll-seconds`, cap with `--timeout-seconds`, default 90s). Progress transitions go to stderr and stdout is always one JSON object. Exit codes encode the outcome: `0` (`execution.success`), `1` (`execution.failed` / `execution.stopped`), `7` (pending Decision Required, with the decision payload and `run answer-decision` hint), `9` (timed out still running), and `15` (`execution.paused`, enriched from `GET /runs/paused` including `resumes_at` for run-window holds). `--live-view` mints a single-use DCV live-view link once the browser starts.
- `run start <workflow_id> --wait` starts a run and waits using the same exit-code contract as `run wait` (accepting `--timeout-seconds`, `--poll-seconds`, and `--live-view`).
- MCP `search` results carry `needs_workspace_id`. Strata reads it from the operation's `x-strata-scope` (`workspace` or `user`) as `Operation.scope`; a missing or unknown scope reads as `workspace`. `call` from a bearer client with no workspace throws `CallError` kind `workspace_required` for a workspace operation.

### Changed

- MCP `call` is now two tools: `call_read` (read-only, not destructive) runs only operations whose `readOnlyHint` is true, and `call_write` (destructive) runs only the rest. Each refuses the other's operations without sending them. `search` results name the tool in `tool`. The Anthropic connector review rejects one tool that both reads and writes.
- `cloudcruise login` no longer runs its own MFA step-up. MFA users enter their code on the CloudCruise sign-in page, which gets the login an `aal2` token. Login no longer calls GoTrue's `/factors` routes or `GET /user`. If the token has not passed MFA and the API answers `MFA_REQUIRED`, login stops with a message that says so and saves nothing. Needs an API that answers `MFA_REQUIRED`; against an older one an MFA user's login saves a token that can't reach workspace data.
- `--mfa-code` is deprecated and ignored; passing it prints a notice. It will be removed in a future major version.
- Strata `SearchIndex` switched to field-weighted BM25F so operations with large parameter/body schemas keep top ranking in `search`.
- MCP `build` refuses `responses` keys that are not a field's `name` (such as `variableName`) and echoes `answers` and `unanswered`; `observe` includes `answer_key` on each answerable field.
- MCP tools set explicit `annotations.title`, `readOnlyHint`, `destructiveHint`, and `openWorldHint`; directory plugin packages ship only the hosted MCP server.
- The `cloudcruise` skill documents `workflows export`/`import`, `vault site-settings` (including `max_concurrency: -1` and `"0 seconds"` expiry overrides on entries), and testing feature branches without creating extra branches.

### Removed

- `cloudcruise snapshot suggest` and `cloudcruise snapshot test` (along with local `fontoxpath` and `linkedom` dependencies); `cloudcruise snapshot fetch` stays intact.
- `--anon-key`, `CLOUDCRUISE_OAUTH_ANON_KEY` and the bundled Supabase anon keys. Only the step-up used them. Login drops a stored `anonKey` from the profile.

### Fixed

- MCP `call` takes `workspace_id` only for operations that act in a workspace. `workspaces.list_mine` and other operations with no workspace work without it and never send `x-workspace-id`, so an agent that knows no workspace yet can list them. Before, `call` required `workspace_id` for every operation, and a made-up one got the API's 404. A workspace operation called without `workspace_id` fails before anything is sent, with an error that names `workspaces.list_mine` and the `whoami` tool.

## 1.19.0

### Changed

- `install --skills` gets `cloudcruise-workflow-dsl` from `https://docs.cloudcruise.com` and checks it against the sha256 digest in the site's skills index. If the site can't be reached or the digest doesn't match, it installs the copy bundled with the CLI and reports `skillsBundledFallback`. The skill's `.cloudcruise-skill.json` records `source` (`remote` or `bundled`) and `digest`.
- Auto-refresh updates an unedited `cloudcruise-workflow-dsl` when the docs site serves a new digest. It checks the index at most every six hours and waits at most 1.5 s, so an unreachable site never fails a command. A CLI upgrade alone no longer refreshes this skill.
- `cloudcruise-workflow-dsl` is now the docs site's copy, generated hourly into this repo. It describes API calls instead of CLI commands. New in it: the COMPONENT_CALL node, `max_retries` as the recovery budget, `data:` URLs for file uploads, input schemas from a user's sample payload, and the 409s a save returns for a taken workflow id or a mismatched read-only field.

### Fixed

- `builder status` help, the README and the `cloudcruise` skill no longer call `status` a keepalive. Polling `/status` or `/turn-state` does not keep a builder session alive; sessions end after inactivity, and only `send`, `respond`, `interrupt`, `save` or a running turn count as activity.

## 1.18.0

### Added

- `run paused` lists what holds runs in `execution.paused`: paused workflows and credentials, with the reason (for example "Paused because the target service is retired" or "Paused because the site says the account is locked"), and workflows held by a closed run window with `resumes_at`. Each credential has a `credential_id` for `run unpause`. It calls `GET /runs/paused`.
- `run paused` reports the runs each pause holds: every workflow and credential gets `held_runs`, and the top-level `held_runs` gives `total` (each waiting run counted once) and `unattributed` (runs no listed pause holds any more). `--runs` adds `held_session_ids`, most recently paused first, at most 50 per pause. Needs a backend that returns `heldRuns` from `GET /runs/paused`; against an older one the output is unchanged.
- `run list --credential <id>` filters by vault credential, taking a `permissioned_user_id` or the `credential_id` that `run paused` prints, so `run list --status execution.paused --credential <credential_id> --since 30d` lists the runs a paused credential holds.
- `run unpause --workflow <id> --credential <credential_id>` (both repeatable) unpauses them so their held runs resume, and `run unpause --all` unpauses everything in the workspace. They call `POST /runs/unpause` and `POST /runs/unpause-all`.

### Fixed

- MCP `call` errors carry the API's error code next to the status, e.g. `workflows.list failed (404 NOT_FOUND): Workspace … not found or you don't have access`, and `CallError` exposes it as `code`.
- `error-codes create` and `error-codes update` list the actions the API accepts: `alert`, `retry`, `pause_workflow` and `pause_credential`. The help and the `cloudcruise` skill listed `cancel` and `pause`, which the API rejects with a 400. The `--file`/`--stdin` help and the README name the `retries` and `retry_after` fields, and the help no longer says `retry` only labels the error; a retry requeues the run.

## 1.17.0

### Added

- `vault create` and `vault update` set additional fields with `--additional-fields-file <path>` or `--additional-fields-stdin`: a plaintext JSON array of `{name, type, value}`; the CLI encrypts each value. Types: `Text`, `Email`, `Url`, `Phone`, `Date`, `MonthYear`, `Address` (object value), `Concealed`, `Totp`.
- `vault create` and `vault update` set security questions with `--security-questions-file <path>` or `--security-questions-stdin`: a plaintext JSON array of `{question, answer}`; the CLI encrypts both.
- `vault tfa-code --user-id <id> --domain <domain>` prints the entry's current 2FA code. `--method` picks the method on an entry with several; `--field` generates the code of a `Totp` additional field.
- `run answer-decision <session_id> --decision-id <id>` answers a question the recovery agent asked during a run (Decision Required), with `--value <field=value>` (repeatable), `--text` or `--directive`. It calls `POST /run/{session_id}/decision/respond`; the decision id, field ids and option ids come from `run decision` or the `agent.decision_requested` webhook.
- `run decision <session_id>` shows the decision the recovery agent is waiting on, in the shape of the `agent.decision_requested` webhook, so a terminal-only user can see the question, field ids and option ids. It calls `GET /run/{session_id}/decision/pending`. When a remembered, approved answer is applied automatically no question is asked, so `decision` stays `null` and the webhook sends `agent.decision_applied`.

### Changed

- `cloudcruise-workflow-dsl` documents CLICK `click_type: "drag"` and `drag_direction`. A drag holds the mouse down and moves a slider or handle along the target in a straight line, from just inside one edge to the far edge, for example a slide-to-verify slider. Target the element the handle moves along, such as the slider's whole track.
- `--tfa-method` on `vault create` and `vault update` is repeatable and sends `tfa_methods`, so an entry can have several TFA methods. `MAGIC_LINK` is accepted. Unknown or repeated methods are usage errors. `vault update --no-tfa-method` removes every TFA method.
- `vault get` and `vault list --full` show additional fields as `{name, type}` and security questions without answers. `vault get --decrypt` shows field values, questions and answers in plaintext.
- `cloudcruise-workflow-dsl` documents vault additional fields as `{{context.inputs.<ALIAS>.FIELDS.<name>}}`, the TFA node's `tfa_field`, and the `SECURITY_QUESTION` TFA type with `question_selector` and `fuzzy_match`.
- `error-codes create` and `error-codes update` no longer list `input_required` as an `--action`. The API retired that action and rejects it with a 400; the remaining actions are `alert`, `cancel`, `pause` and `retry`. The `cloudcruise` skill lists the same four.
- `run network` reports `omitted_bodies`: the number of request and response bodies returned as `null` because the call's 100 MB body budget was used up. The `--output` summary includes it, and a non-zero count is reported on stderr.

## 1.16.1

### Changed

- `cloudcruise-workflow-dsl` says API_FLOW's `field_json_map` is evaluated over `{ steps, target }`, where `target` is the target step's result. It said `{ steps, context }`, but `context` is not in scope, so `context.*` evaluated to nothing without an error. It also documents that on re-execution, arrays nested in an object (e.g. under `runtime`) append while top-level arrays replace.
- `cloudcruise-workflow-dsl` documents API_FLOW's `save_response_as_file`, which stores a target step's PDF response as a run file.

## 1.16.0

Git-style workflow versioning (ADR-0027). The marked options need a backend with it; the rest works against older backends too.

### Added

- `workflows get --version <version|range>` fetches an exact version (`2.1.0`), the highest match of a semver range (`"^2.1.0"`, `"~2.1.3"`, `"2.x"`, `">=1.2.3 <2.0.0"`) or, for a bare `N`, the latest `N.x.x`. Ranges need the new backend.
- `workflows get --branch <branch_id>` fetches that branch's head instead of the default branch's. Needs the new backend.
- `run start --version <version|range>` runs the highest tagged release that matches, and `run start --branch <branch_id>` runs that branch's head. Mutually exclusive; sent as `workflow_version` / `workflow_branch_id` only when given. Need the new backend.
- `workflows update --branch <branch_id>` saves to that branch instead of the body's `branch_id`, `--release-version <x.y.z>` sets the new version instead of the automatic bump, and `--bypass-protection` saves to a protected branch. Each field is sent only when its flag is given. Need the new backend.
- `branches list|create|delete|set-default` manage a workflow's branches. Need the new backend.
- `prs list|view|create|diff|approve|close|merge` work like `gh pr` for pull requests between branches. `prs diff` lists each conflict with a `--resolve` key, a one-line summary and the base/source/target values, plus the `match_heads` to merge against. `prs merge` resolves conflicts with `--resolve <key>=source|target|delete`, `--take source|target` or `--resolutions-file`, fills in the values from a fresh preview, and refuses (exit 13, `STALE_MERGE_PREVIEW`) when a branch moved since the diff; `--match-heads` also guards a merge without conflicts. A `--resolutions-file` value equal to one side counts as that side, so conflicts that depend on it follow. `--admin` skips required approvals for users allowed to bypass them. Need the new backend.
- `builder edit --branch <branch>` edits a branch and saves to it; `--version <version|range>` starts from a version. Need the new backend.
- `prs merge` with unanswered conflicts exits 14 (`MERGE_CONFLICTS`) with a message naming the pull request and each conflict, `conflicts` (key, reason, summary) in the envelope, and a hint with the `prs diff` / `prs merge` commands to run.
- Branch and pull request errors carry a `hint` with the next step, and a merge's `conflicts` or validation `errors` reach the stderr envelope.

### Changed

- `workflows get --version-number <n>` is legacy. It still sends the integer, which the new backend reads as the latest `n.x.x`. `--version`, `--version-number` and `--branch` are mutually exclusive (exit 2).
- The `WORKFLOW_VERSION_CONFLICT` envelope's `latestVersion` adds `version` (e.g. `"2.1.0"`) and `branchId`. `number` appears only when an older backend sends `latestVersionNumber`.
- Every `--branch` takes a branch name or id; names are looked up in the workflow's branch list.
- Root options are positional: `--version`/`-V` print the CLI version only before a subcommand, so a subcommand's own `--version` reaches it.
- `cloudcruise` and `cloudcruise-workflow-dsl` describe workflow versions by `version_id` and `version` instead of `version_number`, and document branches, release versions and protected branches.

## 1.15.2

### Changed

- `cloudcruise` skill lists the run statuses `run get` returns and which of them are terminal (`execution.success`, `execution.failed`, `execution.stopped`), with a poll loop example. It said "poll until terminal" without naming them, so agents waited on builder statuses like `completed` that runs never report and polled until their loop ran out.
- `cloudcruise` skill names the `run get` fields `data` and `errors`; it said `output_data` and `workflow_errors`, which the response does not contain.
- Skills describe manual captcha solving as the default for new workflows, matching the builder agent. The `cc-workflow` captcha reference and `cloudcruise-workflow-dsl` say the platform solves Turnstile, reCAPTCHA v2, hCaptcha and AWS WAF CAPTCHA at a `CAPTCHA` node placed before the action that needs it cleared. For a site's own checkbox, `CLICK` it, then a `CAPTCHA` node. On AWS's full-page Human Verification page, the `aws_waf` node presses Begin. `manual_captcha_solve: false` (automatic solving) is opt-in and deprecated: it will be removed, so use `CAPTCHA` nodes. Workflows created earlier keep their stored value.

## 1.15.1

### Changed

- `cloudcruise-workflow-dsl` documents EXTRACT_NETWORK `allow_empty_on_no_match`, which continues with an empty result instead of failing with `EXTRACT-E0001` when no request matches, and `api_method`, which filters matches by HTTP method. `wait_time` is now described as the budget for the whole node, shared by the `selector` wait and the request wait.
- `cloudcruise-workflow-dsl` no longer lists `use_native_actions` and `video_record_session` as workflow settings. Run video is always recorded and input actions always use native OS input, so neither setting exists; the backend still accepts and ignores both fields if a saved workflow carries them.

## 1.15.0

### Added

- `workflows delete <id...>` permanently deletes one or more workflows, without confirmation. stdout is one array with `{ id, status: "deleted" | "not_found" | "error", message? }` per id. It continues past failures and exits non-zero if any id failed.
- Update notice for coding agents. When stdout is not a TTY, a newer CLI is reported as one `updateAvailable` JSON line on stderr with the update command (`npm i -g @cloudcruise/cli@latest`) and a note to update the coding-agent plugin too. In a terminal, the box is unchanged. `CI` and `NO_UPDATE_NOTIFIER` still turn it off.
- Skills auto-refresh. The first command after a CLI upgrade reinstalls the project's skill packs that an older CLI stamped and reports them on stderr (`skillsRefreshed` JSON off a TTY). Each pack is swapped in whole, so a failed or concurrent refresh never leaves a partial pack. Packs edited since install are left alone: `install` now stamps a content hash, and packs from older CLIs are checked against the hashes of their released installs. Unstamped and symlinked packs are left alone too. Opt out with `settings.skillsAutoUpdate: false` in `~/.cloudcruise/config.json`; `CLOUDCRUISE_SKILLS_AUTO_UPDATE=0|1` overrides it. While opted out, the stale-skills warning still fires.

### Changed

- `cloudcruise-workflow-dsl` documents CLICK `click_type: "draw"`, which traces the image at `draw_image_url` (usually a signed URL run input) into pen strokes and draws them into the target, such as a signature box.
- `workflows update` detects stale edits. It sends the body's `version_id` as `base_version_id`; if someone saved in between, it creates no version and exits 13 (`WORKFLOW_VERSION_CONFLICT`). The stderr envelope adds `latestVersion` (id, number, author, time, note) and a `hint`. `--force` overwrites anyway. A body without `version_id` is not checked.
- `workflows update` sends the body as-is instead of stripping 11 fields. Edits to `encrypted_keys` now reach the backend. Requires a backend that accepts echoed read-only fields.
- `workflows update` no longer sends the body's `version_note`; the note comes only from `--version-note`. A fetched body's note describes the version it was fetched at.
- `cloudcruise-workflow-dsl` documents API_FLOW.
- `cloudcruise-workflow-dsl` matches the builder agent's DSL reference. New: `output_schema` semantics, `selected: true` on every extracted leaf, BOOL_CONDITION `max_iterations`, NAVIGATE `reload`, `selector_error_message` and `run_if` on every node that takes them, EXTRACT_NETWORK `*` wildcard URLs, what EXTRACT_DATAMODEL `selector` does under `STATIC`, XPath 3.1 and matching inside iframes and open shadow DOMs. The maintenance agent's error classification is dropped.
- `cloudcruise-workflow-dsl` lists the recovery and requeue workflow settings: `enable_incorrect_form_input_recovery`, `enable_password_update_recovery`, `enable_tfa_setup_recovery`, `enable_node_description_enrichment`, `allow_requeue`, `deny_requeue_past_dry_run_marker`.
- `cloudcruise-workflow-dsl` fixes enum values and defaults to match the API: SCROLL `position: "end"` and `left`/`right`, BOOL_CONDITION `STARTS_WITH`/`ENDS_WITH`, required FILE_DOWNLOAD `selector`, USER_INTERACTION `timeout` default and maximum.
- `cloudcruise-workflow-dsl` corrects runtime behavior: INPUT_SELECT always uses `selector`, SCROLL `LLM_VISION` applies only outside `simple` mode, and SCROLL `full-container` direction.
- `cloudcruise` lists the current `install --skills` target directories.
- `cc-workflow` references point the hidden-input sentinel at `#/definitions/hidden`, matching the input-schema guide; it was `#/$defs/hidden`.

## 1.13.0

### Added

- Exit 12 (`USAGE_LIMIT`) for HTTP 402 `USAGE_LIMIT_EXCEEDED`, when a run is refused because the workspace is out of browser hours. The stderr envelope adds the backend's `reason`, `currentUsage` and `limit`. The backend used to return this as 401 `UNAUTHENTICATED`, which exited 3 (`AUTH`) as if the credential were bad.

## 1.12.1

### Changed

- `cloudcruise-workflow-dsl` documents `run_if`: syntax, operators, the node types that support it, and how to gate DELAY, SCROLL and BOOL_CONDITION nodes inside a gated section.
- `cloudcruise-workflow-dsl` documents TRANSFORM. Every `SET` is required by default; `optional: true` allows an empty result, and there is no `required` field.
- `cloudcruise-workflow-dsl`: to wait after an action, raise the next node's `wait_time`. Use DELAY only when that element may already exist, isn't usable yet, or the next node has no selector.
- `cloudcruise-workflow-dsl` lists `end_here_on_dry_run` on INPUT_TEXT, INPUT_SELECT and EXTRACT_NETWORK, not only CLICK.
- `cc-workflow` references gate reveal-dependent nodes with `run_if` only on supported node types.
- DSL skill documents the `CAPTCHA` node and the `manual_captcha_solve` workflow field.
- New shared reference `captchas.md` for the build and test skills: which captchas the platform auto-solves, when to switch to manual solving, and the retry-loop pattern for text captchas.

## 1.12.0

### Added

- `error-codes list|get|create|update` manage workspace error codes. `create` is find-or-create by name and prints the code's `id`, which is what `error_on_false_message`, `error_message` and `selector_error_message` take. The backend rejects names, placeholders and free text in those params on `workflows update`. Fields come from flags or from one JSON object via `--file`/`--stdin`, not both. There are no `--retries`/`--retry-after` flags: the backend stores those values but nothing reads them, and the `retry` action only labels the error.

### Fixed

- `workflows update` strips `conversation_id` from the payload, so a `workflows get` → edit → `update` round trip no longer fails with "property conversation_id should not exist" on workflows last saved by the builder.

### Changed

- Every command that takes a JSON payload (`workflows update|import|validate-input`, `components create|update`, `vault create|update`, `run respond`, `error-codes create|update`) now reads it through one helper. Invalid JSON, a non-object payload, an unreadable `--file`, or passing more than one of `--data`/`--file`/`--stdin` now exit 2 (`BAD_ARGS`) with a message naming the flag; some of these used to exit 1. `vault create|update` with both `--file` and `--stdin` is now an error instead of silently using stdin.
- `vault create|update` reject field flags (`--domain`, `--password-stdin`, …) combined with `--file`/`--stdin` (exit 2). They used to send the JSON object and drop the flags without warning.
- DSL skill documents the error-code params as error code ids and adds an Error Codes section; the builder `respond` example uses a UUID instead of `ec_...`.
## 1.11.7

### Changed

- `cloudcruise-workflow-dsl` documents the newer `INPUT_TEXT` parameters: `omit_focus`, `paste_via_clipboard`, and `typing_delay_ms`, plus `{{...}}` keystroke tokens in `text` (`{{tab}}`, `{{enter}}`, `{{esc}}`, arrows, `{{ctrl_a}}`, …).

## 1.11.6

### Added

- `run start --no-notifications` suppresses workspace run notifications for that run (sends `notifications: { enabled: false }`; default stays enabled)

## 1.11.5

### Changed

- Improved skill file reference prose for `cc-workflow-setup`, `cc-workflow-build`, and `cc-workflow-test`

## 1.11.4

### Changed

- `cc-workflow-build` no longer auto-saves each branching component as a reusable CloudCruise component after proving it — component creation is a deliberate, separate action.
- `cc-workflow-build` dispatches linear-track plans as one whole-plan task instead of one message per step; the builder paces itself through the steps and checkpoints against real browser-state changes rather than the plan's line breaks.

## 1.11.3

- `builder conversations get [id]` reads a conversation's archived transcript

## 1.11.2

### Changed

- The `cc-workflow` recording reference now takes a Loom share URL directly: a worked `curl`/`jq` path fetches the metadata, the signed mp4 (short-lived URL, download immediately), and the official captions VTT, so a Loom link no longer needs a manual download first.
- The same reference lists its prerequisites up front (`ffmpeg`, `curl`, `jq`, and an ASR tool for narrated video without captions) and covers the no-transcript path: scene-change detection to find page transitions, extraction from frames alone, with missing intent surfaced in the confirm loop instead of guessed.

## 1.11.1

### Added

- `builder respond --value-stdin` accepts a structured JSON response, so error-code requests can be answered with their kind intact: `{"kind":"accept_suggestion"}`, `{"kind":"existing","error_code_id":"<id>"}`, or `{"kind":"remove_confirmed"}`. `builder status` surfaces the suggestion metadata on these requests.

### Changed

- `builder status` documents `terminal` as a settled turn, not an ended conversation: `awaiting-human-input` is terminal for polling, but the caller must respond before the builder proceeds.

## 1.11.0

### Added

- `cc-workflow` skill harness: takes a workflow through setup → build → test autonomously, driving the builder agent from local plan files.
- Installed skills warn when they drift from the CLI version that wrote them.
- `builder await-turn` blocks until the current builder turn settles and reports the outcome via exit code.
- `workflows validate-input` checks a run input payload against the workflow's saved input schema before running anything.

### Changed

- `install --skills` now supports Codex, Devin, Cursor, and other agents that read the shared `.agents/skills/` convention.
- `install --skills` overwrites previously installed skill files instead of merging into them, so a reinstall can't leave stale references behind.
- The packaged skill tells agents to run keychain-authenticated commands outside their sandbox, where macOS keychain access works.
- `run --dry-run` sends the object form the API now expects instead of a bare boolean.

## 1.10.1

### Fixed

- OAuth tokens are stored in the OS keychain as a raw secret (`setSecret`/`getSecret`) instead of a password string, so the Windows Credential Manager keeps the full JSON payload. Reads fall back to `getPassword()` so tokens written by earlier versions still load.
- `cc login` opens the browser correctly on Windows. The `cmd /c start` invocation now quotes the empty window title and the URL with `windowsVerbatimArguments`, so URLs containing `&` are no longer truncated by the shell.

## 1.10.0

### Added

- `workflows folders` lists workflow folders. Default output includes `allFolderPaths` (the complete folder tree) and the direct subfolders under the current path with a per-folder `workflow_count`. Supports `--path <path>` to scope to a subfolder, `--search <query>`, and `--full` for the raw API response.
- `workflows list --folder <path>` lists the workflows in a specific folder. It calls `GET /workflows/folders` and auto-paginates so every workflow in the folder is returned. Folders are the backend's path-based virtual folders (`workflows.folder_path` plus `workflow_virtual_folders` placeholders); `--folder` matches the path exactly (non-recursive).

## 1.9.0

### Added

- `run respond <session_id>` submits user interaction data to a run paused on a `USER_INTERACTION` node (`POST /run/{session_id}/user_interaction`). The key-value payload is provided via exactly one of `--data <json>`, `--file <path>`, or `--stdin`, and must be a JSON object matching the node's `expected_datamodel`.

## 1.8.5

### Added

- `builder save` accepts `-m/--message <string>` to set the version note for the save (max 2048 chars). Omitted or empty, the backend defaults the note to "Saved from API". Over-length messages are rejected client-side before the request.

## 1.8.3

### Added

- `run live-view <session_id>` fetches a fresh live-view connection (viewer URL + single-use auth token) for an active session. Re-run it to renew after a previously issued token has been consumed.

## 1.7.0

### Added

- `vault create` and `vault update` accept `--proxy <setting>` (`random`/`static`/`country`/`custom`) and `--proxy-value <value>`. For the Enterprise `custom` (bring-your-own) proxy, the URL is encrypted client-side with the workspace key before sending; for `static`/`country` the value (target IP / country code) is sent as plaintext.
- `--proxy-value-stdin` reads a custom proxy URL from stdin, keeping credentials out of shell history and process listings.

### Security

- `--proxy` is validated against the allowed enum before any request is sent.
- A custom `--proxy-value` is refused as a command-line argument (it may contain embedded credentials) and must be supplied via `--proxy-value-stdin`, matching the existing handling for `--password`/`--tfa-secret`.
- Setting `proxy_value` without `proxy_setting` is rejected, preventing a custom proxy URL from being sent in plaintext.
