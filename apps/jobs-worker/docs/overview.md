# jobs-worker

agentdesk's agent jobs (epic `agentdesk-agent-jobs`): one `AgentJobs`
Durable Object per agent keeps the agent's schedule, fires each slot at most
once, records every fire, and runs the job's action. Internal only
(`workers_dev` off): reached over service bindings.

## Doors

- `POST /internal/jobs/sync` `{orgId, projectId, job}` — a job changed in D1
  (created, edited, paused, deleted); the DO ignores an older `specVersion`.
- `POST /internal/jobs/run` `{orgId, projectId, jobId, params?, dryRun?, by}` — Run now.
- `POST /internal/jobs/event` `{orgId, projectId, kind, facts, value?}` — an
  answered button (from slack-gateway-worker) or a store change (from
  agent-runtime-worker's AgentStore), JB-9; inbound webhooks come in JB-10.
  `value` is a store write's new value, used only by `where` filters and
  never kept. Both callers ask the catalog first (`has_prompt`/`has_store`
  on an enabled job), so agents without such jobs send nothing.
- `POST /internal/jobs/state` — the DO's view of the agent's jobs.
- `POST /internal/jobs/secret` `{orgId, projectId, jobId, name, value | null, by}`
  — set, replace or remove a job secret (JB-4). The value is sealed in the
  vault with `VAULT_KEK_V1` (purpose `tool_key`); the answer names it, never
  its value. Without the key the door answers 503.

`sync`, `run` and `nudge` may carry `limits: {firesMonthly}` (the plan's
`limit.job_fires_monthly`, from bots-worker): a fire that would run past it
is recorded `skipped_quota`. Fires that ran are metered as `job_fires`,
flushed from the alarm with one idempotency key per flush.
- `GET /health` — reports `jobs: true` when the DO is bound.

## The http action (JB-5)

A fire renders the job's request (`@saas/agent-core/jobs`, `sendHttp`)
with its secrets from the vault and sends it with `User-Agent:
agentdesk-jobs/1`, `X-Agentdesk-Job`, `X-Agentdesk-Fire` and
`Idempotency-Key: <fire id>`. Before connecting it refuses:

- a URL that is not `https` on port 443, or names an IP literal or an
  internal name;
- a host outside the org's allow-list, when the org has one: the
  organization-scope config setting `jobs.http_allowed_hosts`, a JSON array
  of hosts (`api.example.com`, `*.example.com`);
- a host that resolves (DNS-over-HTTPS) to any private, loopback,
  link-local, CGNAT, multicast, reserved or metadata address, IPv4 or IPv6.

Redirects are not followed: a 3xx that is not a success code fails. With
`sign: true` the body is signed as outgoing webhooks are
(`X-Agentdesk-Timestamp`, `X-Agentdesk-Signature: sha256=HMAC(ts.body)`)
with the job secret `SIGNING_SECRET`. The fire keeps the status, the time,
the first 4 KB of the body and the captured values, with every secret value
replaced by `‹secret NAME›`.

`retry: {attempts, backoff_seconds}` allows `attempts` more tries after the
first, on network errors, timeouts, `429` and `5xx`, after
`backoff_seconds` doubled each time (at least the server's `Retry-After`,
at most an hour). The alarm runs them with the same fire id, so the same
`Idempotency-Key`; while one waits the fire is in flight for `overlap`. A
fire is metered once whatever its attempts.

The minute cron is the **sweeper**: it reads enabled jobs whose `next_at`
is more than two minutes old from D1 and nudges their agent's DO with the
D1 rows. It never fires anything itself.

## Depends on

- **cloudflare-d1** — the jobs catalog and history (`agent_jobs`,
  `agent_job_fires`, migration 440)
- **agent-core** — cron, time zones, slots, templates (`@saas/agent-core/jobs`)
- **events log** (`events_event_log`, JB-8) — `job.fired` and `job.failed`
  for every fire that ran, and `job.paused` for an auto-pause; outgoing
  webhook subscriptions select them like any other event type
- **Slack** — failure and auto-pause notices in the org's management
  channel, as the shared app (its bot token from the vault, `VAULT_KEK_V1`)
