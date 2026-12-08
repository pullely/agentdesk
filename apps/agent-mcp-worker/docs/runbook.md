# agent-mcp-worker — runbook

- **A client gets 401:** its key was revoked (MCP tab or the org's connected clients), or it sends something other than `Bearer adk_…`.
- **agent_list is empty:** the person who created the key lost access to the agent (role or project membership); re-create the key as someone who has it.
- **"not connected to that Slack workspace":** the org has no active installation for the channel's team (shared app or the agent's own app).
- **A post never appears:** it is waiting for approval on the agent's MCP tab (Ask first), or the channel is outside the agent's bindings and inbox.
- **A job tool says "does not allow jobs.write over MCP":** the agent's MCP tab has Change jobs set to Off. `job_secret_set` asks first whatever the setting, unless it is Off.
- **A job request is refused before any card:** bots-worker refused it (an invalid schedule or action, the plan's minimum interval or job count); the client got the reason. A 412 on Approve means the job changed after the request was described: ask again.
- **A job_secret_set approval was never decided:** its value stays sealed in the vault (a `tool_key` row) until someone approves or denies it.
