-- 440_agent_jobs: an agent's jobs, their secrets, fires and inbound webhooks (JB-3).
--
-- Context: agents
-- Epic: agentdesk-agent-jobs — a job is triggers plus one action. D1 owns the
--       definition (spec, spec_version) and the history; the agent's AgentJobs
--       Durable Object (jobs-worker) owns timing, slots, debounce windows and
--       leases. Every change goes here first, then to the DO with the new
--       spec_version. next_at, last_fire_at and last_outcome are copied back
--       by the DO for display, and the minute sweeper reads next_at to find a
--       DO whose alarm looks lost. A job is soft-deleted (deleted_at).

CREATE TABLE IF NOT EXISTS agent_jobs (
  id            TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL,
  project_id    TEXT NOT NULL,
  name          TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  description   TEXT CHECK (description IS NULL OR length(description) <= 500),
  enabled       INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  tz            TEXT NOT NULL DEFAULT 'UTC',
  spec          TEXT NOT NULL,
  spec_version  INTEGER NOT NULL DEFAULT 1,
  -- Flags the event doors read so agents without such jobs cost nothing (JB-9).
  has_prompt    INTEGER NOT NULL DEFAULT 0,
  has_store     INTEGER NOT NULL DEFAULT 0,
  next_at       TEXT,
  last_fire_at  TEXT,
  last_outcome  TEXT,
  paused_reason TEXT,
  created_by    TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_by    TEXT NOT NULL,
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at    TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_jobs_name ON agent_jobs (project_id, name) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_agent_jobs_org ON agent_jobs (org_id, project_id);
CREATE INDEX IF NOT EXISTS idx_agent_jobs_due ON agent_jobs (next_at) WHERE enabled = 1 AND deleted_at IS NULL;

-- Write-only: the value is in the vault (vault_secrets); this row names it.
CREATE TABLE IF NOT EXISTS agent_job_secrets (
  job_id    TEXT NOT NULL,
  name      TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  vault_ref TEXT NOT NULL,
  set_by    TEXT NOT NULL,
  set_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (job_id, name)
);

-- One row per fire; 30 days, or the newest 1,000 per job.
CREATE TABLE IF NOT EXISTS agent_job_fires (
  id               TEXT PRIMARY KEY,
  org_id           TEXT NOT NULL,
  project_id       TEXT NOT NULL,
  job_id           TEXT NOT NULL,
  reason           TEXT NOT NULL CHECK (reason IN ('cron', 'once', 'prompt', 'store', 'webhook', 'manual', 'catch_up')),
  slot             TEXT NOT NULL,
  labels           TEXT NOT NULL DEFAULT '[]',
  events           TEXT NOT NULL DEFAULT '[]',
  dry_run          INTEGER NOT NULL DEFAULT 0,
  outcome          TEXT NOT NULL CHECK (outcome IN ('running', 'succeeded', 'failed', 'timed_out', 'skipped_overlap', 'skipped_quota', 'skipped_paused', 'dry_run', 'relay_closed', 'denied')),
  attempt          INTEGER NOT NULL DEFAULT 1,
  started_at       TEXT NOT NULL,
  ended_at         TEXT,
  http_status      INTEGER,
  duration_ms      INTEGER,
  response_excerpt TEXT,
  captured         TEXT,
  run_id           TEXT,
  error            TEXT,
  by               TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_job_fires_job ON agent_job_fires (job_id, started_at);
CREATE INDEX IF NOT EXISTS idx_agent_job_fires_org ON agent_job_fires (org_id, started_at);

CREATE TABLE IF NOT EXISTS agent_job_webhooks (
  trigger_id       TEXT PRIMARY KEY,
  job_id           TEXT NOT NULL,
  secret_vault_ref TEXT NOT NULL,
  previous_ref     TEXT,
  rotated_at       TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_job_webhooks_job ON agent_job_webhooks (job_id);
