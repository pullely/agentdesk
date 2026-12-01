-- 260_agent_mcp_oauth: OAuth 2.1 for MCP clients (AD-21, design §7).
--
-- Context: agents
-- Epic: agentdesk-agent-bots (AD5) — agent-mcp-worker is the authorization
--       server for its own /mcp resource: dynamic client registration, the
--       authorization-code flow with PKCE S256, a consent screen in the
--       console where the person picks the agents, and short-lived access
--       tokens with rotating refresh tokens. Every code and token is stored
--       only as a sha256 hash; a connection is an agent_mcp_clients row
--       (kind 'oauth'), so revoking it ends every token it holds.

-- A registered OAuth client application (RFC 7591), not tied to an org.
CREATE TABLE IF NOT EXISTS agent_mcp_oauth_apps (
  client_id           TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  redirect_uris_json  TEXT NOT NULL,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- An authorization request waiting for the person's consent in the console.
CREATE TABLE IF NOT EXISTS agent_mcp_oauth_requests (
  id              TEXT PRIMARY KEY,
  client_id       TEXT NOT NULL,
  redirect_uri    TEXT NOT NULL,
  state           TEXT,
  code_challenge  TEXT NOT NULL,
  resource        TEXT,
  expires_at      INTEGER NOT NULL
);

-- An authorization code: one use, five minutes, bound to its request.
CREATE TABLE IF NOT EXISTS agent_mcp_oauth_codes (
  code_hash       TEXT PRIMARY KEY,
  client_id       TEXT NOT NULL,
  redirect_uri    TEXT NOT NULL,
  code_challenge  TEXT NOT NULL,
  mcp_client_id   TEXT NOT NULL,
  org_id          TEXT NOT NULL,
  expires_at      INTEGER NOT NULL
);

-- Access (1 hour) and refresh (30 days, rotated on use) tokens.
CREATE TABLE IF NOT EXISTS agent_mcp_tokens (
  token_hash     TEXT PRIMARY KEY,
  kind           TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  mcp_client_id  TEXT NOT NULL,
  org_id         TEXT NOT NULL,
  expires_at     INTEGER NOT NULL,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_mcp_tokens_client ON agent_mcp_tokens (mcp_client_id);
