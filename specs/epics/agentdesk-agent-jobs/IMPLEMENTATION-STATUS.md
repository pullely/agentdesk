# agentdesk-agent-jobs (JB) — Implementation status

As-built ≠ intent. This file records what actually shipped.

| Milestone | State | PRs |
|---|---|---|
| JB0 — the spec | ✅ Merged | JB-1 |
| JB1 — schedules that call a URL | ✅ Shipped to stage and prod | JB-2 #80, JB-3 #81, JB-4 #82, JB-5 #83 |
| JB2 — the console and MCP | ⚪ Not started | JB-6, JB-7, JB-8 |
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
| JB-5 | #83 | The http action: the sender (`sendHttp`) renders the request with the vault secrets, refuses a bad URL, a host off the org allow-list or a private resolved address before connecting, follows no redirect, signs with `SIGNING_SECRET` when asked, and keeps status, time, a 4 KB excerpt and captures with secrets redacted. Opt-in retries run from the alarm with the same `Idempotency-Key`. | The jobs-worker stage Verify deploy for the merge; the two-entry IST schedule is proven by test (`tests/jobs-worker`, "a two-entry IST schedule") and listed below for a person. |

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
