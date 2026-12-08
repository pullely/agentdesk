# agentdesk — jobs reference

The REST API, the SDK and the MCP tools for an agent's jobs. What jobs are
and how to use them is in the [user guide](user-guide.md#10-jobs-when-an-agent-acts-on-its-own).
The design is [design.md](../../specs/epics/agentdesk-agent-jobs/design.md).
What shipped, and where it departs from the design, is in
[IMPLEMENTATION-STATUS.md](../../specs/epics/agentdesk-agent-jobs/IMPLEMENTATION-STATUS.md).

Ids are public ids:
- an agent is a project, `prj_…`;
- a job is `job_…`, a trigger `jt_…`, a fire `jf_…`;
- an agent run is `run_…`.

## The job spec

```jsonc
{
  "name": "daily-digest",           // ^[a-z][a-z0-9_-]{0,39}$, unique per agent
  "description": "optional, ≤ 500",
  "enabled": true,
  "tz": "Asia/Kolkata",             // IANA; default UTC
  "triggers": [ … ],                // ≤ 20; Run now is implicit
  "action": { … },                  // exactly one
  "policy": { … },                  // optional, defaults below
  "params": { }                     // optional, ≤ 8 KB of JSON
}
```

### Triggers

| `kind` | Fields |
|---|---|
| `cron` | `expr` (5 fields, or `@hourly`, `@daily`, `@weekly`), `label?` (1–40 of `A-Za-z0-9_.:-`), `params?` (merged over the job's) |
| `once` | `at` (ISO time with offset), `label?` |
| `prompt` | `choices?` (≤ 20 button values), `prompts?` (`"own"`, the default: any prompt this agent posted; or a list of `mpr_…`), `asked_by?` (`mcc_…`, `turn` or `relay`), `debounce_seconds?` (0–300, default 0) |
| `store` | `store`, `prefix?`, `ops` (any of `put`, `update`, `delete`, `expire`), `where?` (≤ 3 `{path, op, value}`, the datastore's filter grammar; never matches a delete or an expiry), `debounce_seconds?` (default 10) |
| `webhook` | none. The URL and secret come back once from the save |

agentdesk gives each trigger an id (`jt_…`) on save. Send it back on update
to keep the trigger; a webhook trigger keeps its secret only with its id.

### Actions

**`http`**

| Field | Rule |
|---|---|
| `method` | `POST` (default), `PUT`, `PATCH`, `GET`, `DELETE` |
| `url` | `https://` only; a template may fill path and query, never the host |
| `headers` | name → template; `{{secret.NAME}}` only here; `Host`, `Content-Length`, hop-by-hop, `User-Agent`, `Idempotency-Key` and the `X-Agentdesk-` headers agentdesk sets are refused |
| `body`, `content_type` | a template; `application/json` (default) or `text/plain` |
| `timeout_seconds` | 1–30, default 15 |
| `success` | codes or classes, default `["2xx"]` |
| `capture` | ≤ 5 `{name, path}` (`$.a.b`, `$.items[0].id`) |
| `sign` | sign the body with the job secret `SIGNING_SECRET`, as outgoing webhooks do |

Each request carries:
- `User-Agent: agentdesk-jobs/1`;
- `X-Agentdesk-Job` and `X-Agentdesk-Fire`;
- `Idempotency-Key: <jf_…>`.

**`relay`**: `{relay: "rly_…" | "latest", text?}` (`text` ≤ 2,000).

**`agent`**

| Field | Rule |
|---|---|
| `prompt` | a template, ≤ 16 KB; event values are wrapped as untrusted |
| `channel` | a Slack channel id (`C…`, `G…`, `D…`); omitted = a silent run |
| `thread` | `new` (default, one thread per fire) or `per_job` (one thread per UTC month) |
| `output` | `{store, key}`; `key` is a template; the reply is written as `{text, fire, run, at}` |
| `max_steps` | 1–50; default the agent's own |
| `max_minutes` | 1–30, default 10 |
| `approval_timeout_minutes` | 1–1440, default 60; then the approval is denied |

### Policy

| Field | Values | Default |
|---|---|---|
| `overlap` | `skip`, `queue` (at most one waiting), `allow` | `skip` |
| `retry` | `"none"` or `{attempts: 1–5, backoff_seconds: 30–3600}`; `attempts` counts retries after the first try | `"none"` |
| `catch_up` | `latest`, `none`, `all` (at most 3) | `latest` |
| `catch_up_window` | minutes, 1–1440 | 60 |
| `max_chain` | 0–10: how often the job's own run may re-fire it through events | 0 |
| `pause_after_failures` | 1–100 | 5 |
| `dry_run` | the default for `{{dry_run}}` | `false` |

### Template variables

| Name | What |
|---|---|
| `job.id`, `job.name`, `agent.id`, `agent.name`, `org.id` | identity |
| `fire.id`, `fire.reason`, `fire.at` (UTC ISO), `fire.local` (`YYYY-MM-DD HH:mm`), `fire.date`, `fire.weekday` (lowercase), `fire.slot`, `fire.labels`, `fire.first_today` | the fire, in the job's zone |
| `fire.events`, `fire.events_dropped`, `event` | event facts; `event.body` for a webhook |
| `params.*` | the job's params, then the cron entry's, then Run now's |
| `dry_run`, `secret.NAME` (headers only), `console.fire_url` | |

Event facts:
- a button: `{kind: "prompt", prompt, choice, by_user, by_name, asked_by, at}`;
- a datastore change: `{kind: "store", store, key, op, version, by}`;
- a webhook: `{kind: "webhook", trigger, at, body}`.

Block syntax: `{{#each x}}…{{this}}…{{/each}}`, `{{#if x}}…{{/if}}`,
`{{json x}}`.

## REST

Under `https://<api-edge>/v1/organizations/{org}/projects/{prj}`. People
sign in; programs use an API key. Reading needs `run.read`. Changing,
running and secrets need `bot.config.write` (an admin or editor). A viewer
gets jobs and fires without bodies, header values, responses or secret
details.

| Method and path | What |
|---|---|
| `GET /jobs` | the jobs; `meta: {canWrite, limits}` |
| `POST /jobs` | create; `201` with the job, and `webhooks: [{trigger, url, secret}]` when it has webhook triggers |
| `POST /jobs:preview` | check an unsaved spec against the plan: the next five times (UTC and local) and the request for a sample fire, secrets as `‹secret NAME›` |
| `GET /jobs/{job}` | one job; `ETag: "<specVersion>"` |
| `PATCH /jobs/{job}` | change the fields given; `If-Match: <specVersion>`, else `412` with the current version |
| `DELETE /jobs/{job}` | delete, with its secrets and webhook secrets; `If-Match` optional |
| `POST /jobs/{job}:run` | `{params?, dry_run?}` → `{fire}`; an agent fire answers `running` |
| `POST /jobs/{job}:pause`, `:resume` | resuming clears the failure count |
| `POST /jobs/{job}:preview` | as above, for the saved job, with `{params?}` |
| `PUT /jobs/{job}/secrets/{NAME}` | `{value}` (≤ 4 KB); never returned |
| `DELETE /jobs/{job}/secrets/{NAME}` | |
| `GET /jobs/{job}/fires` | newest first; `?limit=` (≤ 100) and `?before=<startedAt>` |
| `POST /jobs/{job}/triggers/{jt}:rotate` | a new webhook secret, shown once; the old one works for 24 hours |
| `GET /v1/organizations/{org}/runs/{run}` | an agent run's trace; a job's run has `source: "job"` and `jobFireId` |

A fire has these fields:
- `id`, `jobId`, `reason` (`cron`, `once`, `prompt`, `store`, `webhook`, `manual`, `catch_up`), `slot`, `labels`, `events`, `dryRun`;
- `outcome`, `attempt`, `startedAt`, `endedAt`;
- `httpStatus`, `durationMs`, `responseExcerpt`, `captured`;
- `runId` (`run_…` for an agent fire), `error`, `by` (`user:…` or `mcp:…` for Run now).

Outcomes: `running`, `succeeded`, `failed`, `timed_out`, `denied`,
`relay_closed`, `dry_run`, `skipped_overlap`, `skipped_quota`,
`skipped_paused`.

Refusals:

| Status | When |
|---|---|
| `422` `invalid` | a bad spec; the field is named in `details.fields` |
| `403` `quota_exceeded` | a plan limit; `details: {limit, value}`, such as `limit.job_agent_runs` |
| `409` `conflict` | the name is taken |
| `412` `precondition_failed` | a stale `If-Match` |

## Inbound webhooks

```
POST https://<api-edge>/v1/hooks/jobs/<job_…>/<jt_…>
X-Agentdesk-Timestamp: <unix seconds>
X-Agentdesk-Signature: v1=<hex HMAC-SHA256 of "<timestamp>.<body>" with the secret>
```

- The URL isn't the credential; the secret is.
- The timestamp must be within ±5 minutes, and a signature already seen in the last 10 minutes is refused.
- The body is at most 32 KB.
- A good request answers `202 {fire}` at once. A bad signature answers `401`, and an unknown job or trigger `404`.
- During a rotation, the header may carry several `v1=` values, comma-separated.

```bash
ts=$(date +%s); body='{"order":"A-17"}'
sig=$(printf '%s.%s' "$ts" "$body" | openssl dgst -sha256 -hmac "$JOB_WEBHOOK_SECRET" -hex | sed 's/^.* //')
curl -sS -X POST "$URL" -H 'content-type: application/json' \
  -H "X-Agentdesk-Timestamp: $ts" -H "X-Agentdesk-Signature: v1=$sig" --data "$body"
```

## SDK

`client.jobs` in `@saas/sdk` (`packages/sdk/src/jobs.ts`):

| Method | REST |
|---|---|
| `overview(org, prj)` | `GET /jobs`: `{jobs, canWrite, limits}` |
| `list(org, prj)` | `GET /jobs` |
| `create(org, prj, body)` | `POST /jobs` |
| `get(org, prj, job)` | `GET /jobs/{job}` |
| `update(org, prj, job, body, {ifVersion})` | `PATCH` with `If-Match` |
| `delete(org, prj, job, {ifVersion})` | `DELETE` |
| `pause`, `resume` | `:pause`, `:resume` |
| `run(org, prj, job, {params, dry_run})` | `:run` |
| `preview(org, prj, job, {params})`, `previewSpec(org, prj, spec)` | `:preview`, `jobs:preview` |
| `setSecret(org, prj, job, NAME, value)`, `removeSecret(…)` | the secrets routes |
| `fires(org, prj, job, {limit, before})` | `GET …/fires` |

The SDK has no webhook rotate yet; use the REST route. An agent run's trace
is `client.agents.getRun(org, run)`.

## MCP

On the agent's MCP server (`/mcp`), as the connecting person. Each tool
belongs to one capability. The capabilities are set on the agent's MCP
tab; their defaults are in the user guide, section 10.

| Tool | Capability | Input |
|---|---|---|
| `job_list` | `jobs.read` | — |
| `job_get` | `jobs.read` | `job` |
| `job_fires` | `jobs.read` | `job`, `limit?`, `before?` |
| `job_create` | `jobs.write` | `name`, `triggers`, `action`, `policy?`, `params?`, `description?`, `enabled?`, `tz?` |
| `job_update` | `jobs.write` | `job`, any spec field, `if_version?` |
| `job_delete` | `jobs.write` | `job`, `if_version?` |
| `job_pause`, `job_resume` | `jobs.write` | `job` |
| `job_secret_set` | `jobs.write` (always asks) | `job`, `name`, `value` |
| `job_run` | `jobs.run` | `job`, `params?`, `dry_run?` |

- `job_create` and `job_update` are checked with `jobs:preview` before a card is posted. A bad spec, or one over the plan's limits, comes back as an error with no card.
- The card shows the next five times and the target host.
- `job_secret_set` seals the value before the approval exists. It is never shown, not even on the card.
- Response excerpts in `job_fires` are untrusted content.

## Events and metering

- Events:
  - `job.created`, `job.updated`, `job.deleted`, `job.paused`, `job.resumed`, `job.run`, `job.secret_set` and `job.webhook_rotated` are audited;
  - `job.fired` and `job.failed` are sent once per fire that ran.
  - `failed`, `timed_out` and `relay_closed` are `job.failed`. Everything else that ran, `denied` included, is `job.fired`.
- Metering: `job_fires` (dry runs excluded) and `job_http_seconds`. Agent runs are metered as runs.
