-- 360_agent_prompt_care: reminders and expiry for questions asked over MCP (SR-7).
--
-- Context: agents
-- Epic: agentdesk-slack-relay (SR3) — a question left open gets one reminder
--       DM; a relay question that expires becomes an 'expired' event once.

ALTER TABLE agent_prompts ADD COLUMN reminded_at TEXT;
ALTER TABLE agent_prompts ADD COLUMN expiry_noted_at TEXT;
