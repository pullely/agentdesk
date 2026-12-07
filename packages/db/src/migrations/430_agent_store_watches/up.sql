-- 430_agent_store_watches: a relay watching a store (DS-10).
--
-- Context: agents
-- Epic: agentdesk-agent-datastore (DS4, design §10) — a relay may watch up
--       to 5 stores (its agent's own, or one shared with it). After a write
--       commits, the store's AgentStore writes one `store` event per
--       watching relay into agent_relay_events: {store, key, op, version,
--       by}, never the value. A client's own writes do not wake its own
--       watches. Quick changes to one key collapse into the latest event
--       not yet handed out (collapse_key). A watch ends with its relay, or
--       after 7 days.
--
-- agent_relay_events is rebuilt to allow kind 'store' and to add
-- collapse_key; every row keeps its seq, so cursors still hold.

CREATE TABLE IF NOT EXISTS agent_store_watches (
  id               TEXT PRIMARY KEY,
  org_id           TEXT NOT NULL,
  client_id        TEXT NOT NULL,
  relay_id         TEXT NOT NULL,
  owner_project_id TEXT NOT NULL,
  store            TEXT NOT NULL CHECK (length(store) BETWEEN 1 AND 40),
  prefix           TEXT CHECK (prefix IS NULL OR length(prefix) <= 256),
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_store_watches_store ON agent_store_watches (owner_project_id, store);
CREATE INDEX IF NOT EXISTS idx_agent_store_watches_relay ON agent_store_watches (relay_id);

CREATE TABLE agent_relay_events_new (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  relay_id     TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('reply', 'answer', 'control', 'reminder', 'expired', 'store')),
  slack_user   TEXT,
  text         TEXT,
  prompt_id    TEXT,
  ts           TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  collapse_key TEXT
);
INSERT INTO agent_relay_events_new (seq, relay_id, kind, slack_user, text, prompt_id, ts, created_at)
  SELECT seq, relay_id, kind, slack_user, text, prompt_id, ts, created_at FROM agent_relay_events;
DROP TABLE agent_relay_events;
ALTER TABLE agent_relay_events_new RENAME TO agent_relay_events;
CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_relay_events_ts ON agent_relay_events (relay_id, kind, ts);
CREATE INDEX IF NOT EXISTS idx_agent_relay_events_collapse ON agent_relay_events (relay_id, collapse_key) WHERE collapse_key IS NOT NULL;
