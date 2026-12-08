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
  agent-runtime-worker's AgentStore), JB-9.
  `value` is a store write's new value, used only by `where` filters and
  never kept. Both callers ask the catalog first (`has_prompt`/`has_store`
  on an enabled job), so agents without such jobs send nothing.
- `POST /internal/jobs/state` — the DO's view of the agent's jobs.
- `POST /internal/jobs/run-report` `{orgId, projectId, jobId, fireId, state,
  runId?, until?, outcome?, error?}` — a job's agent run reports to its DO
  (from agent-runtime-worker, JB-11): `started`, `waiting` (an approval is
  open until `until`) or `ended` (`succeeded`, `failed`, `timed_out`,
  `denied`).
- `POST /internal/jobs/webhooks` `{orgId, projectId, jobId}` — bring the
  job's webhook secrets in line with its triggers (JB-10): a new webhook
  trigger gets a secret, returned this once as `{trigger, url, secret}`; a
  removed trigger, or a deleted job, loses its secrets.
- `POST /internal/jobs/webhooks/rotate` `{orgId, projectId, jobId, triggerId}`
  — a new secret, returned once; the old one works 24 hours more.
- `POST /internal/jobs/hook/<job_…>/<jt_…>` — an inbound webhook, as
  api-edge's public `/v1/hooks/jobs/…` route forwards it (raw body, the
  `X-Agentdesk-Timestamp` and `X-Agentdesk-Signature` headers). See below.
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

## Inbound webhooks (JB-10, design §2.3)

`POST https://<api-edge>/v1/hooks/jobs/<job_…>/<jt_…>` with
`X-Agentdesk-Timestamp: <unix seconds>` and `X-Agentdesk-Signature:
v1=<hex HMAC-SHA256 of "<timestamp>.<body>">`, keyed with the trigger's
secret (`whsec_…`, used as UTF-8 bytes). The URL is not the credential.

- The body is JSON, at most 32 KB (413 past it, 400 if not JSON).
- The timestamp must be within ±5 minutes; the signature must match the
  current secret, or the previous one for 24 hours after a rotation. Any
  other request gets `401` and fires nothing.
- The agent's DO keeps every signature it accepted for 10 minutes
  (`nonces`): the same request again is a replay, `401`.
- A taken request fires the job at once (`reason: webhook`) and answers
  `202 {fire: {id, outcome}}`. The fire's one event is `{kind: "webhook",
  trigger, at, body}`: templates read it as `{{event.body}}`.
- Secrets are in the vault (purpose `tool_key`); `agent_job_webhooks` names
  the current and previous entries. A rotation retires the entry before the
  previous one.

## The relay action (JB-10, design §3.2)

`{kind: "relay", relay: "rly_…" | "latest", text?}` puts one event of kind
`job` on the relay (`agent_relay_events`, migration 460): `{job, name, fire,
reason, labels, events, text}`, `text` rendered from the template. A session
blocked in `wait` returns with it at once; the events (and a text that may
quote them) reach it marked untrusted. `latest` is the most recently opened
relay of this agent by an MCP client the job's creator granted. A relay of
another agent fails; an ended or stopped relay (or none, for `latest`) is
`relay_closed`, never retried.

## The agent action (JB-11, design §7)

`{kind: "agent", prompt, channel?, thread: "new" | "per_job", output?:
{store, key}, max_steps?, max_minutes (10), approval_timeout_minutes (60)}`.
The fire renders the prompt (text mode; the fire's events, and
`{{fire.events}}` as a whole, inside `<untrusted>`) and the output key,
then calls agent-runtime-worker's `/internal/job-run`, which queues the run
and answers at once. The fire stays `running` (and in flight for the
overlap policy) until the run reports `ended`; its lease is `max_minutes`
plus 5 minutes, held longer while the run waits for an approval. A run that
never reports is failed when its lease runs out. With `thread: per_job` the
DO keeps the job's thread for the UTC month (`threads`) and sends it to the
next fire. A dry run queues nothing. `denied` (the run went on after an
approval was refused or expired) is `job.fired`, not a failure.

## Depends on

- **cloudflare-d1** — the jobs catalog and history (`agent_jobs`,
  `agent_job_fires`, migration 440)
- **agent-core** — cron, time zones, slots, templates (`@saas/agent-core/jobs`)
- **events log** (`events_event_log`, JB-8) — `job.fired` and `job.failed`
  for every fire that ran, and `job.paused` for an auto-pause; outgoing
  webhook subscriptions select them like any other event type
- **agent-runtime-worker** (`AGENT_RUNTIME`) — the agent action's runs (JB-11)
- **Slack** — failure and auto-pause notices in the org's management
  channel, as the shared app (its bot token from the vault, `VAULT_KEK_V1`)
