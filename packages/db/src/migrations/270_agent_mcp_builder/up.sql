-- 270_agent_mcp_builder: building agents over MCP (AD-38, design §7b).
--
-- Context: agents
-- Epic: agentdesk-agent-bots (AD6) — an MCP connection may also create
--       agents and edit their drafts for the person who connected it, when
--       that person ticked the builder permission on the consent screen.
--       A draft edited that way says so until it is edited in the console.

ALTER TABLE agent_mcp_clients ADD COLUMN builder INTEGER NOT NULL DEFAULT 0;

-- "mcp:<client name>" while the draft's last edit came over MCP; NULL otherwise.
ALTER TABLE bots_config_versions ADD COLUMN edited_via TEXT;
