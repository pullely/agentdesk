-- 300_agent_mcp_builder_calls: a per-connection limit on building agents (AD-45).
--
-- Context: agents
-- Epic: agentdesk-agent-bots (AD6) — every builder call that changes or runs
--       something (create, draft edits, playground, tool and channel
--       requests) is counted per MCP connection, so a runaway client cannot
--       flood bots-worker, the playground's model or the approval list.

CREATE TABLE IF NOT EXISTS agent_mcp_builder_calls (
  client_id  TEXT NOT NULL,
  tool       TEXT NOT NULL,
  at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_mcp_builder_calls ON agent_mcp_builder_calls (client_id, at);
