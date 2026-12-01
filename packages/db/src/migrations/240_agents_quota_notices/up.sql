-- 240_agents_quota_notices: one "over your plan" notice per person per month (AD-19).
--
-- Context: agents
-- Epic: agentdesk-agent-bots (AD3) — the Slack gateway refuses a turn when
--       the org is past its monthly agent runs or Workers AI tokens, and
--       tells the person who asked — once a month, not on every message.

CREATE TABLE IF NOT EXISTS agents_quota_notices (
  org_id         TEXT NOT NULL,
  period         TEXT NOT NULL,   -- YYYY-MM (UTC)
  slack_user_id  TEXT NOT NULL,
  limit_key      TEXT NOT NULL,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (org_id, period, slack_user_id)
);
-- (The monthly usage sum reads agent_runs through idx_agent_runs_org.)
