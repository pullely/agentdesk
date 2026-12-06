-- 320_mcp_approval_cards: where an MCP approval's card was posted (SR-3).
--
-- Context: agents
-- Epic: agentdesk-slack-relay (SR1) — every approval an MCP connection asks
--       for is also a card in the org's management channel; the card is
--       edited to the outcome however the approval is decided.

ALTER TABLE agent_mcp_approvals ADD COLUMN card_channel_id TEXT;
ALTER TABLE agent_mcp_approvals ADD COLUMN card_ts TEXT;
ALTER TABLE agent_mcp_approvals ADD COLUMN decided_via TEXT;
