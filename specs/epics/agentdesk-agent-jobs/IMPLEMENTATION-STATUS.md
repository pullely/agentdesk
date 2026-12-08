# agentdesk-agent-jobs (JB) — Implementation status

As-built ≠ intent. This file records what actually shipped.

| Milestone | State | PRs |
|---|---|---|
| JB0 — the spec | ✅ Merged | JB-1 |
| JB1 — schedules that call a URL | ✅ Shipped to stage and prod | JB-2 #80, JB-3 #81, JB-4 #82, JB-5 #83 |
| JB2 — the console and MCP | ✅ Shipped to stage and prod | JB-6 #84, JB-7 #85, JB-8 (this PR) |
| JB3 — event triggers | ⚪ Not started | JB-9, JB-10 |
| JB4 — unattended agent runs | ⚪ Not started | JB-11, JB-12 |
| JB5 — docs and status | ⚪ Not started | JB-13 |

## What shipped

### JB1 — schedules that call a URL

| Task | PR | What | Stage check |
|---|---|---|---|
| JB-2 | [#80](https://github.com/pullely/agentdesk/pull/80) | `@saas/agent-core/jobs`: cron with IANA zones and the DST rules, slots and label merging, the logic-less template engine (JSON-position escaping), the zod spec, the SSRF address check, the allow-list matcher and the DNS-over-HTTPS resolver. `@saas/contracts/jobs`: the wire types. | Library only: the `agent-core` and `contracts` stage Verify lanes passed on the merge. |
| JB-3 | [#81](https://github.com/pullely/agentdesk/pull/81) | `apps/jobs-worker`: one `AgentJobs` SQLite DO per agent, one fire per slot, catch-up, overlap leases, pause, versions and tombstones, the internal doors and the minute sweeper. Migration 440 (`agent_jobs`, `agent_job_secrets`, `agent_job_fires`, `agent_job_webhooks`). | The merge deployed `agentdesk-jobs-worker-stage` with `env.AGENT_JOBS (AgentJobs)`, `env.PLATFORM_DB (agentdesk-stage)` and the `* * * * *` schedule; `db-migrate` applied `440_agent_jobs` on stage. |
| JB-4 | [#82](https://github.com/pullely/agentdesk/pull/82) | The REST API on bots-worker (`/v1/organizations/{org}/projects/{prj}/jobs…`: CRUD with If-Match, `:run`, `:pause`, `:resume`, `:preview`, secrets, fires), behind api-edge; plan limits (`limit.jobs_per_agent`, `limit.job_min_interval_minutes`, `limit.job_fires_monthly`, `limit.job_agent_runs`); the jobs-worker secret door and `VAULT_KEK_V1`; `job_fires` metering; `client.jobs` in the SDK. | The merge deployed bots-worker on stage with `env.JOBS_WORKER (agentdesk-jobs-worker-stage)`, and `secrets-live` pushed `VAULT_KEK_V1` to `agentdesk-jobs-worker-stage`. `GET` and `POST …/jobs:preview` on the stage edge answer 401 without credentials. |
| JB-5 | [#83](https://github.com/pullely/agentdesk/pull/83) | The http action: the sender (`sendHttp`) renders the request with the vault secrets, refuses a bad URL, a host off the org allow-list or a private resolved address before connecting, follows no redirect, signs with `SIGNING_SECRET` when asked, and keeps status, time, a 4 KB excerpt and captures with secrets redacted. Opt-in retries run from the alarm with the same `Idempotency-Key`. | The jobs-worker stage Verify deploy for the merge; the two-entry IST schedule is proven by test (`tests/jobs-worker`, "a two-entry IST schedule") and listed below for a person. |

### JB2 — the console and MCP

| Task | PR | What | Stage check |
|---|---|---|---|
| JB-6 | [#84](https://github.com/pullely/agentdesk/pull/84) | The console's Jobs tab: the job list with next fire and last outcome; the editor with cron presets, a live preview of the next five times and the request; write-only secrets; Run now with params and dry run; fire history with captured links; a deep link `/orgs/{org}/agents/{prj}/jobs/{job}?fire={jf}` (the `console.fire_url` target). A viewer sees secret names only. | The merge deployed `agentdesk-web-console-next-stage` and bots-worker on stage (still bound to `agentdesk-jobs-worker-stage`). The console and the deep-link path answer 200. |
| JB-7 | [#85](https://github.com/pullely/agentdesk/pull/85) | Migration 450: `jobs.read` (allow), `jobs.write` and `jobs.run` (ask first). Ten `job_*` MCP tools that call bots-worker as the connecting person. A request is checked before its card is posted. The card shows the next five times and the target host. `job_secret_set` always asks, and its value is sealed before the approval exists. The MCP tab gets three radios. | `db-migrate` applied `450_mcp_job_capabilities` on stage (and prod). `agentdesk-agent-mcp-worker-stage` deployed with `env.BOTS_WORKER`. `POST /mcp` on stage answers 401 without a key. |
| JB-8 | [#86](https://github.com/pullely/agentdesk/pull/86) | `job.fired` and `job.failed` for every fire that ran, in the event log, where outgoing webhooks pick them up. A failure line to the management channel, at most hourly per job. The auto-pause after `pause_after_failures` failures in a row, with `job.paused` and one notice; resuming clears the count. `job_http_seconds` metering. | The jobs-worker stage Verify deploy for this merge. The 500-endpoint pause is proven by `tests/jobs-worker` ("five failing fires pause the job…") and listed below for a person. |

### Milestone demo (JB2)

On stage, signed in to the console as an org admin, in an org whose Slack
workspace has the shared app and a management channel:

1. **Console.** Agents → an agent → Jobs → New job. Pick the "Weekdays at 09:00" preset,
   time zone Asia/Kolkata, an http action pointed at a request inspector,
   and watch the preview list the next five times in IST. Save, add a
   secret `API_TOKEN` (the value is never shown again), Run now as a dry
   run, then for real. The history shows both fires; the inspector got one
   request with `Idempotency-Key: jf_…`.
2. **MCP.** Connect Claude Code to the agent (MCP tab → a key or OAuth).
   Ask it to "create a job that posts to <inspector> every day at 17:30
   IST". `job_create` answers `waiting_for_approval`. The management channel
   shows a card with the next five 17:30 times and the inspector's host.
   Approve it: the job appears in the console's Jobs tab and fires at 17:30.
   With "Change jobs" set to Off, the same request is refused with "<agent>
   does not allow jobs.write over MCP."
3. **Failures.** Point a job at an endpoint that answers 500 (for example
   `https://httpbin.org/status/500`, after adding `httpbin.org` to the
   allow-list if one is set) with `*/5`-minute slots on a plan that allows
   them, or Run now five times. The management channel gets one ⚠️ line,
   then one ⏸️ line at the fifth failure; the job shows Paused (failures),
   its next slot is `skipped_paused`, and Resume starts it again. An
   outgoing webhook subscribed to `job.failed` receives each failure.

### Milestone demo (JB1)

A person with an API key for a stage org (`Authorization: Bearer <key>`, set
in your shell, never pasted anywhere) and a request inspector URL (for
example a fresh `https://webhook.site/<id>`):

```bash
EDGE=https://agentdesk-api-edge-stage.openproduct.workers.dev
P="$EDGE/v1/organizations/<org_…>/projects/<prj_…>"
curl -s -X POST "$P/jobs" -H "authorization: Bearer $AGENTDESK_API_KEY" -H 'content-type: application/json' -d '{
  "name": "standup-demo", "tz": "Asia/Kolkata",
  "triggers": [
    {"kind": "cron", "expr": "0 9 * * *", "label": "digest"},
    {"kind": "cron", "expr": "0 9,11 * * *", "label": "inbox"}
  ],
  "action": {"kind": "http", "url": "https://webhook.site/<id>",
             "body": "{\"labels\": {{json fire.labels}}, \"local\": \"{{fire.local}}\"}"}
}'
```

1. `POST $P/jobs/<job_…>:preview` lists the next five times in IST, with
   `["digest","inbox"]` at 09:00 and `["inbox"]` at 11:00, and the request
   it would send.
2. `POST $P/jobs/<job_…>:run` with `{"dry_run": true}` records a `dry_run`
   fire and sends nothing; without it the inspector receives the request at
   once, with `Idempotency-Key: jf_…`.
3. At 09:00 IST the inspector receives `{"labels": ["digest","inbox"], …}`,
   at 11:00 IST `{"labels": ["inbox"], …}`. `GET $P/jobs/<job_…>/fires`
   shows both with status, time and outcome.
4. Optional: set the org setting `jobs.http_allowed_hosts` to
   `["api.example.com"]` (`POST $EDGE/v1/organizations/<org_…>/config/settings`)
   and Run now again: the fire fails with "not on the organization's host
   allow-list" and the inspector receives nothing.

### Demo for a person

These stage checks need a human sign-in or an API key, which the build
session does not hold. The behaviour each depends on is proven by tests.

- **JB-3:** a job fires on stage at its next minute. Covered by the JB-4
  and JB-5 checks below, and by `tests/jobs-worker` ("one fire per slot").
- **JB-4:** an API key creates a job, and `:preview` shows its next five
  times in IST. Covered by `tests/bots-worker` ("jobs catalog and API").
- **JB-5:** a two-entry IST schedule calls a request inspector at 09:00
  with both labels and at 11:00 with `inbox`. This is steps 1–3 of the
  milestone demo. Covered by `tests/jobs-worker` ("a two-entry IST
  schedule").
- **JB-6:** the console walkthrough, step 1 of the JB2 demo. The views and
  the editor's model are covered by `tests/web-console-next`
  (`jobs-tab.test.ts`).
- **JB-7:** a Claude session asks to create a job, a person approves it in
  Slack, and the job appears in the console and fires. Step 2 of the JB2
  demo. Covered by `tests/agent-mcp-worker` (`jobs.test.ts`, with the real
  bots-worker in-process).
- **JB-8:** a job pointed at a 500 endpoint posts a notice and pauses.
  Step 3 of the JB2 demo. Covered by `tests/jobs-worker`
  (`failures.test.ts`), including the delivery to a `job.failed` webhook.

## Departures from design.md

- **The spec schema lives in agent-core.** The zod spec is in
  `@saas/agent-core/jobs`; `@saas/contracts/jobs` holds only the types.
  Contracts has no zod dependency, and the console is on zod 3.
- **agent-core depends on contracts.** This changed `pnpm-lock.yaml`.
  JB-2's contract gained `pnpm-lock.yaml`, and JB-4's gained
  `packages/agent-core/**`.
- **Two more DO tables.** Besides design §4's tables, the DO keeps:
  - `waiting`: the one fire `overlap: queue` holds;
  - `inbox`: events kept until JB-9;
  - `retries` (JB-5): attempts waiting for their backoff.
- **The on-time grace is 90 s.** A slot handled more than 90 s after its
  time counts as missed and goes to `catch_up`. The design names no number.
- **REST paths.** The API is under
  `/v1/organizations/{org}/projects/{prj}/jobs`, the platform's existing
  shape, not `/agents/{id}/jobs`. An agent is a project.
- **Where secrets are written.** Job secrets use vault purpose `tool_key`
  and are written through jobs-worker's secret door, the one Worker holding
  `VAULT_KEK_V1` for jobs. bots-worker never sees a stored value.
- **The fire limit reaches the DO late.** bots-worker sends
  `limit.job_fires_monthly` to the DO with every sync and Run now. A plan
  change takes effect at the agent's next edit or Run now.
- **Older plan assignments use free values.** An org assigned a plan before
  the job entitlements existed falls back to the free values for them.
- **JB-3's stage check used the deploy logs.** jobs-worker is internal
  (`workers_dev` off), so its `/health` can't be called from outside.
- **JOBS_WORKER is bound on stage and prod only.** Dev has no service
  bindings, as with every other binding there.
- **What `retry.attempts` counts.** It is the number of retries after the
  first try: `{attempts: 3}` allows four tries. The design leaves this open.
  The backoff is `backoff_seconds` doubled per retry, at least the server's
  `Retry-After`, at most an hour.
- **The signing secret is set by the user.** `sign: true` uses the job
  secret named `SIGNING_SECRET`. A user sets it with the secrets call, like
  any other secret; agentdesk doesn't generate one. The timestamp travels
  in `X-Agentdesk-Timestamp`, as outgoing webhooks send theirs.
- **Where the allow-list is stored.** It is the organization-scope config
  setting `jobs.http_allowed_hosts`, a JSON array set through the existing
  config settings API. No new table or route was added.
- **`console.fire_url` assumes a console path.** It points at
  `/orgs/{org}/agents/{prj}/jobs/{job}?fire={jf}`. JB-6 builds the Jobs tab
  at that path or changes the link.
- **The JB-6 contract gained two paths.** The viewer's secret list needed
  `apps/bots-worker/src/jobs.ts` (a viewer gets names only) and
  `packages/contracts/src/jobs.ts` (`setBy` and `setAt` became optional).
- **The deep link redirects.** `/orgs/{org}/agents/{prj}/jobs/{job}` is a
  route that redirects to the builder with `?tab=jobs&job=…&fire=…`, so the
  Jobs tab stays one view.
- **MCP job requests are checked before asking.** `job_create` and
  `job_update` call `jobs:preview` first, so an invalid job or one over the
  plan's limits is the client's error and no card is posted.
- **A waiting secret is sealed under `tool_key`.** `job_secret_set` seals
  its value with the same vault purpose as job secrets. It is removed on
  Approve (after use) or Deny. An approval nobody decides keeps its sealed
  value until it is decided.
- **`job_secret_set` with Change jobs Off is refused, not asked.** "Always
  asks" applies when the capability is on (Allow or Ask first).
- **Two notices when failures come fast.** The first failure in an hour
  posts ⚠️; the auto-pause posts its ⏸️ line whatever the hour. Five
  failures within an hour therefore post two lines, not one.
- **What counts as a failure.** `failed`, `timed_out` and `relay_closed`
  are `job.failed` and count towards the auto-pause, an interrupted run
  included. Skipped fires (`skipped_*`) are history only, with no event.
  `denied` (agent runs, JB4) is neither yet.
- **Notices come from jobs-worker.** It posts to the management channel as
  the shared app, with the bot token from the vault. No new binding to
  slack-gateway-worker was needed. events-worker, webhooks-worker and
  slack-gateway-worker are unchanged: outgoing webhooks already accept any
  event type.
- **`job.fired` and `job.failed` are events, not audit entries.** They go
  to the event log only, one per fire (idempotency key `<type>:<fire>`).
  The auto-pause's `job.paused` is audited, like a person's pause.
- **`job_http_seconds` landed with JB-8.** It is metered in whole seconds,
  and the remainder waits for the next flush. Dry runs are not metered.
