-- 350_agent_relay_cursor: what wait has already handed out, per relay (SR-6).
--
-- Context: agents
-- Epic: agentdesk-slack-relay (SR2) — wait with no cursor returns what the
--       connection has not been given yet, so a resumed or new session picks
--       up where the last one stopped.

ALTER TABLE agent_relays ADD COLUMN delivered_seq INTEGER NOT NULL DEFAULT 0;
