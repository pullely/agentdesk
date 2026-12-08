-- 460_relay_job_events: a job's relay action wakes a waiting MCP session (JB-10).
--
-- Context: agents
-- Epic: agentdesk-agent-jobs (JB3, design §3.2) — a job whose action is
--       `relay` inserts one event of kind `job` into agent_relay_events for
--       that relay, with {job, fire, labels, events, text}; a session blocked
--       in `wait` returns with it.
--
-- agent_relay_events is rebuilt to allow kind 'job'; every row keeps its seq
-- and collapse_key, so cursors still hold.

CREATE TABLE agent_relay_events_new (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  relay_id     TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('reply', 'answer', 'control', 'reminder', 'expired', 'store', 'job')),
  slack_user   TEXT,
  text         TEXT,
  prompt_id    TEXT,
  ts           TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  collapse_key TEXT
);
INSERT INTO agent_relay_events_new (seq, relay_id, kind, slack_user, text, prompt_id, ts, created_at, collapse_key)
  SELECT seq, relay_id, kind, slack_user, text, prompt_id, ts, created_at, collapse_key FROM agent_relay_events;
DROP TABLE agent_relay_events;
ALTER TABLE agent_relay_events_new RENAME TO agent_relay_events;
CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_relay_events_ts ON agent_relay_events (relay_id, kind, ts);
CREATE INDEX IF NOT EXISTS idx_agent_relay_events_collapse ON agent_relay_events (relay_id, collapse_key) WHERE collapse_key IS NOT NULL;
