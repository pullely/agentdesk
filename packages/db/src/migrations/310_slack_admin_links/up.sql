-- 310_slack_admin_links: Slack accounts linked to agentdesk people, one-time
-- link tickets, and each org's private management channel (SR-2).
--
-- Context: agents
-- Epic: agentdesk-slack-relay (SR1) — a Slack click counts as an agentdesk
--       person only through a link; admins approve in the management channel.

CREATE TABLE IF NOT EXISTS slack_person_links (
  org_id        TEXT NOT NULL,
  team_id       TEXT NOT NULL,
  slack_user_id TEXT NOT NULL,
  person_id     TEXT NOT NULL,
  linked_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (team_id, slack_user_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_slack_person_links_person ON slack_person_links (org_id, team_id, person_id);

CREATE TABLE IF NOT EXISTS slack_link_tickets (
  token_hash    TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL,
  team_id       TEXT NOT NULL,
  slack_user_id TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  used_at       TEXT
);

CREATE TABLE IF NOT EXISTS org_management_channels (
  org_id      TEXT PRIMARY KEY,
  team_id     TEXT NOT NULL,
  channel_id  TEXT NOT NULL,
  name        TEXT,
  created_by_app INTEGER NOT NULL DEFAULT 0,
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
