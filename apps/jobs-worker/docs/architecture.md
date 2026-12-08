# jobs-worker — architecture

A `cloudflare-worker-turbo` component built from `apps/jobs-worker`.

## The AgentJobs Durable Object

One per agent, named `org_id:project_id`, SQLite storage:

| Table | Holds |
|---|---|
| `jobs` | each job's spec, `spec_version`, timezone, `next_at`, `cursor_at` (slots up to here are handled), pause reason, failure count |
| `slots` | `(job_id, slot)` → fire id, 35 days: the "one fire per slot" guard |
| `pending` | each job's open debounce window: its events (newest 50), how many were dropped, chain depth |
| `chains` | `(run:<id>, job_id)` → depth: the runs a job's fires started, a day (the own-run rule) |
| `inflight` | running fires and their lease; an expired lease is recorded `failed: interrupted` |
| `waiting` | at most one fire queued behind a running one (`overlap: queue`) |
| `runs` | agent runs in flight: the fire, its attempt, the run id once it started (JB-11) |
| `threads` | `(job_id, UTC month)` → the job's Slack thread, for `thread: per_job` (JB-11) |
| `nonces` | the signatures of inbound webhooks taken in the last 10 minutes: a replay is refused (JB-10) |
| `meta` | the tenant and what was last copied back to D1 |

**Arming.** After every change the DO recomputes each job's `next_at` from
its cursor and sets one alarm at the earliest `next_at` or lease expiry.

**Firing.** The alarm takes every slot between the job's cursor and now.
A slot handled within 90 s of its time fires as `cron` / `once`. Older ones
are missed slots: `catch_up: latest` fires the newest once (as `catch_up`)
if it is inside `catch_up_window`, `none` skips them, `all` fires the last
three. Before acting, the DO inserts `(job_id, slot)`; a conflict means it
already fired. Then `overlap` decides (`skip` records `skipped_overlap`,
`queue` keeps one waiting, `allow` runs). A paused job records
`skipped_paused`.

**D1.** Every change reaches D1 first (`agent_jobs`), then the DO with the
new `spec_version`. The DO writes fires to `agent_job_fires` and copies
`next_at`, `last_fire_at` and `last_outcome` back to `agent_jobs`.

## Bindings

- `AGENT_JOBS` (Durable Object, migration `v1`), `PLATFORM_DB` (D1, stage
  and prod), the minute cron.
- `AGENT_RUNTIME` (service, stage and prod): agent-runtime-worker, where an
  agent action runs (JB-11). It calls back on `/internal/jobs/run-report`.
- Runtime secret `VAULT_KEK_V1` (optional; JB-4): job secrets are sealed and
  opened here, and nowhere else for jobs.
- Outbound (JB-5): the http action's targets, and `cloudflare-dns.com`
  (DNS-over-HTTPS) to check the addresses a target resolves to. It reads
  the org's allow-list from `config_settings` and the agent's name from
  `projects_projects` in D1.
- Called by bots-worker (`JOBS_WORKER`), which runs the access checks and
  the plan's count and interval limits before it writes D1 and syncs.

## Prompt and store triggers (JB-9, design §2.2)

- An event is matched against every enabled, live job: a prompt answer
  against `choices`, `prompts` (`own` takes every prompt of the agent; the
  gateway only tells the agent's own DO) and `asked_by` (`mcc_…`, `turn`,
  `relay`); a store write against `store`, `prefix`, `ops` and `where`. The
  `where` filters run as the datastore's own compiled SQL over the new
  value, in the DO's SQLite; a delete or expiry has no value, so a trigger
  with `where` does not take it.
- The longest debounce of the matching triggers decides (default 10 s for
  store, 0 for prompt). With 0 the event fires at once in its own slot
  (`prompt:<mpr>`, `store:<store>/<key>@<version>:<op>`), so the same event
  told twice fires once. Otherwise it opens or joins the job's window,
  which the alarm fires once, `opened_at + debounce` later, with every
  event in `fire.events` (the newest 50; `fire.events_dropped` counts the
  rest).
- Fires carry facts only: `{kind: "prompt", prompt, choice, by_user,
  by_name, at, asked_by}` or `{kind: "store", store, key, op, version, by}`.
- The own-run rule: a fire whose action reports a run id records
  `run:<id>` for its job. A store write whose `by` is that marker fires the
  same job only while the chain is shorter than `policy.max_chain` (default
  0: never); other jobs are not affected.

## Failures, events and the auto-pause (JB-8, design §9)

- Every fire that ran ends with one event in `events_event_log`
  (idempotency key `<type>:<fire id>`): `job.fired` for `succeeded` and
  `dry_run`, `job.failed` for `failed`, `timed_out` and `relay_closed`
  (an interrupted run included). Skipped fires are history only. The payload
  carries public ids, reason, slot, outcome, attempt, HTTP status and the
  first 300 characters of the error — never a response or a secret.
- A failure posts `⚠️ *<agent>* / \`<job>\` failed: <reason> · <link>` to the
  org's management channel, as the shared app, at most once an hour per job
  (the DO's `notices` table). Names and errors are escaped, so a job cannot
  mention or link from the notice. No management channel, no notice.
- When the DO's run of failures reaches `policy.pause_after_failures`
  (default 5), the job pauses itself: `paused_reason = failures` in the DO
  at once (the next slot is `skipped_paused`) and in D1 through `updateJob`,
  which bumps `spec_version` so a sync from before the pause cannot undo it.
  It records `job.paused` (`reason: failures`, audited) and posts one
  `⏸️ … paused after N failures in a row` notice whatever the hourly limit.
  Resuming (bots-worker's `:resume`) syncs a newer version without the
  reason, which clears the run of failures.
- Events and notices are best-effort: a fire never fails because of them.
