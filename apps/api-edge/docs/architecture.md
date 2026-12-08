# api-edge — architecture

A `cloudflare-worker-turbo` component: TypeScript built by the turbo pipeline
from `apps/api-edge`, deployed per environment by its CI lane.

## Bindings and wiring

- **Service bindings** → `projects-worker`, `events-worker`, `config-worker`, `webhooks-worker`, `billing-worker`, `integrations-worker`, `identity-worker`, `membership-worker`, `metering-worker`, `notifications-worker` —
  in-process RPC to sibling Workers; no public hops between contexts.
- **Wired configuration** (resolved at deploy time from job-output
  secrets published by the infrastructure terraform; names only):
  `WIRING_CLOUDFLARE_D1_STAGE`, `WIRING_CLOUDFLARE_D1_PROD`, `WIRING_CLOUDFLARE_KV_STAGE`, `WIRING_CLOUDFLARE_KV_PROD`.
- **`PLATFORM_DB`** is a D1 binding. SQLite types apply: timestamps are
  ISO-8601 text, JSON is text, booleans are 0/1, and there is no
  interactive transaction (see `packages/db/src/d1`).

## Public routes without a session

- `POST /v1/billing/webhooks/polar` → billing-worker, which verifies.
- `POST /v1/hooks/jobs/<job_…>/<jt_…>` → jobs-worker (`JOBS_WORKER`), an
  agent job's inbound webhook (agentdesk-agent-jobs JB-10). The edge passes
  the raw body and the `X-Agentdesk-Timestamp` / `X-Agentdesk-Signature`
  headers only, refuses a body over 64 KB by its length, and never sees the
  secret: jobs-worker verifies and refuses replays.

## Boundaries

This Worker owns its bounded context: its data, its invariants, its
API surface (exposed to the fleet through the edge). Cross-context calls
go over service bindings; nothing else may reach into its storage.
