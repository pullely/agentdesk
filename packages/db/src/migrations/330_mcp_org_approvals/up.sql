-- 330_mcp_org_approvals: approvals that belong to the org, not an agent, and
-- connections that may create agents without asking (SR-4).
--
-- Context: agents
-- Epic: agentdesk-slack-relay (SR1) — creating an agent over MCP asks first
--       unless the connection was granted "create without asking". A creation
--       has no agent yet, so agent_mcp_approvals.project_id becomes nullable:
--       the table is rebuilt (SQLite cannot drop NOT NULL in place).

CREATE TABLE agent_mcp_approvals_new (
  id              TEXT PRIMARY KEY,
  org_id          TEXT NOT NULL,
  project_id      TEXT,
  client_id       TEXT NOT NULL,
  tool            TEXT NOT NULL,
  input_json      TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  result_json     TEXT,
  requested_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  decided_by      TEXT,
  decided_at      TEXT,
  card_channel_id TEXT,
  card_ts         TEXT,
  decided_via     TEXT
);
INSERT INTO agent_mcp_approvals_new (id, org_id, project_id, client_id, tool, input_json, status, result_json, requested_at, decided_by, decided_at, card_channel_id, card_ts, decided_via)
  SELECT id, org_id, project_id, client_id, tool, input_json, status, result_json, requested_at, decided_by, decided_at, card_channel_id, card_ts, decided_via FROM agent_mcp_approvals;
DROP TABLE agent_mcp_approvals;
ALTER TABLE agent_mcp_approvals_new RENAME TO agent_mcp_approvals;
CREATE INDEX IF NOT EXISTS idx_agent_mcp_approvals_pending ON agent_mcp_approvals (org_id, project_id, status);

ALTER TABLE agent_mcp_clients ADD COLUMN create_freely INTEGER NOT NULL DEFAULT 0;
