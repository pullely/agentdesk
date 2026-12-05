-- 290_agent_prompts: questions with buttons, and who gets the click (AD-42, design §7c).
--
-- Context: agents
-- Epic: agentdesk-agent-bots (AD7) — a prompt is a question with 2–5 buttons
--       posted as an agent. A click answers it once (open → answered in one
--       statement), by someone allowed, before it expires. The answer goes to
--       whoever asked: asked_by 'turn:<thread>' (the agent's thread gets a
--       turn) or 'mcp:<client id>' (only that MCP connection can read it).

CREATE TABLE IF NOT EXISTS agent_prompts (
  id                 TEXT PRIMARY KEY,
  org_id             TEXT NOT NULL,
  project_id         TEXT NOT NULL,
  team_id            TEXT NOT NULL,
  channel_id         TEXT NOT NULL,
  thread_ts          TEXT,
  message_ts         TEXT,
  question           TEXT NOT NULL,
  options_json       TEXT NOT NULL,
  allowed_users_json TEXT NOT NULL DEFAULT '[]',
  asked_by           TEXT NOT NULL,
  runs               TEXT NOT NULL DEFAULT 'published' CHECK (runs IN ('draft', 'published')),
  status             TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'cancelled')),
  answer_index       INTEGER,
  answer_label       TEXT,
  answer_value       TEXT,
  answered_by        TEXT,
  answered_at        TEXT,
  expires_at         TEXT NOT NULL,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_prompts_asker ON agent_prompts (org_id, asked_by, answered_at DESC);
