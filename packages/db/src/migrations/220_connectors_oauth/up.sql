-- 220_connectors_oauth: OAuth 2.1 connectors and per-Slack-user tokens (AD-9).
--
-- Context: agents
-- Epic: agentdesk-agent-bots (AD2) — a catalog connector authorizes with
--       the MCP authorization spec: protected-resource and authorization-
--       server discovery, dynamic client registration, PKCE (S256). An
--       `oauth` connector holds one org token; a `user-oauth` connector holds
--       one token per Slack user (connectors_user_tokens, AD-2) and acts as
--       that person. Tokens are vault secrets; nothing here is a credential
--       except a registered client's secret, which is a vault id too.

-- The client agentdesk registered with the connector's authorization server.
CREATE TABLE IF NOT EXISTS connectors_oauth_clients (
  server_id               TEXT PRIMARY KEY,
  org_id                  TEXT NOT NULL,
  issuer                  TEXT NOT NULL,
  authorization_endpoint  TEXT NOT NULL,
  token_endpoint          TEXT NOT NULL,
  client_id               TEXT NOT NULL,
  client_secret_id        TEXT,
  scope                   TEXT,
  resource                TEXT NOT NULL,
  created_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- An authorization in flight: the random state names it; consumed once.
-- The PKCE verifier is only useful with the code the callback receives.
CREATE TABLE IF NOT EXISTS connectors_oauth_pending (
  state          TEXT PRIMARY KEY,
  org_id         TEXT NOT NULL,
  server_id      TEXT NOT NULL,
  slack_user_id  TEXT,
  code_verifier  TEXT NOT NULL,
  return_to      TEXT,
  created_by     TEXT,
  expires_at     INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS connectors_oauth_pending_expiry ON connectors_oauth_pending (expires_at);
