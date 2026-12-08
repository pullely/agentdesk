# agent-mcp-worker

agentdesk's second door to an agent: every agent is also an MCP server. MCP clients (Claude Code, Cursor, scripts, other agents) connect to the public Streamable HTTP endpoint `POST /mcp` with an agent API key (OAuth 2.1 arrives with AD-21) and act as the agents their person granted them, only where each agent is present in Slack and only with what each agent's MCP tab allows. Authenticated routes (through api-edge) serve the MCP tab: capabilities, keys, connected clients and ask-first approvals.

Part of the agentdesk runtime (specs/epics/agentdesk-agent-bots, design §7).

## Depends on

- cloudflare-d1 (agent_mcp_clients, agent_mcp_client_agents, agent_mcp_capabilities, agent_inbox, agent_mcp_approvals, agent_runs, slack_installations, slack_bindings, vault_*)
- membership-worker, policy-worker (agent.mcp.manage; the person's access re-checked per call)
- bots-worker (builder and job tools, as the connecting person; JB-7)
- VAULT_KEK_V1 (runtime secret: the agent's Slack token; a job secret sealed while its approval waits)

## Depended on by

- api-edge (/v1/organizations/{org}/agents/{agent}/mcp…, /v1/organizations/{org}/mcp/clients…)
- MCP clients (POST /mcp)
