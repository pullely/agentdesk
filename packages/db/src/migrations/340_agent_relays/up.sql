-- 340_agent_relays: a Claude session's line to Slack (SR-5).
--
-- Context: agents
-- Epic: agentdesk-slack-relay (SR2) — a relay is one MCP client's thread as
--       an agent in one channel. People's replies in it, and clicks on its
--       questions, are relay events, read in order by `wait`. A relay agent is
--       bound with trigger 'relay': present in the channel, never answering by
--       itself. slack_bindings is rebuilt to allow it (SQLite cannot change a
--       CHECK in place).

CREATE TABLE IF NOT EXISTS agent_relays (
  id              TEXT PRIMARY KEY,
  org_id          TEXT NOT NULL,
  project_id      TEXT NOT NULL,
  client_id       TEXT NOT NULL,
  team_id         TEXT NOT NULL,
  channel_id      TEXT NOT NULL,
  thread_ts       TEXT NOT NULL,
  title           TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paused', 'stopped', 'ended')),
  status_line     TEXT,
  wait_started_at TEXT,
  handover_at     TEXT,
  last_wait_at    TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_event_at   TEXT,
  ended_at        TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_relays_thread ON agent_relays (team_id, channel_id, thread_ts);
CREATE INDEX IF NOT EXISTS idx_agent_relays_client ON agent_relays (client_id, status);

CREATE TABLE IF NOT EXISTS agent_relay_events (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  relay_id   TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('reply', 'answer', 'control', 'reminder', 'expired')),
  slack_user TEXT,
  text       TEXT,
  prompt_id  TEXT,
  ts         TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
-- A reply that is also a mention arrives twice: kept once.
CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_relay_events_ts ON agent_relay_events (relay_id, kind, ts);

CREATE TABLE slack_bindings_new (
  id           TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6)))),
  org_id       TEXT NOT NULL,
  team_id      TEXT NOT NULL,
  channel_id   TEXT NOT NULL DEFAULT '',
  project_id   TEXT NOT NULL,
  env          TEXT NOT NULL DEFAULT 'prod' CHECK (env IN ('stage', 'prod')),
  trigger      TEXT NOT NULL DEFAULT 'mention' CHECK (trigger IN ('mention', 'all', 'command', 'dm', 'relay')),
  command_slug TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  runs         TEXT NOT NULL DEFAULT 'published' CHECK (runs IN ('draft', 'published'))
);
INSERT INTO slack_bindings_new (id, org_id, team_id, channel_id, project_id, env, trigger, command_slug, created_at, runs)
  SELECT id, org_id, team_id, channel_id, project_id, env, trigger, command_slug, created_at, runs FROM slack_bindings;
DROP TABLE slack_bindings;
ALTER TABLE slack_bindings_new RENAME TO slack_bindings;
-- Channels and DMs keep one answering agent each; commands are unique by
-- name; relay agents never answer, so any number share a channel.
CREATE UNIQUE INDEX IF NOT EXISTS uq_slack_bindings_route ON slack_bindings (team_id, channel_id, trigger) WHERE trigger NOT IN ('command', 'relay');
CREATE UNIQUE INDEX IF NOT EXISTS uq_slack_bindings_command ON slack_bindings (team_id, command_slug) WHERE command_slug IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_slack_bindings_project ON slack_bindings (org_id, project_id);
