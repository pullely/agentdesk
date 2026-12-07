-- 410_agent_store_shares: sharing one agent's store with another agent of
-- the same org (DS-7).
--
-- Context: agents
-- Epic: agentdesk-agent-datastore (DS3, design §7) — a store is shared with
--       a named agent, read or write, never with "all agents"; no row is
--       no share. A grantee never deletes the store or shares it on.
--       Shares go when either agent is archived or the store is deleted
--       (packages/db: archiveProject, the store delete route).

CREATE TABLE IF NOT EXISTS agent_store_shares (
  org_id              TEXT NOT NULL,
  owner_project_id    TEXT NOT NULL,
  store               TEXT NOT NULL,
  grantee_project_id  TEXT NOT NULL,
  access              TEXT NOT NULL CHECK (access IN ('read', 'write')),
  created_by          TEXT,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (owner_project_id, store, grantee_project_id),
  CHECK (owner_project_id <> grantee_project_id)
);
CREATE INDEX IF NOT EXISTS idx_agent_store_shares_grantee ON agent_store_shares (org_id, grantee_project_id);
