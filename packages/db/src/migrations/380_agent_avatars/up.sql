-- 380_agent_avatars: an agent's uploaded avatar (AD-48).
--
-- Context: agents
-- Epic: agentdesk-agent-bots — an agent shows a generated bot avatar until a
--       person uploads an image. The image lives here, one row per agent,
--       and is served at the public /v1/avatars/<prj>.png path (Slack's
--       icon_url fetches it with no session). At most 256 KB, so D1 holds it
--       and no bucket is provisioned. The bytes are base64 text: the shared
--       SQL executor binds objects as JSON, and D1 reads BLOBs back in more
--       than one shape. Deleting the row returns the agent to its generated
--       avatar.

CREATE TABLE IF NOT EXISTS agent_avatars (
  project_id    TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL,
  content_type  TEXT NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif')),
  bytes_b64     TEXT NOT NULL,
  byte_length   INTEGER NOT NULL CHECK (byte_length > 0 AND byte_length <= 262144),
  sha256        TEXT NOT NULL,
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_avatars_org ON agent_avatars (org_id);
