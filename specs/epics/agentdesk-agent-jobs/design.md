# agentdesk-agent-jobs — design

## §1 The model

- **Job**: belongs to one agent (`prj_…`). It has an id (`job_…`), a name
  unique within the agent (`^[a-z][a-z0-9_-]{0,39}$`), a description,
  `enabled`, a timezone, one or more **triggers** (§2), exactly one
  **action** (§3), a **policy** (§5), optional **params** (a JSON object of
  defaults that a Run now may override) and its **secrets** (§6, names only).
- **Fire**: one decision to run the action. It has an id (`jf_…`), the
  reason (`cron`, `once`, `prompt`, `store`, `webhook`, `manual`, `catch_up`),
  the slot it fired for (a time for schedules, an event id for events), the
  labels and events it carries, and an outcome (§9).
- **Run**: what the action did for one fire. A request and its response for
  the HTTP action, an event id for the relay action, an `agent_runs` row for
  the agent action.

A job is the unit people name, pause and look at. Triggers and the action
are parts of it, not resources of their own: a trigger has no meaning
without the action it starts, and a shared action across jobs would make a
change to one surprise another.

## §2 Triggers

| Kind | Fields | Fires when |
|---|---|---|
| `cron` | `expr` (5 fields; `@hourly`, `@daily`, `@weekly` aliases), optional `label`, optional `params` (merged over the job's) | the expression matches in the job's timezone |
| `once` | `at` (ISO time with offset), optional `label` | that moment; then the trigger is spent and shows as done |
| `prompt` | optional `choices` (button values), optional `prompts` filter: `own` (posted by this agent, default) or a list of `mpr_…` ids, optional `asked_by` (a client id) | a person answers a button on a message this agent posted (`agent_prompts`, AD7) |
| `store` | `store`, optional `prefix`, `ops` (any of `put`, `update`, `delete`, `expire`), optional `where` (up to 3 filters on the new value, the datastore's filter grammar) | an item in one of this agent's stores changes (datastore §10) |
| `webhook` | none at creation; agentdesk returns a URL and a signing secret once | an HTTPS `POST` reaches the URL with a valid signature (§2.3) |
| `manual` | always present, implicit | a person, the API, the SDK or MCP asks for Run now |

A job has at most 20 triggers. Labels let one job serve several schedules:
`{expr: "0 9 * * *", label: "digest"}` and `{expr: "0 9,15 * * 1-5", label: "inbox"}`
both due at 09:00 on a Monday fire **one** run whose `fire.labels` is
`["digest", "inbox"]`. Callers that today compute "what is due" outside get
it from `fire.labels`.

### §2.1 Time, timezones and DST

- The timezone is an IANA name (`Asia/Kolkata`), default the org's timezone
  setting, else UTC. Cron is evaluated in that zone.
- **Spring forward:** a local time that does not exist that day fires at
  the first valid instant after it, once. **Fall back:** a local time that
  happens twice fires on the first occurrence only.
- The console and the API show the next five fire times in local time and
  in UTC for every change, before it is saved.
- Minimum gap between two fires of a job is a plan limit (§8): an
  expression that would fire more often is rejected with the limit named.

### §2.2 Event triggers: debounce and loops

- `debounce_seconds` (0–300, default 10 for `store`, 0 for `prompt`):
  events that arrive within the window after the first one are collected
  and fire **once**, with `fire.events` holding all of them (at most 50;
  past that the fire carries the newest 50 and `fire.events_dropped`).
- An event caused by **this job's own run** never fires the same job:
  writes from an agent run carry `run:<id>`, writes from the HTTP action's
  callback carry the job's MCP client if it uses one, and the trigger
  compares them with the fire chain (§5, `max_chain`).
- Event values are never placed in the fire, only the facts:
  `{kind: "store", store, key, op, version, by}` or
  `{kind: "prompt", prompt, choice, by_user, by_name, at}`. The action reads
  the item or the prompt if it needs more.

### §2.3 Inbound webhooks

- The URL is `https://<api-edge>/v1/hooks/jobs/<job_id>/<trigger_id>`.
  It is unguessable but is not the credential: each request must carry
  `X-Agentdesk-Timestamp` and `X-Agentdesk-Signature: v1=<hex HMAC-SHA256 of
  "<timestamp>.<body>">` with the trigger's secret, within ±5 minutes.
  Replays are refused by a 10-minute nonce cache keyed on the signature.
- The secret is shown once at creation and can be rotated; the old one
  keeps working for 24 hours after a rotation.
- The body (JSON, at most 32 KB) is available to the action as
  `event.body`, always marked untrusted. Answers `202 {fire}` at once.

## §3 Actions

### §3.1 `http`: call any HTTPS endpoint

| Field | Rule |
|---|---|
| `method` | `POST` (default), `PUT`, `PATCH`, `GET`, `DELETE` |
| `url` | `https://` only; a template may fill path and query parts only, never the host |
| `headers` | name → template; `{{secret.NAME}}` allowed here only; `Host`, `Content-Length` and hop-by-hop headers are refused |
| `body` | a template (§6); `content_type` `application/json` (default) or `text/plain` |
| `timeout_seconds` | 1–30, default 15 |
| `success` | status codes counted as success, default `2xx` |
| `capture` | up to 5 `{name, path}` JSON paths read from a JSON response (`$.session_url`) and kept on the run; a captured value that is an `https://` URL is shown as a link |
| `sign` | optional: add `X-Agentdesk-Signature` over the body with a per-job signing secret, the same scheme as outgoing webhooks |

Every request carries `User-Agent: agentdesk-jobs/1`, `X-Agentdesk-Job`,
`X-Agentdesk-Fire` and `Idempotency-Key: <fire id>`. The response is kept
on the run: status, time taken, the first 4 KB of the body (secrets
redacted), the captured values.

**SSRF guard.** The hostname is resolved before connecting; private,
loopback, link-local, CGNAT, multicast and metadata ranges are refused
(IPv4 and IPv6), and so are redirects (no redirect is followed). An org
admin can add an allow-list of hosts; when present, only those hosts are
called.

### §3.2 `relay`: wake a waiting MCP session

`{relay: "rly_…" | "latest", text?}`. Inserts one event of kind `job` into
`agent_relay_events` for that relay, with `{job, fire, labels, events}`.
A session blocked in `wait` returns at once with it. `latest` means the most
recently opened relay of the job's owner client. If the relay has ended,
the run fails with `relay_closed` and no retry. This is the cheapest way to
replace a session that polls: the session stops polling and agentdesk
wakes it.

### §3.3 `agent`: run the agent itself (JB4)

`{prompt (template), channel?, thread?: "new" | "per_job", output?: {store, key (template)}, max_steps?, max_minutes?}`.
Runs the agent's published config unattended (§7).

## §4 The scheduler

**One `AgentJobs` Durable Object per agent**, SQLite storage, hosted by the
new `jobs-worker`. Its name is `org_id:project_id`, the tenancy rule every
DO follows.

```
jobs      (job_id PK, spec TEXT, spec_version INT, enabled INT, tz, next_at, paused_reason NULL)
slots     (job_id, slot TEXT, fire_id, PRIMARY KEY (job_id, slot))   -- 35 days
pending   (job_id, opened_at, events TEXT, labels TEXT)             -- open debounce windows
inflight  (fire_id PK, job_id, started_at, attempt INT, lease_until)
meta      (k PK, v)                                                -- catalog_version, unsynced counters
```

- **Arming.** On every change the DO recomputes each job's `next_at`
  (cron, once, debounce windows, retries, lease expiries) and sets its one
  alarm to the earliest. The alarm handler fires every job whose `next_at`
  has passed, then re-arms.
- **Exactly one fire per slot.** A cron slot is `cron:<UTC minute>`. Before
  acting the DO inserts `(job_id, slot)`; a conflict means it already
  fired, so a second alarm, a restart or a sweeper nudge never doubles it.
  Labels are merged before the insert, so entries due in the same minute
  share one slot.
- **Missed fires.** After an outage the alarm may run late. `catch_up`
  (§5) decides: `latest` (default) fires the most recent missed slot once,
  marked `catch_up`, if it is less than `catch_up_window` old (default 1
  hour); `none` skips; `all` fires each missed slot, at most 3.
- **The sweeper.** A `* * * * *` cron on `jobs-worker` reads, from D1,
  enabled jobs whose `next_at` is more than 2 minutes in the past and
  nudges their DOs. It never fires anything itself: the DO's slot table
  decides. This covers a lost alarm.
- **Events in.** `slack-gateway-worker` (button answers) and
  `agent-runtime-worker` (store writes, which already compute matching
  watches) call `POST /internal/jobs/event` on `jobs-worker` with the
  agent and the facts. The catalog row tells them whether the agent has any
  job with that trigger kind, so agents without jobs cost nothing.
- **Running the action.** HTTP and relay actions run inside the DO's
  request with a lease. The agent action enqueues on the existing
  `agent-turns` queue with `source = job` and returns; the run reports back
  to the DO when it ends.

**Where things live.** D1 owns the job definition (so the console lists an
org's jobs in one query and access checks join existing tables) and the
history. The DO owns timing, slots, debounce windows and in-flight leases.
Every change goes D1 first, then the DO with the new `spec_version`; the DO
ignores an older version. `next_at`, `last_fire_at` and `last_outcome` are
copied back to D1 for display, at most once a minute.

## §5 Policy

| Field | Values | Default |
|---|---|---|
| `overlap` | `skip` (a fire while a run is in flight is recorded as `skipped_overlap`), `queue` (at most 1 waiting), `allow` | `skip` |
| `retry` | `none`, or `{attempts: 1–5, backoff_seconds: 30–3600}` with exponential backoff, only on network errors, timeouts, `429` and `5xx` | `none` |
| `catch_up` | `latest`, `none`, `all`; `catch_up_window` in minutes | `latest`, 60 |
| `max_chain` | how many times a job's own result may lead to another fire of the same job through events | 0 |
| `pause_after_failures` | consecutive failed runs before the job pauses itself (§9) | 5 |
| `dry_run` | the default for `{{dry_run}}` in templates; Run now can set it | false |

Retries are off by default because most targets that start work are not
idempotent: a retry after a timeout could start the work twice. A target
that honours `Idempotency-Key` can turn them on.

## §6 Templates, params and secrets

**Templates** are a small, logic-less language: `{{path}}` inserts a value,
`{{#each path}}…{{/each}}` repeats (inside it `{{this}}` is the current
item and `{{this.x}}` a field of it), `{{#if path}}…{{/if}}` tests, and
`{{json path}}` inserts a value as JSON. Nothing else: no helpers, no code.
In a JSON body every insertion is JSON-escaped for the position it is in,
so no value can change the body's structure.

Variables:

| Name | What |
|---|---|
| `job.id`, `job.name`, `agent.id`, `agent.name`, `org.id` | identity |
| `fire.id`, `fire.reason`, `fire.at` (UTC ISO), `fire.local` (`YYYY-MM-DD HH:mm` in the job's zone), `fire.date`, `fire.weekday`, `fire.slot`, `fire.labels`, `fire.first_today` (no earlier fire of this job today, local) | the fire |
| `fire.events`, `event` (the first event) | event facts (§2.2); `event.body` for inbound webhooks |
| `params.*` | the job's params, then the cron entry's, then Run now's |
| `dry_run` | §5 |
| `secret.NAME` | headers only (§3.1) |
| `console.fire_url` | a link to this fire in the console |

**Untrusted values.** `event.body`, any `params` value set by Run now over
MCP and anything read from a store are marked untrusted. In the HTTP
action that only means escaping. In the agent action (§7) they are wrapped
with `untrusted()` like every other value given to a model.

**Secrets.** A job has up to 10 named secrets (`^[A-Z][A-Z0-9_]{0,39}$`),
stored in the vault encrypted with the existing `VAULT_KEK_V1`. They are
write-only: the API, the console and MCP show the name, who set it and
when, never the value. They can be used in headers only, and they are
redacted from captured responses and errors. Setting a secret is a
separate call from editing the job, so an MCP client allowed to edit jobs
(with approval) does not see or move secrets unless that call is approved
too.

## §7 Unattended agent runs (JB4)

The `agent` action runs the same loop as a Slack turn (agent-bots §4,
steps 6–10) with `source = job`:

- **Config.** The published config version at fire time. Grants, the OPA
  policy, MCP connectors, built-in tools and the admin preamble all apply.
- **Prompt.** The rendered template is the user turn. A system line says
  the run is unattended, names the job and the fire, and that no person is
  reading as it runs.
- **Where it speaks.** With `channel`, the run opens a thread there (`new`,
  one thread per fire) or continues one thread for the job (`per_job`,
  reset monthly), streams like a Slack turn, and people can reply in the
  thread to continue as a normal conversation. Without `channel` the run is
  silent and only its output and record remain.
- **Output.** With `output`, the final text is written to that store item
  (`{text, fire, run, at}`), compare-and-set by fire id, so an HTTP job or
  a session can pick it up.
- **Approvals.** A tool call whose grant is `approve` posts the approval
  card (slack-relay §4) to the run's thread, or to the management channel
  when the run is silent, and the run suspends. The card expires after
  `approval_timeout_minutes` (default 60); an expired approval is a deny,
  and the run continues with the refusal.
- **Limits.** `max_steps` (default the config's, at most 50),
  `max_minutes` (default 10, at most 30; the run is stopped and recorded
  `timed_out`), and the org's run quota: a job run is a run.
- **Who it acts as.** The agent, with its own grants. A job never runs as
  the person who created it; the audit trail names both.

## §8 Access

**People** (console, REST, SDK): org `admin` and `editor` roles create,
change, pause and run jobs and set secrets; `viewer` sees jobs and history
without request bodies or responses. Every change is an audit event.

**MCP** (relays, Claude sessions, any MCP client), three capabilities on
`agent_mcp_capabilities` (migration 450), set per agent in the MCP access
tab like `slack.post` and `store.write`:

| Capability | Tools | Default |
|---|---|---|
| `jobs.read` | `job_list`, `job_get`, `job_fires` | allow |
| `jobs.write` | `job_create`, `job_update`, `job_delete`, `job_pause`, `job_resume`, `job_secret_set` | ask first |
| `jobs.run` | `job_run {job, params?, dry_run?}` | ask first |

Ask first posts the approval card from slack-relay §4 with the change as a
readable diff (the next five fire times for a schedule change, the target
host for an action change) and the call waits for it. `job_secret_set` is
always ask first, whatever the setting.

**The agent itself** gets no job tools in this epic: an agent creating its
own schedules from a chat message is a prompt-injection path we do not
need yet (§13).

**Limits** per plan, through the billing entitlements:

| Entitlement | free | pro | business | enterprise |
|---|---|---|---|---|
| `limit.jobs_per_agent` | 3 | 20 | 100 | none |
| `limit.job_min_interval_minutes` | 60 | 5 | 1 | 1 |
| `limit.job_fires_monthly` (per org) | 1,000 | 50,000 | 500,000 | none |
| `limit.job_agent_runs` | off | on | on | on |

A fire over the monthly limit is recorded `skipped_quota` and does not run.
**Metering:** `job_fires` and `job_http_seconds`; agent runs are metered as
runs already are. The DO flushes counters from its alarm with an
idempotency key per flush, as the datastore does.

## §9 History, events and failures

```
agent_jobs        migration 440
  id (job_…), org_id, project_id, name, description, enabled, tz,
  spec TEXT (triggers, action, policy, params), spec_version,
  next_at NULL, last_fire_at NULL, last_outcome NULL, paused_reason NULL,
  created_by, created_at, updated_by, updated_at, deleted_at NULL
agent_job_secrets
  job_id, name, vault_ref, set_by, set_at, PRIMARY KEY (job_id, name)
agent_job_fires
  id (jf_…), org_id, project_id, job_id, reason, slot, labels, events,
  dry_run, outcome, attempt, started_at, ended_at, http_status NULL,
  response_excerpt NULL, captured NULL, run_id NULL, error NULL
  -- 30 days, or the newest 1,000 per job
agent_job_webhooks
  trigger_id, job_id, secret_vault_ref, previous_ref NULL, rotated_at NULL
```

Outcomes: `succeeded`, `failed`, `timed_out`, `skipped_overlap`,
`skipped_quota`, `skipped_paused`, `dry_run`, `relay_closed`,
`denied` (an approval was refused for an agent run).

- **Events** to `events-worker`: `job.created`, `job.updated`,
  `job.deleted`, `job.paused`, `job.resumed`, `job.secret_set`,
  `job.fired`, `job.failed`. Outgoing webhook subscriptions can select
  `job.failed` and `job.fired`.
- **Failure notices.** A failed run posts one line to the agent's
  management channel, at most once an hour per job:
  `⚠️ <job> failed: <short reason> · <console link>`.
- **Auto-pause.** After `pause_after_failures` consecutive failures the job
  pauses itself with `paused_reason = failures`, posts one notice, and
  fires again only when a person resumes it.

## §10 Surfaces

- **REST** (bots-worker behind api-edge):
  `GET|POST /v1/orgs/{org}/agents/{prj}/jobs`,
  `GET|PATCH|DELETE …/jobs/{job}` with `If-Match: <spec_version>`,
  `POST …/jobs/{job}:run`, `:pause`, `:resume`, `:preview` (renders the
  next five times and, for a sample fire, the exact request with secrets
  shown as `‹secret NAME›`), `PUT|DELETE …/jobs/{job}/secrets/{name}`,
  `GET …/jobs/{job}/fires`, `POST …/jobs/{job}/triggers/{t}:rotate`.
- **SDK** (`packages/sdk/src/jobs.ts`): the same, typed.
- **Console**, a **Jobs** tab on the agent:
  - a list with name, next fire in local time, last outcome and a toggle;
  - an editor: triggers with a cron helper and the next five times, the
    action form, secrets as write-only fields, policy;
  - **Test** renders the request for a sample fire without sending it;
    **Run now** asks for params and dry run, and shows the result;
  - the history: each fire, its outcome, the captured link, the response
    excerpt, the agent run's trace for agent jobs.

## §11 Recipes

The surfaces are generic; these show the shape for common cases.

1. **Start an external workflow on a schedule.** Several `cron` entries
   with labels, an `http` action that POSTs
   `{"text": "labels: {{#each fire.labels}}{{this}} {{/each}}\nfirst_run_of_day: {{fire.first_today}}\ndry_run: {{dry_run}}\nsource: agentdesk {{fire.id}}"}`
   with `Authorization: Bearer {{secret.API_TOKEN}}`, `retry: none`, and
   `capture: [{name: "session", path: "$.session_url"}]`.
2. **React to an approval at once.** A `prompt` trigger with
   `choices: ["approve"]` and the same `http` action, body
   `{"text": "responses: {{#each fire.events}}{{this.prompt}}={{this.choice}} {{/each}}"}`.
   No session has to wait for the click.
3. **Wake a waiting session instead of polling.** A `store` trigger on
   `drafts` with `ops: [update]` and the `relay` action.
4. **A digest with no outside system.** `cron 0 9 * * 1-5` and the `agent`
   action with a channel and `output: {store: digests, key: "{{fire.date}}"}`.
5. **Let another system kick the agent.** A `webhook` trigger and the
   `agent` action; the caller signs its request with the shown secret.

## §12 Guardrails

- At most once per slot; retries opt-in with an idempotency key (§4, §5).
- SSRF guard and no redirects (§3.1); an org host allow-list.
- Secrets write-only, headers only, redacted everywhere (§6).
- Templates cannot change the shape of a body; event content is never
  trusted (§6), and a job's own output cannot re-fire it unless
  `max_chain` allows (§2.2).
- Agent runs use the agent's grants and policy, with approvals, step and
  time caps, and the run quota (§7).
- Plan limits on count, frequency and monthly fires (§8); auto-pause on
  repeated failure (§9).
- Every change and every fire is audited; the history keeps 30 days.

## §13 The alternative rejected

**One global minute-cron that scans D1 for due jobs and fires them.**
It is simpler: no new DO, one query a minute, and three workers already run
a `* * * * *` cron. We rejected it because:

- Precision is a minute at best, and a slow tenant or target delays every
  fire behind it in the same scan.
- "Exactly once per slot" needs a write per fire to a shared table under
  contention, which the per-agent DO gets for free from its own SQLite.
- Debounce windows, overlap leases and retries all need timers at second
  resolution per job; in a scan they become more columns polled every
  minute.
- Load grows with the number of jobs in the platform, not with the number
  that are due.

We keep the minute-cron as the **sweeper** (§4): it only nudges DOs whose
alarm looks lost, and never fires anything itself.

**Also rejected:** Cloudflare Cron Triggers per job (they are per worker,
few, set at deploy time, and UTC only); Workflows for every fire (good for
long multi-step runs, but heavy for a single HTTP call; it can come later
for agent runs longer than 30 minutes); letting agents schedule
themselves from chat (§8).

## §14 Out of scope

- Jobs spanning several agents (a job belongs to one agent; cross-agent
  grouping can come later through an org-level job owner).
- Multi-step workflows, branching and chained actions inside one job.
- Inbound webhooks with non-HMAC auth (OAuth, mTLS).
- Agent runs longer than 30 minutes.
- Calendars of exceptions (holidays); a job can be paused instead.
