-- 210_agents_binding_runs: a channel runs an agent's draft or its published
-- version (AD-14).
--
-- Context: agents
-- Epic: agentdesk-agent-bots (AD-13 re-plan) — agents replace projects and
--       environments in the product. A binding no longer names an
--       environment (stage/prod); it says which version the channel runs.
--       `env` stays for compatibility and is written alongside `runs`
--       (draft ↔ stage, published ↔ prod) until it is dropped.

ALTER TABLE slack_bindings ADD COLUMN runs TEXT NOT NULL DEFAULT 'published' CHECK (runs IN ('draft', 'published'));

UPDATE slack_bindings SET runs = CASE env WHEN 'stage' THEN 'draft' ELSE 'published' END;
