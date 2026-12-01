-- 250_agent_mcp: every agent is also an MCP server (AD-20, design §7).
--
-- Context: agents
-- Epic: agentdesk-agent-bots (AD5) — a client connected over MCP acts as the
--       agents its person granted it: a connection belongs to the person who
--       authorised it (granted_by), names the agents it may act as, and is
--       re-checked against that person's access on every call. Each agent
--       sets what MCP clients may do (capabilities). The gateway indexes the
--       messages an agent is part of — metadata only, never text.

-- A connected client: an agent API key (headless) or an OAuth client (AD-21).
CREATE TABLE IF NOT EXISTS agent_mcp_clients (
  id            TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL,
  name          TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('key', 'oauth')),
  granted_by    TEXT NOT NULL,            -- the person: a user UUID
  all_agents    INTEGER NOT NULL DEFAULT 0,
  secret_hash   TEXT UNIQUE,              -- key: sha256 of the key; never the key
  key_prefix    TEXT,                     -- key: the first characters, to recognise it
  last_used_at  TEXT,
  revoked_at    TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_mcp_clients_org ON agent_mcp_clients (org_id, created_at DESC);

-- The agents a client may act as: one row per agent (the agent is a project).
CREATE TABLE IF NOT EXISTS agent_mcp_client_agents (
  client_id   TEXT NOT NULL,
  org_id      TEXT NOT NULL,
  project_id  TEXT NOT NULL,
  PRIMARY KEY (client_id, project_id)
);
CREATE INDEX IF NOT EXISTS idx_agent_mcp_client_agents_project ON agent_mcp_client_agents (org_id, project_id);

-- What MCP clients may do with an agent. No row = the default
-- (slack.read allow, agent.ask allow, slack.post approve, tools.use allow).
CREATE TABLE IF NOT EXISTS agent_mcp_capabilities (
  org_id      TEXT NOT NULL,
  project_id  TEXT NOT NULL,
  capability  TEXT NOT NULL CHECK (capability IN ('slack.read', 'slack.post', 'agent.ask', 'tools.use')),
  mode        TEXT NOT NULL CHECK (mode IN ('off', 'allow', 'approve')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (project_id, capability)
);

-- Where the agent is present: a message that mentioned it, a DM to it, a
-- reply in a thread it is in. Metadata only; text is read on demand with
-- the agent's own token, inside this boundary.
CREATE TABLE IF NOT EXISTS agent_inbox (
  org_id      TEXT NOT NULL,
  project_id  TEXT NOT NULL,
  team_id     TEXT NOT NULL,
  channel_id  TEXT NOT NULL,
  ts          TEXT NOT NULL,
  thread_ts   TEXT NOT NULL,
  author      TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('mention', 'dm', 'message', 'reply')),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (project_id, channel_id, ts)
);
CREATE INDEX IF NOT EXISTS idx_agent_inbox_recent ON agent_inbox (org_id, project_id, created_at DESC);

-- An "ask first" MCP call waiting for the person who granted the client.
CREATE TABLE IF NOT EXISTS agent_mcp_approvals (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL,
  project_id   TEXT NOT NULL,
  client_id    TEXT NOT NULL,
  tool         TEXT NOT NULL,
  input_json   TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  result_json  TEXT,
  requested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  decided_by   TEXT,
  decided_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_mcp_approvals_pending ON agent_mcp_approvals (org_id, project_id, status);

-- An MCP call is a run: which client made it.
ALTER TABLE agent_runs ADD COLUMN mcp_client_id TEXT;
