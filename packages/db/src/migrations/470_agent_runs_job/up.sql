-- 470_agent_runs_job: an agent run started by a job (JB-11).
--
-- Context: agents
-- Epic: agentdesk-agent-jobs (JB4, design §7) — a job whose action is
--       `agent` runs the agent's published config unattended. Its run is
--       recorded in agent_runs with source 'job' and the fire that started
--       it (job_fire_id); a run stopped at the job's max_minutes ends
--       'timed_out'.
--
-- agent_runs is rebuilt to widen the source and status checks and add
-- job_fire_id; every row keeps its id and columns, mcp_client_id included.

CREATE TABLE agent_runs_new (
  id                 TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  org_id             TEXT NOT NULL,
  project_id         TEXT NOT NULL,
  config_version_id  TEXT,
  env                TEXT NOT NULL DEFAULT 'prod',
  source             TEXT NOT NULL DEFAULT 'slack' CHECK (source IN ('slack', 'playground', 'api', 'job')),
  team_id            TEXT,
  channel_id         TEXT,
  thread_ts          TEXT,
  slack_user_id      TEXT,
  model              TEXT,
  status             TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed', 'suspended', 'timed_out')),
  tokens_in          INTEGER NOT NULL DEFAULT 0,
  tokens_out         INTEGER NOT NULL DEFAULT 0,
  cost_micros        INTEGER NOT NULL DEFAULT 0,
  latency_ms         INTEGER,
  error              TEXT,
  started_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  finished_at        TEXT,
  mcp_client_id      TEXT,
  job_fire_id        TEXT
);
INSERT INTO agent_runs_new (id, org_id, project_id, config_version_id, env, source, team_id, channel_id, thread_ts, slack_user_id, model, status, tokens_in, tokens_out, cost_micros, latency_ms, error, started_at, finished_at, mcp_client_id)
  SELECT id, org_id, project_id, config_version_id, env, source, team_id, channel_id, thread_ts, slack_user_id, model, status, tokens_in, tokens_out, cost_micros, latency_ms, error, started_at, finished_at, mcp_client_id FROM agent_runs;
DROP TABLE agent_runs;
ALTER TABLE agent_runs_new RENAME TO agent_runs;
CREATE INDEX IF NOT EXISTS idx_agent_runs_project ON agent_runs (org_id, project_id, started_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_org ON agent_runs (org_id, started_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_fire ON agent_runs (job_fire_id) WHERE job_fire_id IS NOT NULL;
