# CloudCruise

Connects Claude Code to your CloudCruise account through the CloudCruise MCP server at https://mcp.cloudcruise.com/mcp.

It adds seven tools: `whoami` shows your account and workspaces; `search` finds CloudCruise API operations, such as listing workflows or reading a run's results and errors, and `call_read` and `call_write` run them; `run` and `observe` start a workflow run and follow it to its result; `build` works with the CloudCruise builder agent, which builds and edits a workflow in a live browser.

To sign in, run `/mcp`, pick cloudcruise and authenticate; a browser opens where you sign in to CloudCruise and approve the connection. You need a CloudCruise account.

Setup for other clients (Codex, claude.ai, ChatGPT) and what each tool takes and returns: https://docs.cloudcruise.com/sdk/mcp/overview.

Source and issues: https://github.com/CloudCruise/cloudcruise-cli.
