-- 400_mcp_store_capabilities: two more MCP capabilities, store.read and
-- store.write (DS-5).
--
-- Context: agents
-- Epic: agentdesk-agent-datastore (DS2) — MCP clients read and write an
--       agent's datastore under their own capabilities. No row is still the
--       default (store.read allow, store.write approve; set in code). SQLite
--       cannot change a CHECK in place, so the table is rebuilt and every
--       existing row is copied.

CREATE TABLE agent_mcp_capabilities_new (
  org_id      TEXT NOT NULL,
  project_id  TEXT NOT NULL,
  capability  TEXT NOT NULL CHECK (capability IN ('slack.read', 'slack.post', 'agent.ask', 'tools.use', 'store.read', 'store.write')),
  mode        TEXT NOT NULL CHECK (mode IN ('off', 'allow', 'approve')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (project_id, capability)
);
INSERT INTO agent_mcp_capabilities_new (org_id, project_id, capability, mode, updated_at)
  SELECT org_id, project_id, capability, mode, updated_at FROM agent_mcp_capabilities;
DROP TABLE agent_mcp_capabilities;
ALTER TABLE agent_mcp_capabilities_new RENAME TO agent_mcp_capabilities;
