# identity-worker — architecture

A `cloudflare-worker-turbo` component: TypeScript built by the turbo pipeline
from `apps/identity-worker`, deployed per environment by its CI lane.

## Bindings and wiring

- **Service bindings** → `policy-worker`, `membership-worker`, `notifications-worker` —
  in-process RPC to sibling Workers; no public hops between contexts.
- **Wired configuration** (resolved at deploy time from job-output
  secrets published by the infrastructure terraform; names only):
  `WIRING_CLOUDFLARE_D1_STAGE`, `WIRING_CLOUDFLARE_D1_PROD`.
- **`PLATFORM_DB`** is a D1 binding. SQLite types apply: timestamps are
  ISO-8601 text, JSON is text, booleans are 0/1, and there is no
  interactive transaction (see `packages/db/src/d1`).

## Boundaries

This Worker owns its bounded context: its data, its invariants, its
API surface (exposed to the fleet through the edge). Cross-context calls
go over service bindings; nothing else may reach into its storage.

## The desky CLI's sign-in (CLI-1)

A device grant (RFC 8628), the shape the orun CLI uses with Orunbase. Table
`identity_cli_device_grants` (migration 480); `services/cli-device.ts`.

| Route | Who | What |
|---|---|---|
| `POST /v1/auth/cli/device/start` | anyone | A device code (only its sha256 is stored), a user code `XXXX-XXXX`, the console's `/cli` link, 10 minutes, poll every 5 s. |
| `POST /v1/auth/cli/device/poll` | the CLI | `pending`, `denied`, `expired`, or `complete` with a new 30-day session token. An approved grant is redeemed once (a guarded update); a second poll gets `invalid_grant`. |
| `GET /v1/auth/cli/device/{userCode}` | a console session | What is asking: client name, host, expiry. |
| `POST /v1/auth/cli/device/{userCode}/approve` / `deny` | a console session | Decides once. API keys and other non-session tokens are refused. |

Security events: `cli_device.approved`, `cli_device.denied`, and
`session.created` with `method: cli_device`. The session token is minted
when the grant is redeemed and never stored. Expired grants are deleted an
hour after expiry, when the next grant starts.
