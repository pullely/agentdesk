-- 230_slack_agent_apps: an agent's own Slack app (AD-17).
--
-- Context: agents
-- Epic: agentdesk-agent-bots (AD3, design §1b) — "Give this agent its own
--       Slack app": agentdesk generates the agent's manifest, creates the app
--       with the admin's configuration token (or the admin creates it from a
--       prefilled link and pastes its credentials), and installs it with the
--       app's own OAuth client. The installation itself is a
--       slack_installations row with mode = 'byo' and project_id = the agent;
--       this table keeps the app's OAuth client and signing secret (vault ids)
--       from creation until it is removed.

CREATE TABLE IF NOT EXISTS slack_agent_apps (
  api_app_id          TEXT PRIMARY KEY,
  org_id              TEXT NOT NULL,
  project_id          TEXT NOT NULL,
  client_id           TEXT NOT NULL,
  client_secret_id    TEXT NOT NULL,
  signing_secret_id   TEXT NOT NULL,
  created_via         TEXT NOT NULL CHECK (created_via IN ('config_token', 'manual')),
  created_by          TEXT,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- One own app per agent.
CREATE UNIQUE INDEX IF NOT EXISTS uq_slack_agent_apps_project ON slack_agent_apps (org_id, project_id);
