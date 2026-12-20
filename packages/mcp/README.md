# @cloudcruise/mcp

The CloudCruise remote MCP server. It ships as a container image, not an npm package.

Stateless streamable HTTP: every request builds a fresh server, so any replica can answer any request. The server forwards the caller's bearer token to the CloudCruise API through `@cloudcruise/strata` and does not validate it; the API authorizes every call.

## Endpoints

| Path | |
|---|---|
| `POST /mcp` | Full Strata MCP (`whoami`, `search`, `call_read`, `call_write`, `run`, `observe`, `build`). Without `Authorization: Bearer …` it answers `401` with `WWW-Authenticate: Bearer resource_metadata="…", scope="openid email offline_access"`. |
| `POST /openai/mcp` | Direct 10-tool MCP for the OpenAI plugin directory (`whoami`, `list_workflows`, `get_workflow`, `run`, `observe`, `stop_run`, `list_runs`, `get_run`, `build`, `list_vault_entries`), without generic `search`/`call_*` executors (OpenAI Plugin Guidelines §6.2(b)). |
| `GET`, `DELETE /mcp`, `/openai/mcp` | `405` |
| `GET /.well-known/oauth-protected-resource[/mcp]` | Protected-resource metadata for `/mcp`: `resource` is `${MCP_PUBLIC_URL}/mcp`, the issuer is the only authorization server, `scopes_supported` is `openid email offline_access`. |
| `GET /.well-known/oauth-protected-resource/openai/mcp` | Protected-resource metadata for `/openai/mcp`: `resource` is `${MCP_PUBLIC_URL}/openai/mcp`, same issuer and scopes. |
| `GET /healthz` | `200`, no auth |

## Tools

One file per tool in `src/tools/`; `common.ts` holds what more than one tool uses, including `workspaceIdInput`, the `workspace_id` field: required by `run` and `build`, optional on `call_read` and `call_write`.

- `search`: finds the API operations tagged for MCP that match a plain-language query, up to 5 by default, each with its name, summary, description, hints, `needs_workspace_id`, input schema, and `tool`: `call_read` for an operation whose `readOnlyHint` is true, else `call_write`. The tool description lists the spec's tags as areas.
- `call_read` and `call_write`: run one of those operations with the caller's token: path and query parameters at the top level of `arguments`, the request body under `body`. An operation whose spec entry has `x-strata-scope: user` (e.g. `workspaces.list_mine`) needs no workspace and goes without `x-workspace-id`, even when `workspace_id` is passed. Any other operation needs `workspace_id`, sent as `x-workspace-id`; without it, the tool sends nothing and names `workspaces.list_mine` and `whoami`. A non-UUID `workspace_id` is an input error and nothing is sent; a workspace the user can't reach gets the API's 404. `call_read` refuses, without sending, an operation that isn't read-only, and `call_write` one that is; each error names the other tool. Two tools rather than one, because directory reviews reject a single tool that both reads and writes, and so a client can allow reads alone. Returns the API's data as JSON. A 401 for an invalid, expired or missing token asks the user to reconnect; other API errors pass the API's message through.
- `whoami`: the signed-in user and the workspaces they belong to, from `GET /users/me` and `GET /me/workspaces`.
- `run`: starts a workflow run (`POST /run`) with its inputs in the given workspace and returns a handle, `v1:run:<workspace_id>:<session_id>`, fixed for the run's life.
- `observe`: follows a run by its handle. Without `after` it returns the run's state at once; with the `after` cursor from its last result it reads `GET /run/{id}` (backing off 1, 2, 5, then every 10 s) until the run changes or the wait ends, then says what changed. A rise in `session_retries` counts as a change, so a requeue between calls is never missed. The run is done once `finalized_at` is set. The wait cap depends on the client: 50 s for Claude Code, 200 s for Claude, 45 s for others. The server keeps no state, so any instance answers any call.
- `build`: sends a message to the CloudCruise builder agent, starting a builder conversation or continuing one, or answers the builder's question. With `action: "interrupt"` it stops the running turn (`POST /workflow-builder/agent/{id}/interrupt`); with `action: "end"` it closes the conversation and its browser (`DELETE /workflow-builder/agent/{id}`). Neither follows a cleared conversation to its successor: each names the successor and changes nothing. The builder works in a live browser and edits the workflow. Returns the conversation id and a handle that `observe` follows; `observe` returns the workflow id once the builder has saved the workflow. A new conversation takes `credential` (`permissioned_user_id` and `domain` of a vault entry), sent as the start's `permissionedUserId` and `authUrl`, so the builder signs in with that vault login; without one, `statusMessage` says so. The description and messages name the vault list each endpoint serves: `call_read` with `vault.list_summaries` on `/mcp`, `list_vault_entries` on `/openai/mcp`.
- `run`, `build` and `observe` return `links`: dashboard URLs for the ids they name (`builder` for a conversation, `workflow`, `run` as `/runs?sessionId=`, and `vault` when the builder asks for a login). A secret field's `next` names the builder page, where the user enters it.
- `run` and `observe` carry `_meta["anthropic/alwaysLoad"]`, so Claude Code doesn't defer them behind tool search.

## Configuration

| Variable | |
|---|---|
| `PORT` | Listen port, default `8080` |
| `CLOUDCRUISE_API_BASE_URL` | e.g. `https://api.cloudcruise.com` |
| `CLOUDCRUISE_OAUTH_ISSUER` | Supabase Auth issuer, e.g. `https://<project>.supabase.co/auth/v1` |
| `MCP_PUBLIC_URL` | Public origin, e.g. `https://mcp.example.com`. Requests to `/mcp` must carry this host. |
| `CLOUDCRUISE_APP_URL` | Optional dashboard origin that results link to, e.g. `http://localhost:3000`. Without it, the server derives it from the API host (`api.<domain>` → `app.<domain>`, `<env>-api.<domain>` → `<env>.<domain>`); for any other host, results carry no links. |

The first three URLs are required, with no trailing slash. The server exits at startup if one is missing.

## Run locally

```bash
npm run build
PORT=8080 \
CLOUDCRUISE_API_BASE_URL=https://api.cloudcruise.com \
CLOUDCRUISE_OAUTH_ISSUER=https://<project>.supabase.co/auth/v1 \
MCP_PUBLIC_URL=http://localhost:8080 \
npm start -w @cloudcruise/mcp
```

## Test

```bash
npm test                                   # whole repo, including this package
npm run conformance -w @cloudcruise/mcp    # official MCP conformance suite, 2025-11-25 and 2026-07-28
```

The conformance runner cannot send an `Authorization` header, so `test/conformance/run.ts` puts a local proxy in front of the server that adds one. Scenarios that need the SDK's fixture tools, or prompts and resources this server doesn't offer, are listed with reasons in `test/conformance/baseline-<revision>.yml`. Everything else must pass, and the runner rejects baseline entries that pass.
