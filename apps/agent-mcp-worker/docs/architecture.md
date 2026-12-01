# agent-mcp-worker — architecture

- **Auth:** `Authorization: Bearer adk_…` → sha256 → an active `agent_mcp_clients` row. Only the hash and a 10-character prefix are stored; the key is shown once. A 401 names the protected-resource metadata URL for OAuth clients.
- **Access, every request:** the client's agents (granted, or all the org's when `all_agents`) are kept only where its person still has `bot.config.write` on that agent — never frozen into the key.
- **Capabilities:** per agent, `slack.read` / `slack.post` / `agent.ask` / `tools.use` are Off, Allow or Ask first (defaults: allow, ask first, allow, allow). A tool is listed when one granted agent allows it.
- **Boundary:** reads use `agent_inbox` (metadata the gateway writes for mentions, DMs and watched channels; no text) and the agent's bindings; `thread_read` fetches text with the agent's own token only for a thread in its inbox, marked untrusted. Writes go only to those channels, as the agent (its own app's token, else the shared app with its name and icon), with a "via <client> (MCP)" line.
- **Ask first:** a write becomes an `agent_mcp_approvals` row; the person who connected the client approves it on the MCP tab, which claims it once and runs it; the client polls `approval_status`.
- **Runs:** every tool call is an `agent_runs` row (`source = api`, `model = mcp:<client>`, `mcp_client_id`) with one step and its policy decision.
