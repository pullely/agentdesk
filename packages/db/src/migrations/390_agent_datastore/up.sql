-- 390_agent_datastore: the catalog of an agent's datastore (DS-3).
--
-- Context: agents
-- Epic: agentdesk-agent-datastore — every agent gets named stores of JSON
--       items. The items live in the agent's AgentStore Durable Object
--       (agent-runtime-worker); D1 holds only the catalog: which stores exist,
--       their description, and a usage summary the DO's alarm writes back at
--       most once a minute (a display summary, never used to enforce a limit).
--       A store is soft-deleted (deleted_at) while the DO clears its items,
--       then the row is removed. Shares (410), schemas (420) and watches (430)
--       join later.

CREATE TABLE IF NOT EXISTS agent_stores (
  org_id          TEXT NOT NULL,
  project_id      TEXT NOT NULL,
  name            TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  description     TEXT CHECK (description IS NULL OR length(description) <= 500),
  item_count      INTEGER NOT NULL DEFAULT 0,
  bytes           INTEGER NOT NULL DEFAULT 0,
  usage_synced_at TEXT,
  created_by      TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at      TEXT,
  PRIMARY KEY (project_id, name)
);
CREATE INDEX IF NOT EXISTS idx_agent_stores_org ON agent_stores (org_id, project_id);
