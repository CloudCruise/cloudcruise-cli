---
name: cloudcruise-workflow-dsl
description: CloudCruise workflow DSL reference — node types and parameters, API workflows (type "api"), STATIC vs LLM_VISION execution, edge structure, variables and JSONata, run_if guards, XPath rules, data-model schema extensions, and error codes. Read before writing, editing, or debugging any CloudCruise workflow node.
---

# CloudCruise Workflow DSL Reference

A workflow is a directed graph of nodes (actions) connected by edges. Workflows run as `browser` (default, in Chrome), `api` (HTTP-only without a browser), or `desktop` (Windows desktop image).

## Workflow Structure

```json
{
  "id": "uuid (read-only)",
  "version_id": "uuid (read-only)",
  "version": "2.1.0",
  "branch_id": "uuid",
  "type": "browser",
  "name": "My Workflow",
  "description": "Optional description",
  "nodes": [ ... ],
  "edges": { ... },
  "input_schema": { "type": "object", "properties": { ... } },
  "output_schema": { "type": "object", "properties": { ... } },
  "max_retries": 3,
  "vault_schema": { "alias": { "type": "credential", "domain": "example.com", "hasPasskey": false } }
}
```

### Read-Only Fields

`id`, `version_id`, `version`, `major`, `minor`, `patch`, `bump_type`, `default_branch_id`, `parent_version_id`, `merge_parent_version_id`, `generation`, `created_at`, `created_by`, `updated_at`, `workspace_id`, `workflow_id`, `conversation_id`

Leave them in the body you read; a save ignores them, except that `id`, `workflow_id` and `workspace_id` must match the target workflow, or the save returns 409 `ReadOnlyFieldConflict`. `version` is the semver string (`"2.1.0"`). `branch_id` is the branch the body was read from and the save goes to. To have a save rejected when someone else saved in between, send the `version_id` you read as `base_version_id`. `PUT /workflows/{id}` saves to an existing workflow. `POST /workflows` always creates one: an `id` only chooses the new workflow's id, and an id that already exists, in any workspace, returns 409 `WorkflowIdTaken`.

### Mutable Fields (accepted by PUT)

**Required:** `nodes`, `edges`, `name`, `input_schema`, `output_schema`, `max_retries`

**Optional:** `type` (`"browser"` default, `"desktop"`, or `"api"`), `description`, `version_note`, `extract_network_urls`, `popup_xpaths`, `vault_schema`, `enable_popup_handling`, `enable_action_timing_recovery`, `enable_xpath_recovery`, `enable_error_code_generation`, `enable_service_unavailable_recovery`, `enable_incorrect_form_input_recovery`, `enable_password_update_recovery`, `enable_tfa_setup_recovery`, `enable_node_description_enrichment`, `allow_requeue`, `deny_requeue_past_dry_run_marker`, `enable_decision_required_recovery` (default false; true lets the recovery agent ask a person on this workflow), `decision_timeout_seconds` (30-600; seconds a human has to answer a decision-required card; a value above 600 is stored as unset), `decision_operating_hours` (`{timezone, windows:[{days:[0-6], start:"HH:MM", end:"HH:MM"}]}`; outside these hours a decision fails instead of asking), `decision_mention_slack_ids` (Slack user or group ids to mention; a workspace-level value takes precedence), `proxy_setting`, `proxy_value`, `enable_network_listener`, `manual_captcha_solve`

`max_retries` is the recovery budget, not a retry count: the number of error-recovery attempts (healing, popup/login recovery, requeue) a run may use. `0` means no recovery will happen: nothing is healed or recovered, the run is not requeued, and the first failure ends it. Use `0` only when the user explicitly wants no AI touching execution; otherwise leave it at 1 or more.

`manual_captcha_solve` is `true` on new workflows: captchas are solved only at `CAPTCHA` nodes. `false` also runs the automatic solver before each step that acts on the page. Deprecated: automatic solving will be removed, so use `CAPTCHA` nodes. Many existing workflows have `false`. On a save, omitting the field keeps the current value.

Run video is always recorded and cannot be disabled, and input actions always use native OS input; there are no settings for either.

### `output_schema` — what the run returns

`output_schema` selects which fields land in the run result and the customer's webhook payload. It is a filter, not a declaration: only the fields named under `properties` are returned.

- **To return specific fields:** `{"type": "object", "properties": { "invoice_total": { "type": "string" } }}` — returns only `invoice_total`.
- **To return everything:** `{}`. This is also the default, and the right choice when the user has not asked for a specific payload shape. It returns the whole run context except `inputs` and `runtime`.
- **Every other shape returns everything too.** Empty `properties`, or field definitions written at the top level instead of under `properties`, select no fields. A run cannot be made to return nothing — for a smaller payload, name fewer fields under `properties`.

### `popup_xpaths`

An array of XPath selectors that identify dismissible popups (cookie banners, survey modals, chat widgets, etc.). When `enable_popup_handling` is `true`, interaction nodes check for elements matching these XPaths before they act and click them to dismiss.

### API Workflows (`type: "api"`)

A workflow with `"type": "api"` runs HTTP requests directly without a browser, reusing the vault entry's saved session (cookies, `local_storage`, `session_storage`) and writing updated cookies back on success (skipped on `AUTH-EXPIRED`).

**Creating & converting:** The Builder Agent does not create `type: "api"` workflows directly. Build and verify the `API_FLOW` nodes in a `browser` workflow first (with a separate browser login workflow bound on the vault domain/entry), then convert either in place (`workflows get` → edit → `workflows update`) or as a new workflow alongside a live browser workflow (`workflows export` → edit → `workflows import`):

1. Set `"type": "api"` and `"enable_decision_required_recovery": false`.
2. Set `START.parameters.url` to `""` (and `START.parameters.auth_expired_when` if expired sessions return something other than HTTP `401`).
3. Remove browser-only nodes (e.g. inline login fallback). On any session-check `BOOL_CONDITION`, remove `clear_cookies_on_false`, set `error_on_false_message` to a workspace error-code ID so a rejected session fails instead of succeeding silently, and wire `false` → `END`.
4. When importing a bundle, keep every referenced error-code ID in `bundle.error_codes`.

**Validation (`400 API_WORKFLOW_INVALID`):** allowed actions are `START`, `API_FLOW`, `TRANSFORM`, `BOOL_CONDITION` (`execution: "STATIC"` only, no `<<xpath:...>>`), `LOOP`, `DELAY`, `END` (no browser nodes or `COMPONENT_CALL`); `START.parameters.url` must be `""`; `API_FLOW` steps require `replay_target: {}` (no `iframe`), cannot use `$domProperty(...)` or `workflow_input` file sources (use `signed_url` or `prior_step`), and may use `$idempotencyKey()` only in step `url`, `query`, `headers`, or `body`.

**Session expiry (`AUTH-EXPIRED`):** Every non-file `API_FLOW` response is checked against `START.parameters.auth_expired_when` **before** `expected_status` (default: HTTP `401`, or a redirect/unfollowed `3xx` onto a credential domain when `response_type: "json"` receives non-JSON). On `AUTH-EXPIRED`, a bound login workflow runs automatically while the run waits in `execution.requeued` (`execution.waiting_for_login`).

## Variables

Variables use double curly braces: `{{expression}}`.

| Source          | Path                | Example                            |
| --------------- | ------------------- | ---------------------------------- |
| Input variables | `context.inputs.*`  | `{{context.inputs.order_id}}`      |
| Extracted data  | `context.*`         | `{{context.customer_name}}`        |
| Loop runtime    | `context.runtime.*` | `{{context.runtime.current_item}}` |
| Browser URL     | `window.location.*` | `{{window.location.href}}`         |

Variables can be used in: text inputs, XPath selectors, URLs, prompts, data model field names. Prefer variables (`{{context.inputs.*}}`) over hardcoded values.

**Vault credentials** are read through their `vault_schema` alias: `{{context.inputs.<ALIAS>.USER_NAME}}`, `{{context.inputs.<ALIAS>.PASSWORD}}`, and additional fields as `{{context.inputs.<ALIAS>.FIELDS.<name>}}`.

- Names that are not plain identifiers (spaces, dashes, leading digit) need backticks: ``{{context.inputs.BANK.FIELDS.`Tenant subdomain`}}``
- Address parts: `{{context.inputs.BANK.FIELDS.Home.city}}`
- A `Totp` field is not readable through `FIELDS`. Use it as `tfa_field` of an `AUTHENTICATOR` TFA node
- Agents (workflow builder, recovery) see field names and types, never values
- Referencing a field the credential does not have, or a `Totp` field, fails the step
- Security questions are not readable as variables. Answer them with a `SECURITY_QUESTION` TFA node; agents see question texts, never answers

When creating an `input_schema` property, every leaf input must include:

- `type`
- `description`: concise text explaining the meaning of the input variable
- `example` when a value is available

Also include `enum` when the valid values are a fixed set, such as dropdown options, and `pattern` with an anchored regular expression when a string has a required format, such as a date.

If the user gives a schema or sample payload for the workflow's inputs, use its field names, nesting and formats for `input_schema` instead of names from the page, and convert formats to what the page needs in the node with JSONata.

**Data transformation and logic** uses [JSONata](https://jsonata.org/) expressions inside `{{}}`. Use JSONata for complex string operations, conditional logic, array filtering, and data formatting instead of adding extra nodes.

Common patterns:

```
{{$fromMillis($toMillis(context.inputs.date, "[Y0001]-[M01]-[D01]"), "[M01]/[D01]/[Y0001]")}}
{{$fromMillis($toMillis(context.inputs.BirthDate), "[M01]/[D01]/[Y0001]")}}
{{$uppercase(context.inputs.name)}}
{{$trim(context.inputs.value)}}
{{$substring(context.inputs.phone, 0, 3)}}
{{$join(context.items, ", ")}}
{{$count(context.results)}}
{{context.inputs.amount > 100 ? "high" : "low"}}
{{context.drug in ["Skyrizi", "Tremfya", "Botox"]}}
{{$contains(context.inputs.email, "@gmail.com")}}
{{$not($contains(context.page_text, "error"))}}
{{$string(context.inputs.number)}}
{{$number(context.inputs.string_amount)}}
```

JSONata is especially useful in BoolCondition `comparison_value_1` for complex conditions that go beyond simple `EQUAL`/`IS_NULL` operators (see BoolCondition section below).

## Execution Types

| Type         | Description                                                                 | Used By                                                                     |
| ------------ | --------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `STATIC`     | Explicit XPath selectors. Fast and reliable. **Prefer this when possible.** | Click, InputText, InputSelect, Scroll, BoolCondition, ExtractDatamodel, TFA |
| `LLM_VISION` | AI action, decision or extraction from a screenshot                         | Click, InputText, Scroll, BoolCondition, ExtractDatamodel, TFA              |
| `LLM_DOM`    | AI extraction from HTML DOM structure                                       | ExtractDatamodel                                                            |
| `PROMPT`     | AI reasoning on context data (no screenshot)                                | BoolCondition, ExtractDatamodel                                             |

## Writing Good XPath Selectors

CloudCruise evaluates XPath using FontoXPath in XPath 3.1 mode. You may use XPath 2.0/3.1 functions and syntax; do not assume browser-native XPath 1.0 limitations.

For STATIC execution on Click, Input Text, and Input Select: **the XPath must match exactly one element**. Matching zero (not found) or multiple (ambiguous) elements fails the run.

XPath traversal pierces both **iframes** and **open shadow DOMs** at runtime — write a normal XPath that targets the element by its own attributes/text and it will match regardless of which iframe or open shadow tree it lives in.

### Objectives

1. **Unique** – The selector must match exactly one element on the page.
2. **Robust** – Should work despite minor DOM changes (e.g., unrelated element insertions, class reordering).
3. **Semantic** – Prefer meaningful attributes or visible text over structural hacks.

### Strategy (in priority order)

1. **Stable attributes first**: Use semantic `@id`, `@name`, `@data-*`, `@aria-label`, `@placeholder` attributes when they are human-readable and stable. Ignore scrambled/generated IDs (e.g., `app-title-5ubdNjG9AIzOgXfv0b1J2`).

2. **Text content**: Use `normalize-space()` for matching visible text. Never use bare `text()`. Use `lower-case(normalize-space())` for case-insensitive matching when needed.

   ```
   //button[normalize-space()='Submit']
   //a[contains(normalize-space(), 'View Details')]
   ```

3. **Structural anchors**: When attributes/text are insufficient, anchor to nearby semantic elements (labels, headings, section titles).

   ```
   //label[normalize-space()='Country']/following-sibling::select
   //h2[normalize-space()='Billing']/following-sibling::div//input[@name='address']
   ```

4. **Tag names over wildcards**: Prefer `//button` over `//*` unless no tag name is stable.

5. **Dynamic selectors with variables**: Use workflow variables for data-driven targeting.

   ```
   //tr[@data-id='{{context.order_id}}']//button
   //input[@name='{{context.runtime.current_field}}']
   ```

### Avoid

- Non-semantic class names (e.g., `css-1huvxym-option`, `sc-bdfBwQ`)
- Scrambled/generated IDs (e.g., `app-title-5ubdNjG9AIzOgXfv0b1J2`)
- Deep positional paths like `div[3]/span[2]/a[1]` -- these break on minor DOM changes
- Unnecessary positional indices `[1]` unless unavoidable (and then wrap: `(//div[@class='result'])[1]`)

### Technical Notes

- Always use `normalize-space()` instead of `text()` for visible text matching
- When a selector is too fragile or complex to maintain, switch the node to `LLM_VISION` execution instead

## Edges

Edges are a map of `source_node_id → target`. The target type depends on the source node:

```json
{
  "node-1": { "to": "node-2" },
  "node-2": { "true": "node-3", "false": "node-4" },
  "node-5": { "loop_not_done": "node-6", "loop_done": "node-7" }
}
```

| Edge Key                      | Used By        | Meaning                          |
| ----------------------------- | -------------- | -------------------------------- |
| `to`                          | Most nodes     | Next node in sequence            |
| `true` / `false`              | BOOL_CONDITION | Branch based on condition result |
| `loop_not_done` / `loop_done` | LOOP           | Continue iterating / exit loop   |

## Conditional skip (`run_if`)

A node runs only if its `parameters.run_if` holds; otherwise the run skips to the node's `to` edge. It is a data-only check (no DOM).

```json
"run_if": {
  "match": "all",
  "conditions": [
    { "field": "context.inputs.provider.middle_name", "operator": "IS_NOT_NULL" }
  ]
}
```

| Field                   | Values                                                                                                     |
| ----------------------- | ---------------------------------------------------------------------------------------------------------- |
| `match`                 | `all` (default) or `any`                                                                                   |
| `conditions[].field`    | Path under `context.`                                                                                      |
| `conditions[].operator` | `EQUAL`, `NOT_EQUAL`, `CONTAINS`, `NOT_CONTAINS`, `IS_NULL`, `IS_NOT_NULL`, `STARTS_WITH`, `ENDS_WITH`     |
| `conditions[].value`    | A literal, or a single `{{...}}` expression to compare another field; omit for `IS_NULL` and `IS_NOT_NULL` |

`IS_NULL` treats `null`, missing, `""`, `"null"` and `[]` as absent.

**Supported on:** CLICK, INPUT_TEXT, INPUT_SELECT, EXTRACT_DATAMODEL, EXTRACT_NETWORK, SCREENSHOT, TFA, FILE_DOWNLOAD and API_FLOW. Other node types reject it (`property run_if should not exist`).

**Gating structural nodes:**

- **DELAY:** if the next gated node's element only appears after this step, drop the DELAY and raise that node's `wait_time`; otherwise route around the DELAY as for SCROLL.
- **SCROLL (or any other unsupported node):** route around it with a BOOL_CONDITION on the same condition.
- **BOOL_CONDITION:** it can't be skipped. Route around it as for SCROLL, or gate the nodes on its branches. Fold the gate into its comparison only when a false gate should take its false path.

## Node Structure

Every node has:

```json
{
  "id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "name": "Descriptive plain-English name, no {{...}} (important for maintenance agent recovery)",
  "action": "ACTION_TYPE",
  "parameters": { ... }
}
```

**IMPORTANT:** The `id` field must be a valid UUID (e.g., `"f47ac10b-58cc-4372-a567-0e02b2c3d479"`). Do not use natural language IDs like `"click-submit-button"`. Generate a new UUID v4 for every node (`uuidgen`, `crypto.randomUUID()`); never reuse the example.

Optional base fields: `description`, `emit`

## Sending data during a run (`emit`)

Set `emit` next to `parameters` to send an `execution.emit` event to webhooks and the SDK (SSE) as soon as the node finishes, while the run continues. Use it only when the user wants data before the run ends.

```json
"emit": { "data": { "orders": "{{context.orders}}" } }
```

- `data` is an object. A value that is a single template keeps its type; a variable that does not exist becomes `null`.
- Put `emit` on the node that produces the data. Inside a loop it sends one event per iteration.
- START, END and COMPONENT_CALL nodes do not send it. `context.component_inputs` is not available.

## Node Types

### START

Entry point. Every workflow has exactly one.

```json
{
  "id": "b7e9a2f1-3c4d-4a8b-9e1f-2d3c4b5a6789",
  "name": "Open site",
  "action": "START",
  "parameters": {
    "url": "https://app.example.com/login"
  }
}
```

| Parameter           | Type   | Required | Description                                                                                                                                                                                                    |
| ------------------- | ------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`               | string | Yes      | Starting URL. Must be `""` in a `type: "api"` workflow                                                                                                                                                         |
| `auth_expired_when` | object | No       | `type: "api"` only. Optional `{ status_codes?, except_body_contains?, redirect_to_login?, login_hosts? }` overriding default `AUTH-EXPIRED` detection (`status_codes`: default `[401]`; `login_hosts`: hostnames without scheme/port/path, default credential domains; explicit `login_hosts` treat any redirect there as expired regardless of `response_type`) |

### END

Exit point. No parameters needed.

```json
{
  "id": "c3d4e5f6-7890-4abc-def1-234567890abc",
  "name": "Done",
  "action": "END",
  "parameters": {}
}
```

### CLICK

Click on page elements.

```json
{
  "id": "d4e5f6a7-8901-4bcd-ef23-456789abcdef",
  "name": "Click submit button",
  "action": "CLICK",
  "parameters": {
    "execution": "STATIC",
    "selector": "//button[@type='submit']",
    "wait_time": 10000
  }
}
```

| Parameter                | Type    | Required         | Description                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------ | ------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `execution`              | string  | Yes              | `STATIC` or `LLM_VISION`                                                                                                                                                                                                                                                                                                                                                                                                  |
| `selector`               | string  | Yes (STATIC)     | XPath selector                                                                                                                                                                                                                                                                                                                                                                                                            |
| `prompt`                 | string  | Yes (LLM_VISION) | Natural language target description                                                                                                                                                                                                                                                                                                                                                                                       |
| `click_type`             | string  | No               | `click` (default), `double_click`, `right_click`, `hover`, `draw`, `drag`                                                                                                                                                                                                                                                                                                                                                 |
| `draw_image_url`         | string  | Yes (draw)       | Signature image URL that `draw` traces and draws into the target, usually a signed URL run input such as `{{context.inputs.signature_url}}`                                                                                                                                                                                                                                                                               |
| `drag_direction`         | string  | No               | For `drag`: way to drag across the target, `right` (default), `left`, `up` or `down`. Drags a slider or handle along the element, from just inside the start edge to the far edge (e.g. a slide-to-verify slider); target the element it moves along, such as the slider's whole track; its handle must start at the edge the drag begins from                                                                            |
| `wait_time`              | number  | No               | Max ms to wait for element. Default: 15000                                                                                                                                                                                                                                                                                                                                                                                |
| `selector_error_message` | string  | No               | Error code id (UUID) to fail with if the element is not found. See Error Codes                                                                                                                                                                                                                                                                                                                                            |
| `human_mode`             | boolean | No               | Human-like click behavior                                                                                                                                                                                                                                                                                                                                                                                                 |
| `end_here_on_dry_run`    | boolean | No               | Skip this node and end the workflow during dry runs. Set ONLY on the final data-mutating submit/save click of a write workflow (e.g. checkout, place order, submit form) so dry runs validate everything without committing to the target system. Do NOT set it on login/sign-in submits, consent/popup dismissals, or intermediate navigation — those must run during a dry run so the rest of the flow can be validated |
| `run_if`                 | object  | No               | Run this node only if the condition matches; otherwise skip it and continue on the `to` edge                                                                                                                                                                                                                                                                                                                              |

### INPUT_TEXT

Type text into form fields.

```json
{
  "id": "e5f6a7b8-9012-4cde-f345-6789abcdef01",
  "name": "Enter username",
  "action": "INPUT_TEXT",
  "parameters": {
    "execution": "STATIC",
    "selector": "//input[@id='username']",
    "text": "{{context.inputs.username}}"
  }
}
```

| Parameter                | Type    | Required         | Description                                                                                                             |
| ------------------------ | ------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `text`                   | string  | Yes              | Text to type (supports variables and JSONata). `{{...}}` keystroke tokens press keys — see below                        |
| `execution`              | string  | Yes              | `STATIC` or `LLM_VISION`                                                                                                |
| `selector`               | string  | Yes (STATIC)     | XPath selector                                                                                                          |
| `prompt`                 | string  | Yes (LLM_VISION) | Natural language field description                                                                                      |
| `do_not_clear`           | boolean | No               | Append without clearing existing content                                                                                |
| `submit_after_input`     | boolean | No               | Press Enter after typing                                                                                                |
| `aggressive_clear`       | boolean | No               | Adds a second clear pass. Enable only after observing typing leaves old text behind or appends to it — not preemptively |
| `wait_time`              | number  | No               | Max ms to wait. Default: 15000                                                                                          |
| `selector_error_message` | string  | No               | Error code id (UUID) to fail with if the element is not found. See Error Codes                                          |
| `human_mode`             | boolean | No               | Human-like typing behavior                                                                                              |
| `end_here_on_dry_run`    | boolean | No               | In dry runs, end the workflow before this node runs                                                                     |
| `omit_focus`             | boolean | No               | Send the keys to whatever currently has focus. No `selector`, no click, no clearing                                     |
| `paste_via_clipboard`    | boolean | No               | Paste the resolved text via the OS clipboard (ctrl+v) instead of typing it. Ignored when `text` has keystroke tokens    |
| `typing_delay_ms`        | integer | No               | Delay between keystrokes in ms (1–1000). Set only after observing typed characters get dropped, e.g. over RDP           |
| `run_if`                 | object  | No               | Run this node only if the condition matches; otherwise skip it and continue on the `to` edge                            |

**Keystroke tokens.** `text` presses a key wherever it contains one of the tokens below; any other `{{...}}` goes through normal variable and JSONata interpolation. Tokens and text within one node run in order, so `"john{{tab}}secret{{enter}}"` types, tabs, types, enters. Reach for these only when the user asks for them or the site offers no other way — ordinary `CLICK` and `INPUT_TEXT` nodes remain the default.

| Token                                         | Key                                               |
| --------------------------------------------- | ------------------------------------------------- |
| `{{tab}}`                                     | Tab                                               |
| `{{enter}}`, `{{return}}`                     | Enter                                             |
| `{{escape}}`, `{{esc}}`                       | Escape                                            |
| `{{space}}`                                   | Space                                             |
| `{{backspace}}`                               | Backspace                                         |
| `{{delete}}`, `{{del}}`                       | Delete                                            |
| `{{up}}`, `{{down}}`, `{{left}}`, `{{right}}` | Arrow keys (`{{arrow_up}}` and friends also work) |
| `{{ctrl_a}}`, `{{ctrl_c}}`, `{{ctrl_v}}`      | Select all, copy, paste                           |

Keep the `selector` when the keys belong in a field that must be focused first. The node clicks the element before typing, so the selector must be the field itself, and a key that follows the text acts on whatever that field opened.

```json
{
  "id": "a1b2c3d4-5678-4abc-def0-123456789abc",
  "name": "Set start date and dismiss the picker",
  "action": "INPUT_TEXT",
  "parameters": {
    "execution": "STATIC",
    "selector": "//input[@id='start-date']",
    "text": "03/15/2025{{escape}}"
  }
}
```

For keys with no field to type into, set `omit_focus: true` and give no `selector` and no `prompt`.

```json
{
  "id": "b2c3d4e5-6789-4abc-def0-123456789abc",
  "name": "Dismiss dialog",
  "action": "INPUT_TEXT",
  "parameters": {
    "execution": "STATIC",
    "omit_focus": true,
    "text": "{{esc}}"
  }
}
```

### INPUT_SELECT

Select options from dropdowns. Handles native `<select>`, Select2, and similar libraries.

```json
{
  "id": "f6a7b8c9-0123-4def-a567-89abcdef0123",
  "name": "Select country",
  "action": "INPUT_SELECT",
  "parameters": {
    "selector": "//select[@id='country']",
    "value": "United States"
  }
}
```

| Parameter                | Type    | Required | Description                                                                                  |
| ------------------------ | ------- | -------- | -------------------------------------------------------------------------------------------- |
| `value`                  | string  | No       | Option value or text to select                                                               |
| `selector`               | string  | Yes      | XPath to the select element                                                                  |
| `execution`              | string  | No       | `STATIC` (default). Other values are accepted but ignored: the node always uses `selector`   |
| `fuzzy_match`            | boolean | No       | Fuzzy matching for option values (e.g., "New Patient" matches "New Patient Visit")           |
| `wait_time`              | number  | No       | Max ms to wait. Default: 15000                                                               |
| `selector_error_message` | string  | No       | Error code id (UUID) to fail with if the element is not found. See Error Codes               |
| `end_here_on_dry_run`    | boolean | No       | In dry runs, end the workflow before this node runs                                          |
| `run_if`                 | object  | No       | Run this node only if the condition matches; otherwise skip it and continue on the `to` edge |

### NAVIGATE

Navigate browser to a URL.

```json
{
  "id": "a7b8c9d0-1234-4ef5-b678-9abcdef01234",
  "name": "Go to dashboard",
  "action": "NAVIGATE",
  "parameters": { "url": "https://app.example.com/dashboard" }
}
```

| Parameter | Type   | Required | Description                                                                                                                                     |
| --------- | ------ | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`     | string | Yes      | URL to navigate to. Use `"back"` for browser back, or `"reload"` to refresh the current page. Reload can strand some pages. Supports variables. |

### EXTRACT_DATAMODEL

Extract structured data from the page using a JSON schema.

```json
{
  "id": "b8c9d0e1-2345-4f67-c890-abcdef012345",
  "name": "Extract order details",
  "action": "EXTRACT_DATAMODEL",
  "parameters": {
    "execution": "STATIC",
    "extract_data_model": {
      "type": "object",
      "properties": {
        "order_id": {
          "type": "string",
          "selected": true,
          "path": "//span[@data-testid='order-id']",
          "mode": "xpath"
        },
        "total": {
          "type": "string",
          "selected": true,
          "path": "//div[@class='total']//span",
          "mode": "xpath"
        }
      }
    }
  }
}
```

| Parameter                | Type    | Required        | Description                                                                                                                                                                                                                         |
| ------------------------ | ------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `extract_data_model`     | object  | Yes             | JSON Schema with CloudCruise extensions (see below)                                                                                                                                                                                 |
| `execution`              | string  | No              | `STATIC`, `LLM_DOM` (default), `LLM_VISION`, or `PROMPT`                                                                                                                                                                            |
| `selector`               | string  | Yes (`LLM_DOM`) | `STATIC`: optional; XPath to wait for before extracting (readiness gate; does NOT scope field paths in the datamodel). `LLM_DOM`: required; DOM subtree whose `outerHTML` is sent to the model. Not used for `LLM_VISION`/`PROMPT`. |
| `prompt`                 | string  | Yes (`PROMPT`)  | Additional instructions for the model                                                                                                                                                                                               |
| `wait_time`              | number  | No              | Max ms to wait for selector. Default: 15000                                                                                                                                                                                         |
| `selector_error_message` | string  | No              | Error code id (UUID) to fail with if the element is not found. See Error Codes                                                                                                                                                      |
| `keep_html_metadata`     | boolean | No              | Only used by `LLM_DOM`. Preserve HTML attributes (id, class, data-\*) so the model can extract from them. Default: false                                                                                                            |
| `run_if`                 | object  | No              | Run this node only if the condition matches; otherwise skip it and continue on the `to` edge                                                                                                                                        |

#### Data Model Schema Extensions

CloudCruise extends JSON Schema with:

| Property             | Description                                                                                                                                                                                         |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `selected`           | Set `true` to include this field in extraction                                                                                                                                                      |
| `path`               | XPath for STATIC extraction, JSONata/JSONPath for ExtractNetwork                                                                                                                                    |
| `mode`               | Set `"xpath"` for XPath-based extraction                                                                                                                                                            |
| `description`        | Helps LLM understand what to extract                                                                                                                                                                |
| `overwriteArrayKeys` | Array property names to replace instead of append on re-extraction. Set at the root of `extract_data_model`. Required for pagination — without it, each page's data appends to the previous page's. |

**STATIC array extraction with relative XPaths** (table rows):

```json
{
  "orders": {
    "type": "array",
    "selected": true,
    "path": "//table[@id='orders']//tbody/tr",
    "mode": "xpath",
    "items": {
      "type": "object",
      "properties": {
        "id": {
          "type": "string",
          "selected": true,
          "path": "/td[1]",
          "mode": "xpath"
        },
        "name": {
          "type": "string",
          "selected": true,
          "path": "/td[2]",
          "mode": "xpath"
        }
      }
    }
  }
}
```

Every leaf you want extracted needs `selected: true`, including the leaves inside `items.properties`. A leaf without it is dropped before extraction runs — and an array whose item leaves are all dropped silently returns each row's plain text instead of objects, with no error.

**Browser variables** (STATIC execution only):

```json
{
  "current_url": {
    "type": "string",
    "selected": true,
    "path": "{{window.location.href}}",
    "mode": "xpath"
  }
}
```

**Raw HTML extraction** (STATIC execution only): `{{document.sanitized}}` for clean HTML, `{{document}}` for full HTML.

### BOOL_CONDITION

Conditional branching. Uses `true`/`false` edges.

```json
{
  "id": "c9d0e1f2-3456-4a78-d901-bcdef0123456",
  "name": "Check if logged in",
  "action": "BOOL_CONDITION",
  "parameters": {
    "execution": "STATIC",
    "comparison_operator": "IS_NULL",
    "comparison_value_1": "<<xpath://input[@id='username']>>"
  }
}
```

| Parameter                | Type    | Required                 | Description                                                                                            |
| ------------------------ | ------- | ------------------------ | ------------------------------------------------------------------------------------------------------ |
| `execution`              | string  | Yes                      | `STATIC`, `LLM_VISION`, or `PROMPT`                                                                    |
| `comparison_operator`    | string  | Yes (STATIC)             | `EQUAL`, `NOT_EQUAL`, `CONTAINS`, `NOT_CONTAINS`, `STARTS_WITH`, `ENDS_WITH`, `IS_NULL`, `IS_NOT_NULL` |
| `comparison_value_1`     | string  | Yes (STATIC)             | First value. Supports variables, JSONata, and `<<xpath:...>>` (see below)                              |
| `comparison_value_2`     | string  | No                       | Second value (STATIC). Not needed for IS_NULL/IS_NOT_NULL                                              |
| `prompt`                 | string  | Yes (LLM_VISION, PROMPT) | Natural language condition                                                                             |
| `clear_cookies_on_false` | boolean | No                       | Clear cookies when false (useful for login flows, default false)                                       |
| `wait_time`              | number  | No                       | Max ms to wait before evaluation. Default: 15000                                                       |
| `error_on_false_message` | string  | No                       | Error code id (UUID) to fail with when false, instead of following the `false` edge. See Error Codes   |
| `max_iterations`         | number  | No                       | Iteration cap when a branch loops back. Defaults to 100; `0` = unbounded                               |

When a `true`/`false` edge loops back to an earlier node (retry / while / pagination loops), `max_iterations` caps how many times the condition may execute — the run fails with `STUCK_LOOP-E0001` when the cap is hit. Looping conditions default to 100 if unset; set an explicit bound when the loop can legitimately run longer than that, or `0` to disable the cap. Forward-only if/else conditions don't need it.

#### Choosing the right execution type

**Always prefer STATIC** for conditions — it's faster, deterministic, and doesn't consume LLM tokens. Use LLM_VISION or PROMPT only when the condition requires visual interpretation or reasoning that can't be expressed as a comparison.

**Simple variable comparison** (most common case):

```json
{"execution": "STATIC", "comparison_operator": "EQUAL", "comparison_value_1": "{{context.inputs.relationship}}", "comparison_value_2": "Self"}
{"execution": "STATIC", "comparison_operator": "NOT_EQUAL", "comparison_value_1": "{{context.inputs.status}}", "comparison_value_2": "Pending"}
```

**Check if a variable has a value:**

```json
{"execution": "STATIC", "comparison_operator": "IS_NOT_NULL", "comparison_value_1": "{{context.inputs.member_id}}"}
{"execution": "STATIC", "comparison_operator": "CONTAINS", "comparison_value_1": "{{context.inputs.insurance_type}}", "comparison_value_2": "Commercial"}
```

#### XPath evaluation with `<<xpath:...>>`

**Check if a DOM element exists or has specific content** by wrapping XPath in `<<xpath:...>>`. The browser agent locates the element and extracts its text content as the comparison value. If the element is not found, the value resolves to null (useful with `IS_NULL`/`IS_NOT_NULL` to check element existence).

```json
{"execution": "STATIC", "comparison_operator": "IS_NOT_NULL", "comparison_value_1": "<<xpath://div[@id='error-banner']>>"}
{"execution": "STATIC", "comparison_operator": "EQUAL", "comparison_value_1": "<<xpath://span[@data-testid='status']>>", "comparison_value_2": "Approved"}
```

Variables work inside XPath: `<<xpath://tr[normalize-space()='{{context.inputs.name}}']>>`. The XPath may span several lines.

Saving a workflow returns `400` when a value looks like a wrapper but isn't exactly `<<xpath:...>>` (or is empty), when the wrapped XPath has a syntax error (XPaths with `{{...}}` variables skip this check), or when `comparison_value_1` of an `IS_NULL`/`IS_NOT_NULL` condition is a bare XPath (`//...`, `.//...`, `(//...`). Always wrap XPaths; a bare one is compared as a plain string. The syntax and bare XPath checks skip conditions that are unchanged from the workflow's current version.

#### JSONata for complex conditions

When you need logic beyond simple comparisons (numeric operations, array membership, string functions, compound conditions), use a JSONata expression in `comparison_value_1` and compare against `"true"`:

```json
{"execution": "STATIC", "comparison_value_1": "{{context.inputs.relationship = 'Self' or context.inputs.relationship = 'Spouse'}}", "comparison_value_2": "true", "comparison_operator": "EQUAL"}
{"execution": "STATIC", "comparison_value_1": "{{context.drug in [\"Skyrizi\", \"Tremfya\", \"Botox\"]}}", "comparison_value_2": "true", "comparison_operator": "EQUAL"}
{"execution": "STATIC", "comparison_value_1": "{{context.inputs.amount > 100}}", "comparison_value_2": "true", "comparison_operator": "EQUAL"}
{"execution": "STATIC", "comparison_value_1": "{{$contains(context.page_text, \"success\") and $not($contains(context.page_text, \"pending\"))}}", "comparison_value_2": "true", "comparison_operator": "EQUAL"}
{"execution": "STATIC", "comparison_value_1": "{{$count(context.results) > 0}}", "comparison_value_2": "true", "comparison_operator": "EQUAL"}
{"execution": "STATIC", "comparison_value_1": "{{$now() > context.inputs.deadline}}", "comparison_value_2": "true", "comparison_operator": "EQUAL"}
```

### LOOP

Iterate over arrays or repeat N times. Uses `loop_done`/`loop_not_done` edges.

```json
{
  "id": "d0e1f2a3-4567-4b89-e012-cdef01234567",
  "name": "Process each order",
  "action": "LOOP",
  "parameters": {
    "variable_over": "{{context.inputs.orders}}",
    "variable_current_item": "current_order",
    "variable_current_index": "order_index"
  }
}
```

| Parameter                | Type   | Required | Description                                                |
| ------------------------ | ------ | -------- | ---------------------------------------------------------- |
| `variable_over`          | string | Yes      | Array to iterate over, or a number for fixed iterations    |
| `variable_current_item`  | string | Yes      | Variable name for current item (`context.runtime.<name>`)  |
| `variable_current_index` | string | Yes      | Variable name for current index (`context.runtime.<name>`) |

The last node in the loop body must edge back to the loop node. Access items via `{{context.runtime.current_order}}`.

**Wiring a LOOP into an existing graph:** When inserting a LOOP between node A and node B:

- Change A's edge from `{ "to": "B" }` to `{ "to": "LOOP" }`
- Set LOOP edges: `{ "loop_not_done": "LOOP" , "loop_done": "B" }` — the self-referencing `loop_not_done` is a temporary placeholder until loop body nodes are added
- After adding loop body nodes, rewire `loop_not_done` to the first body node, and wire the last body node back to LOOP with `{ "to": "LOOP" }`

### TRANSFORM

Clean, derive, or reshape data already in `context.*` without touching the browser. Each operation writes to a dot-path under `context.*`; expressions are raw JSONata — no `{{...}}` wrapping.

```json
{
  "id": "b4c5d6e7-8901-4234-b567-890123456789",
  "name": "Normalize contact fields",
  "action": "TRANSFORM",
  "parameters": {
    "operations": [
      {
        "type": "SET",
        "target": "context.email_clean",
        "value": "context.inputs.email ~> $trim ~> $lowercase"
      },
      {
        "type": "SET",
        "target": "context.middle_name",
        "value": "context.inputs.provider.middle_name",
        "optional": true
      }
    ]
  }
}
```

| Parameter    | Type  | Required | Description                                                      |
| ------------ | ----- | -------- | ---------------------------------------------------------------- |
| `operations` | array | Yes      | Ordered list of `{ type, target, value?, optional? }` operations |

| Operation field | Type    | Required     | Description                                          |
| --------------- | ------- | ------------ | ---------------------------------------------------- |
| `type`          | string  | Yes          | `SET` (assign) or `DELETE` (remove path, no `value`) |
| `target`        | string  | Yes          | Path under `context.` (e.g. `context.email_clean`)   |
| `value`         | string  | For `SET`    | Raw JSONata, no `{{...}}`                            |
| `optional`      | boolean | No (`false`) | Allow an empty result                                |

**Every `SET` is required by default:** an empty result (`null`, `""`, `[]`) fails the node with `unmet required output(s)`. Set `optional: true` to allow it; there is no `required` field. Don't use placeholders like `" "`. An optional `SET` still writes its empty result to `target`, so the previous value at that path is not preserved.

Operations run in order and see each other's writes. For shaping beyond a plain assign, use JSONata inside `SET`:

- Merge objects: `SET` with `$merge([<target>, <value>])`.
- Append to an array: `SET` with `$append(<target>, [<value>])`.

Use TRANSFORM for: 1. Data shaping, turning context into another shape. 2. Execution-state updates, managing values needed while the flow runs, like pagination cursor offsets or derived runtime vars.

### DELAY

Pause execution.

```json
{
  "id": "e1f2a3b4-5678-4c90-f123-def012345678",
  "name": "Wait for animation",
  "action": "DELAY",
  "parameters": { "delay_time": 2 }
}
```

| Parameter    | Type   | Required | Description     |
| ------------ | ------ | -------- | --------------- |
| `delay_time` | number | Yes      | Seconds to wait |

To wait after an action, raise the **next** node's `wait_time` (ms; it waits until that node's element appears). Use DELAY or a readiness check only if that element may already exist, isn't usable yet, or the next node has no selector.

### CAPTCHA

Solve one captcha at this point in the run. This is how a workflow solves Turnstile, reCAPTCHA v2, hCaptcha, AWS WAF CAPTCHA, text captchas and a site's own challenge (`custom`). Put it immediately before the action that needs the captcha cleared. It runs whether or not the workflow's automatic captcha solving is on.

```json
{
  "id": "f2a3b4c5-6789-4d01-a234-ef0123456789",
  "name": "Solve Turnstile before submit",
  "action": "CAPTCHA",
  "parameters": { "captcha_type": "turnstile" }
}
```

| Parameter      | Type   | Required | Description                                          |
| -------------- | ------ | -------- | ---------------------------------------------------- |
| `captcha_type` | string | Yes      | `turnstile` (Cloudflare Turnstile), `recaptcha_v2`, `hcaptcha`, `aws_waf` (AWS WAF CAPTCHA), `text` (distorted characters or a short sum, found and read automatically, no other parameters), or `custom` (the site's own challenge) |
| `selector` | string | For `custom` | XPath of the element that shows the challenge, usually its image |
| `input_selector` | string | For `custom` | XPath of the text box the answer is typed into |
| `question_selector` | string | No | `custom` only. XPath of the instructions, when they sit outside the challenge element |
| `wait_time` | number | No | `custom` only. Milliseconds to wait for the XPaths to appear. Default `15000` |
| `selector_error_message` | string | No | `custom` only. Error code raised when an XPath is not found |

Outcome: no captcha of that type on the page → the node passes and the run continues. Captcha present and solved → passes. Captcha present and not solved → the node fails with error code `CAPTCHA-E0001`, so the workflow's error-code actions (alert, retry, pause_workflow, pause_credential) apply. Detection finds the widget's iframe or container in the top page only. A captcha on a page embedded in another iframe is not detected, and the node passes as if no captcha were present.

Choosing `text` or `custom` for a challenge the user types an answer to: use `text` for a distorted-character image or a short sum with a text box. It needs only `captcha_type`: the node finds the image and the box, reads it, types the answer, submits it and retries a rejected read itself, so add no retry loop, no read-and-retype nodes and no click on the captcha's own Submit. On an inline form with no Submit of its own, follow the node with a `CLICK` on the form's button. Use `custom` for a challenge `text` does not read, such as counting or naming objects or dice values: it needs `selector` and `input_selector`, does not submit, and the workflow clicks the site's Submit and loops back to the node with a `BOOL_CONDITION` when the answer is rejected. Automatic captcha solving does not handle text captchas by default, so add this node for every text captcha.

For `hcaptcha` and `aws_waf`, when that captcha is on the page but no challenge is showing yet, the node waits up to 15 seconds for one to open. That is what makes it work right after a `CLICK` on a site's own checkbox that opens the challenge: the challenge appears a few seconds after the click. An `hcaptcha` node also passes as soon as the widget has a token. For AWS's full-page "Human Verification" page, don't click its Begin button: the `aws_waf` node presses it.

### SCREENSHOT

Capture a screenshot.

```json
{
  "id": "f2a3b4c5-6789-4d01-a234-ef0123456789",
  "name": "Screenshot dashboard",
  "action": "SCREENSHOT",
  "parameters": { "metadata": { "screen": "dashboard" } }
}
```

| Parameter                | Type   | Required | Description                                                                                  |
| ------------------------ | ------ | -------- | -------------------------------------------------------------------------------------------- |
| `metadata`               | object | No       | Metadata for identification in results                                                       |
| `wait_time`              | number | No       | Max ms to wait. Default: 15000                                                               |
| `margin`                 | number | No       | Pixel padding (useful to crop sticky headers)                                                |
| `max_scrolls`            | number | No       | Scrolls for full-page capture                                                                |
| `selector_error_message` | string | No       | Error code id (UUID) to fail with if the element is not found. See Error Codes               |
| `run_if`                 | object | No       | Run this node only if the condition matches; otherwise skip it and continue on the `to` edge |

### SCROLL

Scroll the page or containers.

**Simple scroll:**

```json
{
  "id": "a3b4c5d6-7890-4e12-b345-f01234567890",
  "name": "Scroll to load more",
  "action": "SCROLL",
  "parameters": {
    "scroll_mode": "simple",
    "direction": "down",
    "load_events_triggered_through_scroll": 3
  }
}
```

**Scroll to element:**

```json
{
  "parameters": {
    "scroll_mode": "to-element",
    "xpath": "//div[@id='target-section']",
    "position": "center"
  }
}
```

**Scroll within container:**

```json
{
  "parameters": {
    "scroll_mode": "region",
    "container_xpath": "//div[@class='scrollable-list']",
    "direction": "down",
    "goal": "full-container"
  }
}
```

| Parameter                              | Type   | Required           | Description                                                                                                                                                                                                                                                                                                         |
| -------------------------------------- | ------ | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scroll_mode`                          | string | No                 | `simple` (default), `to-element`, or `region`                                                                                                                                                                                                                                                                       |
| `direction`                            | string | No                 | `up`, `down`, `left`, or `right` (default `down`). Used by `simple` and `region` modes. In `simple` mode, vertical scrolling follows `scroll_down` (default `true`): set `scroll_down: false` to scroll up. With `goal: full-container`, `left` scrolls to the container's start and any other direction to its end |
| `load_events_triggered_through_scroll` | number | Yes                | Number of scroll wheel ticks. Only used by `simple` mode — set to `0` otherwise                                                                                                                                                                                                                                     |
| `xpath`                                | string | Yes (`to-element`) | XPath of the element to scroll into view                                                                                                                                                                                                                                                                            |
| `position`                             | string | No                 | `start`, `center` (default), or `end`. Where the target ends up in the viewport (`to-element` mode)                                                                                                                                                                                                                 |
| `container_xpath`                      | string | Yes (`region`)     | XPath of the scrollable container                                                                                                                                                                                                                                                                                   |
| `goal`                                 | string | Yes (`region`)     | `find-element` or `full-container`                                                                                                                                                                                                                                                                                  |
| `execution`                            | string | No                 | `STATIC` (default) or `LLM_VISION` (screenshot-driven; describe targets in `target_description` / `container_description`). `LLM_VISION` applies only to `to-element` and `region` modes; `simple` ignores it                                                                                                       |
| `wait_time`                            | number | No                 | Max ms to wait for elements. Default: 15000                                                                                                                                                                                                                                                                         |

### TAB_MANAGEMENT

Open, close, or switch browser tabs.

```json
{
  "id": "b4c5d6e7-8901-4f23-c456-012345678901",
  "name": "Open settings tab",
  "action": "TAB_MANAGEMENT",
  "parameters": {
    "tabAction": "OPEN",
    "url": "https://app.example.com/settings"
  }
}
```

| Parameter   | Type   | Required | Description                                                                  |
| ----------- | ------ | -------- | ---------------------------------------------------------------------------- |
| `tabAction` | string | Yes      | `OPEN`, `CLOSE`, or `SWITCH`                                                 |
| `url`       | string | No       | URL for OPEN action                                                          |
| `tab_index` | number | No       | 0-based tab index for SWITCH/CLOSE                                           |
| `wait_time` | number | No       | Max ms to wait for the tab to load (OPEN) or appear (SWITCH). Default: 15000 |

Leave `wait_time` unset unless you have already run the node once and seen the tab still blank or still loading — a large PDF or a slow report export. The interacting node that follows has its own `wait_time` for the element, and that one usually needs raising too.

### TFA (Two-Factor Authentication)

Handle 2FA challenges. Automatically extracts codes from SMS/email, generates TOTP, or answers vault security questions.

```json
{
  "id": "c5d6e7f8-9012-4a34-d567-123456789012",
  "name": "Enter 2FA code",
  "action": "TFA",
  "parameters": {
    "tfa_type": "EMAIL",
    "credential": "my_vault_alias",
    "selector": "//input[@id='code']"
  }
}
```

| Parameter                | Type    | Required               | Description                                                                                  |
| ------------------------ | ------- | ---------------------- | -------------------------------------------------------------------------------------------- |
| `tfa_type`               | string  | Yes                    | `SMS`, `EMAIL`, `AUTHENTICATOR`, `MAGIC_LINK`, or `SECURITY_QUESTION`                        |
| `credential`             | string  | Yes                    | Vault credential key for the 2FA receiver                                                    |
| `tfa_field`              | string  | No                     | `AUTHENTICATOR` only. Name of a `Totp` additional field on `credential` to use instead of the built-in seed |
| `selector`               | string  | Yes (non-`MAGIC_LINK`) | XPath for code input (answer input for `SECURITY_QUESTION`). `LLM_VISION` finds the field on a screenshot and ignores it |
| `question_selector`      | string  | `SECURITY_QUESTION` + `STATIC` | XPath of the element showing the question text. Invalid with other `tfa_type`s      |
| `fuzzy_match`            | boolean | No                     | `SECURITY_QUESTION` only. Default false. Let a model match a differently worded stored question |
| `execution`              | string  | No                     | `STATIC` (default) or `LLM_VISION`                                                           |
| `link_regex_pattern`     | string  | No                     | Regex to extract magic link from email                                                       |
| `selector_error_message` | string  | No                     | Error code id (UUID) to fail with if the element is not found. See Error Codes               |
| `human_mode`             | boolean | No                     | Human-like typing behavior                                                                   |
| `run_if`                 | object  | No                     | Run this node only if the condition matches; otherwise skip it and continue on the `to` edge |

Codes are automatically entered and submitted (Enter pressed). No subsequent Click node needed.

**`SECURITY_QUESTION`** answers the page's question from the credential's stored security questions.

- `STATIC`: reads `question_selector`'s text and types the answer into `selector`. `LLM_VISION`: reads the question from a screenshot and finds the answer field; no selectors.
- Matching: exact after normalization (case, punctuation, whitespace ignored). With `fuzzy_match: true`, a model then picks a stored question asking for the same information (high confidence only). Answers never reach a model.
- No match fails with `AUTHENTICATION-E0001`: `No stored security question of credential BANK matches the page question "..."`. No stored questions: `Credential BANK has no security questions`.

```json
{
  "id": "8c4e2a71-5b3d-4f6a-9e1c-2d7b0a9f3e54",
  "name": "Answer security question",
  "action": "TFA",
  "parameters": {
    "tfa_type": "SECURITY_QUESTION",
    "credential": "BANK",
    "execution": "STATIC",
    "question_selector": "//label[@for='security-answer']",
    "selector": "//input[@id='security-answer']",
    "fuzzy_match": true
  }
}
```

### FILE_DOWNLOAD

Capture a file. By default, the node waits for a download triggered by a previous Click node — it only captures, it doesn't click. This includes a PDF the click opens in the browser's PDF viewer. With `trigger_print`, the node instead saves the current page as PDF; no Click needed. With `expect_print_dialog`, it saves the PDF from the print dialog the preceding Click opens. Set at most one of the two (see When to print below).

```json
{
  "id": "d6e7f8a9-0123-4b45-e678-234567890123",
  "name": "Capture invoice",
  "action": "FILE_DOWNLOAD",
  "parameters": {
    "metadata": { "invoice_id": "{{context.invoice_id}}" },
    "timeout_seconds": 120
  }
}
```

| Parameter                     | Type    | Required | Description                                                                                  |
| ----------------------------- | ------- | -------- | -------------------------------------------------------------------------------------------- |
| `metadata`                    | object  | Yes      | Metadata attached to the download for identification (`{}` if none)                          |
| `trigger_print`               | boolean | No       | Save the current page as PDF instead of waiting for a download. Default: unset               |
| `expect_print_dialog`         | boolean | No       | Save the PDF from the print dialog the preceding Click opens. Default: unset                 |
| `continue_on_failed_download` | boolean | No       | Continue if download times out                                                               |
| `timeout_seconds`             | number  | No       | Max seconds to wait. Default: 60 (range 5-300)                                               |
| `run_if`                      | object  | No       | Run this node only if the condition matches; otherwise skip it and continue on the `to` edge |

#### When to print

Each print option starts one print. Set `trigger_print` or `expect_print_dialog`, never both: with both, the node prints twice, and saving it fails validation.

- **The page is the document** → `trigger_print`, no Click. A result or confirmation page kept as evidence (eligibility, claim status, submission confirmation), or an HTML report with no file export. If the page has a Print button that prints this same page, don't click it: `trigger_print` opens the dialog itself.
- **A site Print button prints something other than the page** → Click the button, then FILE_DOWNLOAD with `expect_print_dialog`. Typical: a note or report shown in an iframe or modal viewer, a popup window the button opens and prints, or a hidden print frame. `trigger_print` would print the top page, which is then blank or the wrong content. The Click must be the step right before the FILE_DOWNLOAD.
- **A click delivers a file**, including a PDF opened in the browser's PDF viewer → Click, then FILE_DOWNLOAD with neither option. Printing would capture the current page instead of the file.
- **A "Print" button that opens a print-friendly view** without the print dialog is a normal Click. If that view is the document, use `trigger_print` on it.

### FILE_UPLOAD

Upload a file to a file input. The OS file dialog must already be open (trigger with a Click node first).

```json
{
  "id": "e7f8a9b0-1234-4c56-f789-345678901234",
  "name": "Upload document",
  "action": "FILE_UPLOAD",
  "parameters": { "signed_file_url": "{{context.inputs.file_url}}" }
}
```

| Parameter         | Type   | Required | Description                                             |
| ----------------- | ------ | -------- | ------------------------------------------------------- |
| `signed_file_url` | string | Yes      | Pre-authenticated URL to the file, or a `data:` URL holding the file |
| `file_name`       | string | No       | Custom file name (with extension) to use when uploading |

When the page or an API hands you the file as a `data:` URL (e.g. `data:image/jpeg;base64,...` captured with EXTRACT_NETWORK), pass it straight to `signed_file_url`. The file type and extension are read from the data itself, so a mislabelled `data:` header or a contradicting `file_name` extension is corrected. Don't open a `data:` URL with NAVIGATE or TAB_MANAGEMENT to get at it: Chrome blocks in-place `data:` navigations, and no node can run on a `data:` tab.

### USER_INTERACTION

Pause for human input. Triggers `interaction.waiting` webhook.

```json
{
  "id": "f8a9b0c1-2345-4d67-a890-456789012345",
  "name": "Get approval code",
  "action": "USER_INTERACTION",
  "parameters": {
    "server_message": "Enter the approval code shown on the device",
    "expected_datamodel": {
      "type": "object",
      "properties": {
        "approval_code": { "type": "string" }
      },
      "required": ["approval_code"]
    },
    "timeout": 180000
  }
}
```

| Parameter            | Type   | Required | Description                                                   |
| -------------------- | ------ | -------- | ------------------------------------------------------------- |
| `expected_datamodel` | object | Yes      | JSON Schema for data to collect                               |
| `server_message`     | string | No       | Message shown to user (supports variables)                    |
| `timeout`            | number | No       | Max ms to wait for response. Default: 180000, max: 270000     |
| `error_message`      | string | No       | Error code id (UUID) to fail with on timeout. See Error Codes |

The submitted data becomes available to later nodes via `{{context.<key>}}`. While a run is paused on this node, submit the data with `POST /run/{session_id}/user_interaction`, body `{"approval_code":"123456"}` (keys must match `expected_datamodel`).

### EXTRACT_NETWORK

Intercept XHR/Fetch requests and extract data from responses.

```json
{
  "id": "a9b0c1d2-3456-4e78-b901-567890123456",
  "name": "Extract API data",
  "action": "EXTRACT_NETWORK",
  "parameters": {
    "url": "/api/v1/users",
    "extract_data_model": {
      "type": "object",
      "properties": {
        "user_id": { "type": "string", "path": "$.id", "selected": true },
        "email": { "type": "string", "path": "$.email", "selected": true }
      }
    }
  }
}
```

| Parameter                 | Type    | Required | Description                                                                                                       |
| ------------------------- | ------- | -------- | ----------------------------------------------------------------------------------------------------------------- |
| `url`                     | string  | Yes      | URL pattern: exact, substring, `*` wildcard, or `regex:` prefix                                                   |
| `extract_data_model`      | object  | Yes      | Schema with JSONata/JSONPath `path` expressions                                                                   |
| `api_method`              | string  | No       | Match only requests with this HTTP method (`GET`, `POST`, …)                                                      |
| `selector`                | string  | No       | XPath to wait for before extracting                                                                               |
| `wait_time`               | number  | No       | Max ms for the whole node: the `selector` wait and the wait for a matching request share it. Default: 15000       |
| `allow_empty_on_no_match` | boolean | No       | Continue with an empty result instead of failing when no request matches within `wait_time`. Default: false      |
| `selector_error_message`  | string  | No       | Error code id (UUID) to fail with if the element is not found. See Error Codes                                    |
| `full_request`            | boolean | No       | Include full request/response metadata                                                                            |
| `end_here_on_dry_run`     | boolean | No       | In dry runs, end the workflow before this node runs                                                               |
| `run_if`                  | object  | No       | Run this node only if the condition matches; otherwise skip it and continue on the `to` edge                      |

Path syntax: `$` (root), `$.field` (direct), `$.parent.child` (nested), `$[0]` (array index).

**No matching request.** By default the node fails with `EXTRACT-E0001` once `wait_time` runs out. When the page fires the request only some of the time, set `allow_empty_on_no_match: true`: the node then extracts from `{}`, every field comes back as `[]`, and the run continues. Gate later nodes with a `run_if` using `IS_NULL` on an extracted field, which treats `[]` as absent. The flag covers only the request: a `selector` that never appears still fails the node.

### API_FLOW

Replay a chain of HTTP (XHR/fetch) requests as one atomic node — not a UI interaction. In a browser workflow, runs in the browser's live session so cookies attach natively; in a `type: "api"` workflow, runs browserless using the vault entry's saved cookie jar and persisted storage. With `credentials: "omit"`, the requests run cookie-free instead. Edges: `to`.

```json
{
  "id": "e2f3a4b5-6789-4c01-d234-56789abcdef0",
  "name": "Search stories, then fetch the top one (API)",
  "action": "API_FLOW",
  "parameters": {
    "target_step_id": "story",
    "credentials": "include",
    "steps": [
      {
        "kind": "http",
        "id": "search",
        "label": "Search stories",
        "method": "POST",
        "url": "https://api.example.com/search",
        "body": {
          "type": "json",
          "value": { "query": "{{ context.inputs.search_query }}", "page": 0 }
        },
        "replay_target": {},
        "extract": [
          {
            "name": "top_id",
            "source": "response_body",
            "expression": "hits[0].id",
            "required": true
          }
        ]
      },
      {
        "kind": "http",
        "id": "story",
        "label": "Fetch top story",
        "method": "GET",
        "url": "https://api.example.com/items/{{ steps.search.top_id }}",
        "replay_target": {},
        "extract": [
          {
            "name": "title",
            "source": "response_body",
            "expression": "title",
            "required": true
          }
        ]
      }
    ],
    "field_json_map": "{ \"top_story_title\": steps.story.title }"
  }
}
```

**Node parameters:**

| Parameter         | Type   | Required | Description                                                                                                                                                                                                                                                                                                        |
| ----------------- | ------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `steps`           | array  | Yes      | `ApiRequestStep[]` (see below). Max 20. Steps run in array order — put a step after every step it references                                                                                                                                                                                                       |
| `target_step_id`  | string | Yes      | The step whose result is published to the workflow context                                                                                                                                                                                                                                                         |
| `credentials`         | string  | No       | `include` (default; cookies attach from browser session or vault cookie jar — never thread session cookies yourself), `same-origin`, or `omit` (cookie-free)                                                                                                                                                            |
| `redirect_policy`     | string  | No       | `follow` (default) or `manual` (capture a redirect's `Location` instead of following it, e.g. an OAuth `code`). Per-step override allowed                                                                                                                                                                               |
| `max_concurrency`     | number  | No       | Max steps run concurrently when independent, `1` (default, sequential) to `6`                                                                                                                                                                                                                                           |
| `ordering`            | array   | No       | `{ from_step_id, to_step_id, reason }[]`. Only for a step that must run first with no value flowing between them (e.g. a `Set-Cookie` side effect). Array order must already satisfy it                                                                                                                                 |
| `field_json_map`      | string  | No       | JSONata over `{ steps, target }`, not `context`; see below. Top-level keys deep-merge into `context` (`top_story_title` → `context.top_story_title`, visible to `output_schema`). Keys under `runtime` stay out of the run result; nest there only values that later nodes read and the result should not include. |
| `end_here_on_dry_run` | boolean | No       | In dry runs (`--dry-run`), end the workflow before this node runs. Also marks the write boundary for `deny_requeue_past_dry_run_marker`                                                                                                                                                                                 |
| `run_if`              | object  | No       | Run this node only if the condition matches; otherwise skip it and continue on the `to` edge                                                                                                                                                                                                                            |

**`field_json_map` scope and merging.** The expression sees `steps.<id>.*` for every step and `target`, the target step's result (the same object as `steps.<target_step_id>`). `context` is not in scope: `context.*` evaluates to nothing, without an error, so build context-derived fields in a TRANSFORM after the node. When the node runs again in the same run (e.g. inside a LOOP), a top-level array replaces its previous value, but an array nested in an object, including under `runtime`, is appended to it, and a `null` leaves the previous value in place. To start fresh each time, `DELETE` that path in a TRANSFORM before the node.

**`steps[]` (`ApiRequestStep`):**

| Field                   | Type   | Required | Description                                                                                                                                                                             |
| ----------------------- | ------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                    | string | Yes      | `^[a-z][a-z0-9_]{0,63}$`, unique within the node                                                                                                                                        |
| `label`                 | string | Yes      | Human-readable step name                                                                                                                                                                |
| `method`                | string | Yes      | `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`                                                                                                                              |
| `url`                   | string | Yes      | Full URL; may contain `{{ }}` refs                                                                                                                                                      |
| `replay_target`         | object | Yes      | Always set; `{}` (top frame) for almost everything. `{ "frame": { "kind": "iframe", "url_pattern": "...", "ancestry_origins": [...] } }` only for a request fired from inside an iframe |
| `kind`                  | string | No       | `http` (default)                                                                                                                                                                        |
| `mode`                  | string | No       | `cors` (default) or `navigate` (api workflows only; bodyless `GET` with no custom `headers`). Sends top-level navigation headers and `SameSite=Lax` cookies, e.g. for silent OAuth/B2C redirects |
| `query`                 | object | No       | `{ name: value }`; value may be a literal, a `{{ }}` ref, or a string array (repeats the param). Max 40                                                                                 |
| `headers`               | object | No       | Same shape as `query`. Max 40. Never hand-write `Authorization`/`Cookie`; they come from the browser or a `{{ steps.* }}` ref                                                           |
| `body`                  | object | No       | See below. Omit for no body                                                                                                                                                             |
| `extract`               | array  | No       | See below. Later steps read values as `{{ steps.<id>.<name> }}`                                                                                                                         |
| `repeat`                | object | No       | Pagination; see below                                                                                                                                                                   |
| `expected_status`       | object | No       | `{ "range": "2xx" }` (default) or `{ "values": [200, 201] }`                                                                                                                            |
| `graphql_error_policy`  | string | No       | GraphQL only: `fail_on_any` (default)                                                                                                                                                   |
| `protocol_hint`         | string | No       | `rest`, `graphql`, or `other`. UI hint only                                                                                                                                             |
| `save_response_as_file` | object | No       | Store the response as a run file (PDF, HTML, XML, images, Office files and more); see below                                                                                             |

Other per-step fields (`mutation_severity`, `is_auth_refresh`, `response_type`, `retry`, `timeout_ms`, `max_response_bytes`) have method-derived defaults. Leave them out unless needed. A per-step `redirect_policy` overrides the node's. `retry` is not allowed on `POST`/`PATCH`; `retry.max_attempts` ≤ 5.

**Saving the response as a file.** `save_response_as_file` stores the target step's response as a run file. Supported types: `.pdf`, `.html`, `.htm`, `.xml`, `.json`, `.txt`, `.csv`, `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.tif`, `.tiff`, `.docx`, `.xls`, `.xlsx`, `.zip`.

```json
"save_response_as_file": {
  "file_name": "report-{{ context.inputs.report_id }}.pdf",
  "metadata": { "report_id": "{{ context.inputs.report_id }}" },
  "continue_on_empty_response": true
}
```

- `file_name` (required): ends in a supported extension, or in a `{{ context.* }}` template that resolves to a name with one (to name each file of a mixed-type loop from its content type). Letters, digits, spaces, `.`, `_`, `-` and `{{ context.* }}` templates; no `{{ steps.* }}`.
- `metadata` (optional): object stored with the file.
- `continue_on_empty_response` (optional): skip the upload instead of failing on an empty body (e.g. a 204).
- `convert_to` (optional, api workflows only): `"pdf"` renders an HTML response as a PDF and stores that. `file_name` must then end in `.pdf`. Only for HTML responses: when documents come in several types, branch on the content type and use it on the HTML branch only.

Files up to 100 MiB are accepted. Leave `max_response_bytes` out on this step; it defaults to that limit.

Target step only, and not with `extract`, `repeat`, `credentials: "omit"` or `redirect_policy: "manual"`. The step then publishes `status`, `saved` (`true` or `false`), `skip_reason` when nothing was saved, and `body`: `{ "saved_file": "<name>" }`, or `null` if skipped.

A non-2xx response never carries the file. To carry on when a document may be missing, list that code in `expected_status` (e.g. `{ "values": [200, 404] }`): the upload is then skipped with `skip_reason` `"non_2xx_status"` instead of failing the node. An empty body skipped by `continue_on_empty_response` reports `"empty_body"`. With `convert_to`, a response that is not HTML or is a login page fails the step, and a page that cannot be rendered (too large, too slow, blank without JavaScript, or showing a password field) is skipped with `"conversion_failed"`. The run loads the stylesheets, images, fonts and same-origin frames the page links to and includes them; `missing_files` counts those it could not load (0 when complete), so check it when a gap matters. JavaScript does not run, so content a script adds is missing and not counted: fetch that data in its own step instead. A sign-in page that asks only for a user name is not recognised: list the sign-in hosts in START `auth_expired_when.login_hosts`, which converting steps check too. Codes not listed still fail, and a 2xx that does not match the extension always fails: a `.pdf` without a `%PDF` header, an image or Office file without its byte signature, or an HTML page (usually an expired session's login page) saved under any extension other than `.html`/`.htm`. When downloading a list of documents, record skips per document in `field_json_map` (e.g. `"downloadError": steps.file.saved ? null : ("HTTP " & $string(steps.file.status) & " " & steps.file.skip_reason)`) rather than dropping them.

**`extract` entries** (unique `name` per step):

| `source`          | Shape                                       | Notes                                                                 |
| ----------------- | ------------------------------------------- | --------------------------------------------------------------------- |
| `response_body`   | `{ name, source, expression }`              | JSONata path into the parsed body (GraphQL: `data.*`)                 |
| `response_header` | `{ name, source, header }`                  | Header name to read                                                   |
| `response_text`   | `{ name, source, pattern, flags?, group? }` | JS regex over the raw text, for non-JSON responses. Returns one match |

Set `required: true` on every entry unless the value is genuinely optional. Without it, a missing value interpolates as empty and the failure surfaces downstream instead of at this step. For multiple matches, use JSONata `$match(...)` in `field_json_map` or a `response_body` expression.

**`body`** (one shape per `type`):

| `type`                 | Shape                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------ |
| `json`                 | `{ "type": "json", "value": <any JSON> }` — put `{{ }}` refs directly in JSON values |
| `form_urlencoded`      | `{ "type": "form_urlencoded", "value": { "field": "value" } }`                       |
| `text`                 | `{ "type": "text", "value": "raw string" }`                                          |
| `multipart` / `binary` | File uploads. Rare                                                                   |

**`repeat`** (pagination — one step, many requests):

| Field            | Description                                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------------ |
| `cursor.from`    | Reads the next cursor from each response. Same shapes as `extract`, without `required`                             |
| `cursor.into`    | `{ location: "url" \| "query" \| "header" \| "body", path }` — where the cursor goes in the next request           |
| `until`          | `{ type: "cursor_absent" }`, `{ type: "empty_collection", path }`, or `{ type: "response_predicate", expression }` |
| `accumulate`     | JSONata path collected from every page into one array, exposed as `steps.<id>.accumulated`                         |
| `max_iterations` | **Required.** Hard cap, max 100                                                                                    |

**Value flow and live helpers:** pass values between steps with an inline `{{ steps.<id>.<name> }}` ref in `url`, `query`, `headers`, or a `body` leaf. There is no bindings list. Refs must name a step in the same node. Keep refs to `steps.*` and `context.*` plain paths: operators like `&` or `$count(...)` over them are rejected at save. Built-in step template functions:

- `{{ $cookie("name") }}` — cookie value scoped to the step's target URL (e.g. double-submit CSRF header)
- `{{ $localStorage("key") }}` / `{{ $sessionStorage("key") }}` — live page storage in browser runs, or the vault entry's persisted `local_storage` / `session_storage` in `type: "api"` runs
- `{{ $domProperty("path") }}` — property on `window` (**browser workflows only**; rejected in `type: "api"`)
- `{{ $idempotencyKey() }}` — deterministic per-operation UUID for safe write retries (**API workflows only**; allowed only in step `url`, `query`, `headers`, or `body`)

**Browser vs API workflow execution:** in browser workflows with `credentials: "include"`, requests fire from the active page, so land on the target origin first (`START` or `NAVIGATE`). In `type: "api"` workflows, requests run browserless against the vault cookie jar (see **API Workflows** above; set `response_type: "json"` on JSON steps for default redirect-to-login detection).

### COMPONENT_CALL

Runs a reusable component (a group of nodes with a Start, an End and a declared interface) in its own scope. It is not a selector node and has no `run_if` or execution type.

```json
{
  "id": "uuid",
  "name": "Login",
  "action": "COMPONENT_CALL",
  "parameters": {
    "component": { "type": "local", "ref": "<component id>" },
    "input_mappings": { "USER": "USER", "query": "{{context.inputs.search_term}}" },
    "output_mappings": { "result_url": "context.search.url" }
  }
}
```

- `component.type`: `local` = definition in the workflow's `local_components`; `global` = workspace component listed in `component_imports` (`{ "id", "version" }`). `version` (global only) is a number or `"latest"`.
- `input_mappings`: input name to a literal or `{{…}}` expression. A bare `{{expr}}` keeps its type. `{}` when there are no inputs.
- `output_mappings`: output name to the caller context path. Default `context.outputs.<name>`.
- Isolation: the body starts with an empty scope and sees only its declared inputs. Inside, read an input as `{{context.component_inputs.<name>}}`; read a credential input as `{{$lookup(context.inputs, context.component_inputs.<name>).USER_NAME}}`. Return a value by writing `context.component_outputs.<name>` (Transform `SET`) and declaring it in the component's `output_schema`. Anything else the body writes is discarded when the call returns, so extracted data must be exported or the run result and later nodes will not see it.
- A credential input is marked `"x-cc-type": "credential"` in `input_schema` and takes a vault alias. A credential cannot be returned as an output.
- A component cannot call itself, directly or indirectly. Failures use `SERVER-E0007` with a `reason`.
- Error handling: `parameters.catches` (ordered) and `parameters.finally` (one). Catch: `{ errors: ["CODE"] | ["*"], recover?: boolean, component: {static ref}, input_mappings, output_mappings? }`. First match wins; `["*"]` must be alone and last; an empty `errors` is rejected. `recover: false` (default) runs the catch as soon as it matches; `true` lets recovery try first, then matches the final error. A target the call writes but a catch's `output_mappings` does not stays unset after that catch runs (allowed, but later nodes reading it get no value). Finally: `{ component, input_mappings, runOnCancel? }`, no outputs; runs on success, caught or uncaught error and timeout, at least once; it runs on cancel only with `runOnCancel: true` (a cancel then waits up to 60s for it; a second stop or `force=true` stops at once), otherwise a cancel stops the run immediately. Handler refs are static (no `{{…}}`).
- Handler inputs come only from `input_mappings`: `{{context.call_error.code|message|node_id|component_path}}` in a catch, `{{context.call_outcome.status}}` (`success`, `caught`, `uncaught`, `cancelled`, `timeout`) and `.error` in finally. Not readable inside component nodes, never in run results. A catch component ending on an `END` with `errored: true` re-raises (finally runs first). Unwinds innermost first; a handler failure does not trigger the same call's catch; a failing catch still runs the finally and carries the original error. Not catchable: `SERVER-*` codes, memory budget, stop requests, pending human decisions. A caught error is not a run failure.

```json
{
  "action": "COMPONENT_CALL",
  "parameters": {
    "component": { "type": "global", "ref": "portal-login", "version": 3 },
    "input_mappings": { "username": "{{context.inputs.username}}" },
    "output_mappings": { "session_token": "context.outputs.token" },
    "catches": [
      { "errors": ["INVALID_CREDENTIALS"], "recover": false, "component": { "type": "local", "ref": "report-bad-login" }, "input_mappings": { "code": "{{context.call_error.code}}" }, "output_mappings": { "session_token": "context.outputs.token" } },
      { "errors": ["*"], "recover": true, "component": { "type": "global", "ref": "reset-to-home" }, "input_mappings": {}, "output_mappings": { "session_token": "context.outputs.token" } }
    ],
    "finally": { "component": { "type": "global", "ref": "desktop-return-to-start" }, "input_mappings": { "outcome": "{{context.call_outcome.status}}" } }
  }
}
```
- Edit the interface with `PUT /workflow-components/{component_id}` (workspace components) or the workflow's `local_components` (local ones). Selecting nodes in the visualizer and choosing "Save as Component" builds the call, inputs and outputs for you. One node is enough. A selection that changes `context.inputs.<name>` works on a copy and returns it through an output that the call maps back onto `context.inputs.<name>`.

## Error Codes

These params take the **id of a workspace error code**: a lowercase UUID. They do not take a code name, a placeholder or a free-text message.

| Parameter                | Node actions                                                                                       |
| ------------------------ | -------------------------------------------------------------------------------------------------- |
| `selector_error_message` | `CLICK`, `INPUT_TEXT`, `INPUT_SELECT`, `EXTRACT_DATAMODEL`, `EXTRACT_NETWORK`, `SCREENSHOT`, `TFA` |
| `error_on_false_message` | `BOOL_CONDITION`                                                                                   |
| `error_message`          | `USER_INTERACTION`                                                                                 |

Create a code with `POST /error-codes`, body `{"error_code": "CLAIM_NOT_FOUND", "description": "Claim not found in the portal"}`. The call is find-or-create by name: when the name is taken, it returns the existing code with `"created": false`. `GET /error-codes` lists the workspace's codes; `workflow_id` narrows the list to one workflow's codes.

Put the returned `id` in the node param and save the workflow. Saving links the code to the workflow; any other value is rejected with a 400.

## Best Practices

1. **Use descriptive node names.** The maintenance agent uses them during recovery.
2. **Prefer STATIC execution** for speed and reliability. For Click and InputText, use `LLM_VISION` when a selector-driven interaction is not viable.
3. **Wait with the next node's `wait_time`**, not a Delay node (see DELAY for exceptions).
4. **Use variables** (`{{context.inputs.*}}`) instead of hardcoded values.
5. **XPath selectors should be semantic** — use @id, @name, @aria-label, @placeholder, not generated class names.
6. **For STATIC Click/InputText/InputSelect**, the selector must match exactly one element.
7. **Arrays append by default** in ExtractDatamodel. Use `overwriteArrayKeys` to replace.
8. **Loop bodies must edge back** to the loop node for iteration.
9. **For login flows**, use `clear_cookies_on_false` on the login-check BoolCondition to reset stale state.
10. **File downloads need a preceding Click** to trigger the download. The FileDownload node only captures. This does not apply when the trigger_print flag is set.
