-- 480_identity_cli_device_grants: sign-in for the desky CLI (CLI-1).
--
-- Context: identity
-- The desky CLI signs in with a device grant (RFC 8628, as the orun CLI
-- does): `desky login` starts a grant and shows a short user code; the person
-- opens the console's /cli page while signed in, checks the code and approves
-- it; the CLI's poll then redeems the grant once for a new session of that
-- person. The device code is stored only as its sha256; the session token is
-- minted at redemption and never stored here.

CREATE TABLE IF NOT EXISTS identity_cli_device_grants (
  id                TEXT PRIMARY KEY,
  device_code_hash  TEXT NOT NULL UNIQUE,
  user_code         TEXT NOT NULL,           -- 8 letters, no dash; shown as XXXX-XXXX
  client_name       TEXT,                    -- e.g. "desky 0.1.0"
  client_host       TEXT,                    -- the machine's hostname, as the CLI reports it
  status            TEXT NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'approved', 'denied', 'redeemed')),
  user_id           TEXT,                    -- who approved or denied (a user UUID)
  session_id        TEXT,                    -- the session issued at redemption
  created_at        TEXT NOT NULL,
  expires_at        TEXT NOT NULL,
  decided_at        TEXT,
  redeemed_at       TEXT
);

-- A user code is unique among grants still waiting for a decision.
CREATE UNIQUE INDEX IF NOT EXISTS uq_identity_cli_device_grants_pending_code
  ON identity_cli_device_grants (user_code) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_identity_cli_device_grants_expires
  ON identity_cli_device_grants (expires_at);
