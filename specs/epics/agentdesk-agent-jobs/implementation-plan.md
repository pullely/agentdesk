# agentdesk-agent-jobs — implementation plan

Milestones land in order. Each task is one pull request: `pnpm typecheck`,
the touched packages' tests, merged when green, verified on stage after the
deploy, then the next task starts. The last task of a milestone updates
IMPLEMENTATION-STATUS. Schema changes are new numbered migrations in
`packages/db/src/migrations/NNN_name/`, registered in
`packages/db/src/manifest.ts` with their checksum. A new worker or binding
goes in `wrangler.template.jsonc` (dev, stage and prod), renders through
`tooling/wire`, and is added to the Orun components so CI deploys it.

**Sequencing.** JB-2 is pure logic with no callers, so it can be tested
alone. JB-3 builds the worker and the DO around it with an internal door
only. JB-4 puts the catalog, access, limits, secrets and the public API in
front. JB-5 makes the action real; until then a fire only records itself,
which lets JB-3 and JB-4 be verified on stage without calling anything.
The console (JB-6) and MCP (JB-7) need the API; notices and auto-pause
(JB-8) need real failures from JB-5. Event triggers (JB-9, JB-10) extend
the DO with debounce windows and need the callers in slack-gateway and
agent-runtime, so they come after the schedule path is proven. Unattended
runs (JB-11, JB-12) are the largest change to the runtime and come last,
before the docs (JB-13).

## JB0 — the spec (JB-1)

This doc set and `tasks/JB-1…JB-13`.

**Done when** the files are on `main`.

## JB1 — schedules that call a URL

### JB-2 — cron, timezones and templates

`packages/agent-core/src/jobs/`: the 5-field cron parser with aliases, next
times in an IANA zone with the DST rules (design §2.1), the minimum-gap
check, slot keys and label merging for entries due in the same minute, the
logic-less template engine with JSON-position escaping and untrusted marks
(§6), the job spec schema (zod in `packages/contracts`), and the SSRF host
check on resolved addresses (§3.1).

**Done when**
- next five times are right for `Asia/Kolkata`, `America/New_York` across
  both DST changes, and UTC (tests);
- two entries due in the same minute produce one slot with both labels
  (tests);
- a value containing `"`, `}` or `{{` cannot change a JSON body's shape
  (tests); a secret outside headers is refused;
- private, loopback, link-local, CGNAT and metadata addresses are refused
  for IPv4 and IPv6 (tests).

### JB-3 — jobs-worker and the AgentJobs DO

New `apps/jobs-worker` with the `AgentJobs` SQLite DO (§4): jobs, slots,
pending, inflight, meta; arming, the alarm loop, one fire per slot, catch-up,
overlap leases, the sweeper cron; `POST /internal/jobs/sync`,
`/internal/jobs/run`, `/internal/jobs/event` (accepts and stores; event
triggers are wired in JB-9). Migration 440: `agent_jobs`,
`agent_job_secrets`, `agent_job_fires`, `agent_job_webhooks`. In this task a
fire runs a `noop` action that records `succeeded`.

**Done when**
- a job synced to the DO fires at its next time and records one fire; a
  second alarm or a sweeper nudge in the same minute records nothing new
  (tests);
- `catch_up: latest` fires one missed slot after a simulated outage, `none`
  fires none (tests);
- `overlap: skip` records `skipped_overlap` while a lease is held (tests);
- the worker deploys to stage; `/health` reports `jobs: true`; a job made
  with the internal door fires on stage at the next minute.

### JB-4 — catalog, API, limits, secrets and the SDK

Repository and access checks in `packages/db/src/agents/jobs.ts`; the REST
routes on bots-worker forwarded by api-edge (§10) with `If-Match`;
`:preview`; secrets in the vault (write-only, §6); `limit.jobs_*`
entitlements per plan; `job_fires` metering flushed by the DO; audit
events; `packages/sdk/src/jobs.ts`.

**Done when**
- jobs are created, listed, changed with `If-Match`, paused, resumed and
  deleted; a viewer reads and cannot change; an interval under the plan's
  minimum and a job over the per-agent limit are refused with the limit
  named (tests);
- a secret can be set and replaced, is never returned, and appears in
  preview as `‹secret NAME›` (tests);
- a fire over the monthly limit records `skipped_quota` (tests);
- on stage, an API key creates a job and `:preview` shows its next five
  times in IST.

### JB-5 — the HTTP action

The request builder and sender (§3.1): headers, body template, timeouts,
success codes, `Idempotency-Key`, optional signing, no redirects, the
resolved-address check, the org host allow-list, `retry` with backoff,
response excerpt and capture with secret redaction.

**Done when**
- a fire calls a test endpoint with the rendered body and headers, and the
  fire shows status, time and captured values (tests with a mock fetch);
- a redirect, a private address and a host outside the allow-list fail
  without a request (tests);
- `retry: none` makes one attempt on a timeout; `retry: {attempts: 3}`
  retries on `503` with the same `Idempotency-Key` (tests);
- **demo on stage:** a job with `0 9 * * *` (`digest`) and `0 9,11 * * *`
  (`inbox`) in `Asia/Kolkata` calls a request-inspector endpoint at 09:00
  with both labels and at 11:00 with `inbox` only.

## JB2 — the console and MCP

### JB-6 — the Jobs tab

`apps/web-console-next`: the list, the editor with the cron helper and the
next five times, write-only secret fields, policy, **Test** (preview, no
request) and **Run now** (params, dry run), the history with outcomes,
captured links and response excerpts.

**Done when**
- a person creates a two-entry schedule, sees the next five times in local
  time, tests it without sending, runs it now and sees the fire in the
  history (component tests and a stage check);
- a viewer sees jobs and outcomes but no bodies, responses or secret
  metadata beyond names.

### JB-7 — MCP tools and capabilities

Migration 450 adds `jobs.read`, `jobs.write`, `jobs.run` to
`agent_mcp_capabilities` with the defaults in §8; the tools in
`agent-mcp-worker`; approval cards with a readable diff;
`job_secret_set` always asks; the radios on the MCP access tab.

**Done when**
- `job_list` works under the default; `job_create` posts a card and waits;
  on Approve the job exists, on Deny it does not (tests);
- setting `jobs.write` to off refuses the tool with a clear message (tests);
- **demo on stage:** a Claude session through the connector asks to create
  a job, a person approves the card in Slack, the job shows in the console
  and fires.

### JB-8 — notices, events and auto-pause

`job.*` events to events-worker and outgoing webhook types; the failure
line to the management channel (at most hourly per job); auto-pause after
`pause_after_failures`; resume clears the counter.

**Done when**
- five failing fires pause the job, post one notice, and the sixth slot
  records `skipped_paused` (tests);
- an outgoing webhook subscribed to `job.failed` receives it (tests);
- on stage, a job pointed at a `500` endpoint posts a notice and pauses.

## JB3 — event triggers

### JB-9 — answered buttons and datastore changes

`slack-gateway-worker` calls `/internal/jobs/event` when an `agent_prompts`
row is answered, and `agent-runtime-worker` when a store write matches a
`store` trigger (reusing the watch matching from datastore §10). The DO's
debounce windows, the event facts, `max_chain` and the own-run rule (§2.2).
The catalog flag that skips the call for agents without such triggers.

**Done when**
- an answered prompt fires a `prompt` job once with
  `{prompt, choice, by_user, at}`; a choice not listed does not fire (tests);
- three writes inside the debounce window fire once with three events;
  a write by the job's own run does not fire it (tests);
- **demo on stage:** clicking Approve on a card fires the job within
  seconds, and the request-inspector shows who clicked what.

### JB-10 — inbound webhooks and the relay action

The `/v1/hooks/jobs/…` route on api-edge with HMAC, timestamp window and the
nonce cache; secret shown once and rotation with 24-hour overlap; the
`relay` action inserting a `job` event (migration 460 rebuilds
`agent_relay_events` to allow the kind), and `wait` showing it.

**Done when**
- a correctly signed request fires the job; a bad signature, an old
  timestamp and a replay get `401` without a fire (tests);
- after rotation both secrets work for 24 hours, then only the new one
  (tests);
- a session blocked in `wait` returns with the `job` event when the job
  fires; a closed relay records `relay_closed` (tests and stage).

## JB4 — unattended agent runs

### JB-11 — the headless run

`agent-runtime-worker`: a turn with `source = job` from the `agent-turns`
queue; the unattended system line; optional channel thread (`new` or
`per_job`); silent runs; output written to a store item; approvals posted to
the thread or the management channel with `approval_timeout_minutes`;
`max_steps` and `max_minutes`; the run reports its end to the DO.

**Done when**
- a job run uses the published config, grants and policy, and is recorded in
  `agent_runs` with `source = job` and the fire id (tests);
- an `approve` tool posts a card and suspends; Deny or expiry continues with
  a refusal (tests);
- a run past `max_minutes` stops and records `timed_out` (tests);
- a person's reply in the run's thread continues as a normal turn.

### JB-12 — the agent action in the product

The `agent` action in the spec, the API, the SDK and the console editor (the
prompt template, channel, thread mode, output); the `limit.job_agent_runs`
entitlement; the run trace in the history.

**Done when**
- the free plan refuses an `agent` action with the limit named; pro allows
  it (tests);
- the history links each fire to its run trace (tests);
- **demo on stage:** a job at 09:00 IST runs the agent, which posts a digest
  thread in its channel and writes it to `digests/<date>`, with no outside
  system involved.

## JB5 — docs and status (JB-13)

User guide (jobs, triggers, actions, templates, secrets, limits), the
recipes from design §11, API and SDK reference, MCP tool reference, and
IMPLEMENTATION-STATUS with every departure from the design.

**Done when** the docs are on `main` and IMPLEMENTATION-STATUS lists each
task's PR and stage check.
