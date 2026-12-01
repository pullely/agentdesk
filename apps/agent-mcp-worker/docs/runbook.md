# agent-mcp-worker — runbook

- **A client gets 401:** its key was revoked (MCP tab or the org's connected clients), or it sends something other than `Bearer adk_…`.
- **agent_list is empty:** the person who created the key lost access to the agent (role or project membership); re-create the key as someone who has it.
- **"not connected to that Slack workspace":** the org has no active installation for the channel's team (shared app or the agent's own app).
- **A post never appears:** it is waiting for approval on the agent's MCP tab (Ask first), or the channel is outside the agent's bindings and inbox.
