# agentdesk-agent-jobs (JB) — Implementation status

As-built ≠ intent. This file records what actually shipped.

| Milestone | State | PRs |
|---|---|---|
| JB0 — the spec | ✅ Merged | JB-1 |
| JB1 — schedules that call a URL | ✅ Shipped to stage and prod | JB-2 #80, JB-3 #81, JB-4 #82, JB-5 #83 |
| JB2 — the console and MCP | ✅ Shipped to stage and prod | JB-6 #84, JB-7 #85, JB-8 #86 |
| JB3 — event triggers | ✅ Shipped to stage and prod | JB-9 #87, JB-10 #88 |
| JB4 — unattended agent runs | ✅ Shipped to stage and prod | JB-11 #89, JB-12 #90 |
| JB5 — docs and status | ✅ Merged | JB-13 #91 |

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

### JB3 — event triggers

| Task | PR | What | Stage check |
|---|---|---|---|
| JB-9 | [#87](https://github.com/pullely/agentdesk/pull/87) | Prompt and store triggers. slack-gateway-worker reports an answered prompt, and the AgentStore each committed write and expiry, to `/internal/jobs/event`, only when the catalog says the agent has such a job. The DO matches `choices`, `prompts`, `asked_by`, `store`, `prefix`, `ops` and `where` (the datastore's SQL over the new value). It fires at once or after a debounce window, with up to 50 events. A write by the job's own run fires it again only within `max_chain`. | The merge deployed jobs-worker, `agentdesk-agent-runtime-worker-stage` and `agentdesk-slack-gateway-worker-stage`, both with `env.JOBS_WORKER (agentdesk-jobs-worker-stage)`. All three stage Verify deploys passed. |
| JB-10 | [#88](https://github.com/pullely/agentdesk/pull/88) | Inbound webhooks: `POST /v1/hooks/jobs/<job>/<jt>` on api-edge, verified in jobs-worker. The HMAC covers `"<ts>.<body>"`, the timestamp must be within ±5 min, and a 10-minute replay guard sits in the DO. The secret is shown once on save, and `:rotate` keeps the old one working 24 h. The relay action puts a `job` event on the relay (migration 460), and `wait` returns it marked untrusted. The console keeps triggers and actions it doesn't edit. | The merge deploys api-edge with `env.JOBS_WORKER`, jobs-worker, bots-worker, agent-mcp-worker and the console. `db-migrate` applies `460_relay_job_events`. On the stage edge, an unsigned `POST /v1/hooks/jobs/…` answers 401 or 404, never 2xx. |

### JB4 — unattended agent runs

| Task | PR | What | Stage check |
|---|---|---|---|
| JB-11 | [#89](https://github.com/pullely/agentdesk/pull/89) | The agent action. jobs-worker renders the prompt (events wrapped as untrusted) and hands the run to agent-runtime-worker's `POST /internal/job-run`. The runtime posts a root message in the channel (or runs silently), runs the agent unattended in the thread's ThreadAgent with the job's step and time limits, posts the reply, writes the output with compare-and-set by fire, and reports `started`, `waiting` and `ended` back to `/internal/jobs/run-report`. An ask-first call posts a card anyone there may decide; unanswered by `approval_timeout_minutes`, it is denied. Migration 470: `agent_runs` gains `source = 'job'`, `status = 'timed_out'` and `job_fire_id`. | The merge (run 47982259107) deployed `agentdesk-jobs-worker-stage` with `env.AGENT_RUNTIME (agentdesk-agent-runtime-worker-stage)` and `agentdesk-agent-runtime-worker-stage`; `db-migrate` applied `470_agent_runs_job` on stage. All stage Verify deploys passed. |
| JB-12 | [#90](https://github.com/pullely/agentdesk/pull/90) | The agent action in the product. The console's Jobs editor gets "Run the agent": prompt template, channel (or silent), thread mode, output store and key, steps, minutes and the approval wait. The fire history links each fire to its run (`run_…`), which opens the run's trace in the builder's drawer; the run names its fire back (`jobFireId`). Runs show `source: job` and `Timed out`. `limit.job_agent_runs`: a save on free is refused 403 naming the limit; the DO also refuses an agent fire as `skipped_quota` after a downgrade. | The merge (run 47983614181) deployed `agentdesk-bots-worker-stage` with `env.JOBS_WORKER (agentdesk-jobs-worker-stage)`, `agentdesk-jobs-worker-stage` with `env.AGENT_RUNTIME (agentdesk-agent-runtime-worker-stage)`, and `agentdesk-web-console-next-stage`. All stage Verify deploys passed; the jobs route on the stage edge answers 401 without credentials. |

### JB5 — docs and status

| Task | PR | What | Stage check |
|---|---|---|---|
| JB-13 | [#91](https://github.com/pullely/agentdesk/pull/91) | The user guide's jobs section (§10, with the five recipes from design §11 as built), `docs/agentdesk/jobs-reference.md` (the spec, templates, REST, inbound webhooks, SDK, MCP, events and metering), the operator guide's jobs rows and troubleshooting, and this file. The epic README's status is Shipped. | Docs only: no component deploys. The docs are on main with the merge. |

### Milestone demo (JB4)

On stage, as an org admin on the pro plan, with the agent in a channel
(`#digest` below, id `C…`) and a published config:

1. **A 09:00 IST digest, nothing outside.** In the agent builder's Jobs
   tab, create `daily-digest`: schedule `0 9 * * *` in `Asia/Kolkata`;
   action "Run the agent" with the prompt "Summarise yesterday's threads in
   this channel as five bullets for {{fire.date}}", channel `C…`, thread "A
   new thread each run", output store `digests`, key `{{fire.date}}`.
   Click Run now (or wait for 09:00 IST). The channel gets
   "🕘 *daily-digest* · manual" and, in its thread, the digest. The Data
   tab shows `digests/<today>` with the same text, written `by run:<id>`.
2. **The run trace.** The job's history shows the fire `Succeeded` with a
   `run_…` link; it opens the run's trace (model, tokens, steps). The org
   Runs page lists it as `Job`.
3. **An approval in the thread.** Give the agent an ask-first tool and ask
   the job's prompt to use it. The run posts an approval card in the thread
   ("Anyone here can decide · expires in 1 hour"); the history shows the
   fire `Running` until a person clicks. Approve: the run goes on. Left
   alone, it is denied at the hour and the fire records `Denied`.
4. **A reply continues the run.** Reply in the digest's thread ("make it
   three bullets"): the agent answers in the same thread with the job's
   prompt in its memory.
5. **The plan.** On a free org the same save is refused: "This plan does not
   include jobs that run the agent (limit.job_agent_runs)".

### Milestone demo (JB3)

On stage, as an org admin with an API key in `$AGENTDESK_API_KEY` (never
pasted anywhere) and Claude Code connected to the agent over MCP:

1. **Approve on a card fires a job.** Create a job with
   `{"kind": "prompt", "choices": ["approve"]}` and an http action pointed
   at a request inspector, its body `{{json fire.events}}`. In a thread, ask
   the agent to "ask me to approve the refund with buttons". Click Approve:
   within seconds the inspector receives
   `[{"kind":"prompt","prompt":"mpr_…","choice":"approve","by_user":"U…",…}]`.
   Clicking Decline on another question fires nothing.
2. **Three writes, one fire.** Create a job with
   `{"kind": "store", "store": "orders", "ops": ["put"]}` (10 s debounce).
   Ask the agent to put three items into `orders` quickly: the inspector
   receives one request with three events. A write by the job's own agent
   run would not fire it (JB4).
3. **A signed webhook.** Create a job with `{"kind": "webhook"}`. The answer
   holds `webhooks: [{url, secret}]`, the only time the secret is shown.
   Then:

   ```bash
   TS=$(date +%s); BODY='{"order":42}'
   SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" -hex | sed 's/.* //')
   curl -s -X POST "$URL" -H "x-agentdesk-timestamp: $TS" -H "x-agentdesk-signature: v1=$SIG" -H 'content-type: application/json' -d "$BODY"
   ```

   This answers `202 {fire}`. Sending the same command again answers 401
   (a replay). Changing one byte of the body answers 401.
   `POST …/jobs/<job>/triggers/<jt>:rotate` returns a new secret, and the
   old one keeps working for 24 hours.
4. **Wake a waiting session.** In Claude Code, start a relay and `wait`.
   Point a job's action at `{"kind": "relay", "relay": "latest"}` and fire
   it (Run now, or the webhook above). `wait` returns at once with a `job`
   event. After `relay_end`, the next fire is recorded `relay_closed`.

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

- **JB-9:** clicking Approve on a card fires the job within seconds, and
  the request inspector shows the click. Step 1 of the JB3 demo. Covered by
  `tests/slack-gateway-worker` (`prompts.test.ts`, the click to
  jobs-worker) and `tests/jobs-worker` (`events.test.ts`, the fire with its
  facts).
- **JB-10:** a session in `wait` returns with the job event, and a closed
  relay records `relay_closed`. Step 4 of the JB3 demo. A signed webhook
  fires and a replay is refused (step 3). Covered by `tests/jobs-worker`
  (`webhooks.test.ts`), `tests/agent-mcp-worker` (`relays.test.ts`, "a job
  event"), `tests/bots-worker` ("webhook triggers through the API") and
  `tests/api-edge` (`job-hooks-facade.test.ts`).

- **JB-11:** on stage, Run now on an agent job posts its root message and
  reply, an ask-first tool's card is approved by hand, and a reply in the
  thread continues the run. Steps 1, 3 and 4 of the JB4 demo. Covered by
  `tests/agent-runtime-worker` (`job-runs.test.ts`) and `tests/jobs-worker`
  (`agent-runs.test.ts`).
- **JB-12:** on stage a 09:00 IST job runs the agent, which posts a digest
  thread and writes `digests/<date>`, with no outside system. Step 1 of the
  JB4 demo: it needs a Slack workspace with the agent installed and a
  person to read the channel. The editor, the history's run link and the
  plan limit are covered by `tests/web-console-next` (`jobs-tab.test.ts`),
  `tests/bots-worker` ("JB-12: the free plan refuses…", the real
  jobs-worker in-process, the run trace read back through the API),
  `tests/jobs-worker` ("limit.job_agent_runs in the DO") and
  `tests/billing-worker` (`job-agent-runs.test.ts`).

## Departures from design.md

- **The spec schema lives in agent-core.** The zod spec is in
  `@saas/agent-core/jobs`; `@saas/contracts/jobs` holds only the types.
  Contracts has no zod dependency, and the console is on zod 3.
- **agent-core depends on contracts.** This changed `pnpm-lock.yaml`.
  JB-2's contract gained `pnpm-lock.yaml`, and JB-4's gained
  `packages/agent-core/**`.
- **Two more DO tables.** Besides design §4's tables, the DO keeps:
  - `waiting`: the one fire `overlap: queue` holds;
  - `inbox`: events kept until JB-9. JB-10 dropped it;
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
- **"own" prompts are every prompt of the agent.** The gateway tells only
  the agent's own DO about a click, so `prompts: "own"` matches any answered
  prompt the agent posted, whether a turn, a relay or an MCP client asked
  it. `asked_by` is `mcc_…` for an MCP client, or `turn` or `relay`.
- **The longest debounce wins.** When several of a job's triggers match one
  event, the longest `debounce_seconds` decides. A window is fixed from its
  first event; later events don't extend it.
- **`where` never matches a delete or an expiry.** Neither has a new value
  to filter.
- **The own-run rule covers agent runs only.** The DO records `run:<id>`
  for a fire whose action reports a run id, and that arrives with JB-11.
  Writes from an HTTP action's callback aren't tied to the job: the design's
  "the job's MCP client" has no record yet.
- **Expiries are events.** The AgentStore reports an expired item as
  `op: "expire"` with `by: "system:expiry"`.
- **The JB-10 contract gained two paths.** It added `apps/bots-worker/**`
  (a save mints the webhook secret, and the `:rotate` route) and
  `apps/web-console-next/**`, for the next item.
- **The console keeps what it doesn't edit.** The Jobs editor edits cron
  triggers and the http action only. It used to rebuild every trigger and
  the action from its form on save, which would have dropped a webhook,
  prompt or store trigger (and the webhook's secret) and changed a relay
  action. It now keeps them and says so. The console doesn't show a webhook
  URL or secret: those come from the API and MCP.
- **Webhook secrets are minted by jobs-worker.** jobs-worker holds
  `VAULT_KEK_V1`, so bots-worker asks it (the `webhooks` door) after every
  save that adds or removes a webhook trigger. A secret is `whsec_` and
  64 hex digits, and the HMAC key is that string as UTF-8. If the vault
  can't be reached, the job is still saved, the answer carries
  `webhooksError`, and the next save or a `:rotate` mints the secret.
- **The replay guard lives in the DO.** It keeps accepted signatures for 10
  minutes in its own SQLite (`nonces`), not in KV. The guard runs after the
  signature check, so an unsigned request can't fill it.
- **`202` follows the action.** The DO fires a webhook inline, as it does
  Run now, so the answer comes once an http action has its response (at
  most its timeout) and carries the fire's outcome.
- **api-edge checks the size first.** It refuses a `content-length` over
  64 KB before forwarding. jobs-worker enforces the design's 32 KB.
- **"latest" relay.** No job records a client that created it, so `latest`
  is the most recently opened relay of this agent by any MCP client the
  job's creator granted. A stopped relay counts as closed, like an ended
  one: the people in the thread stopped it.
- **Relay events are marked untrusted.** `wait` wraps a job event's
  `events`, and its `text` when there are events, in `<untrusted>`, since a
  webhook body or a Slack name can be quoted there.
- **No `agent-turns` queue (JB-11).** The design hands a job's run to a
  queue. agentdesk has none for turns, so the run goes to the thread's
  ThreadAgent, whose FIFO and alarm already order turns. No new Cloudflare
  resource was needed.
- **A run segment is at most 14 minutes.** A Durable Object alarm may run
  at most 15 minutes, so `max_minutes` above 14 is reached in segments: the
  time waiting for an approval doesn't count, and a run that has used its
  budget stops as `timed_out` ("⌛ I stopped…").
- **Who may approve.** Anyone where the card is posted may decide a job's
  approval: no person asked. A silent run posts its card to the management
  channel; with none, the call is denied at once.
- **An expired approval is a deny.** `approval_timeout_minutes` (1–1440,
  default 60) was added to the agent action; the design names the wait but
  no field.
- **`denied` is `job.fired`.** A run that ends because its approval was
  denied counts as fired, not as a failure, and doesn't count towards the
  auto-pause.
- **A per_job thread lasts one UTC month.** `thread: "per_job"` reuses the
  job's root message until the month changes, then starts a new one.
- **Job runs don't use the monthly run quota check.** They are recorded in
  `agent_runs` (and metered with them), but the runtime doesn't refuse a
  job's run at `limit.agent_runs_monthly`; `limit.job_agent_runs` is the
  gate.
- **`limit.job_agent_runs` is checked twice (JB-12).** On save (bots-worker,
  403 naming the limit) and in the DO before each agent fire, from the
  limits bots-worker last synced. A downgrade stops an existing agent job's
  fires (`skipped_quota`) at the next edit or Run now, as with
  `limit.job_fires_monthly`.
- **The run trace opens in the Jobs tab.** A fire's `run_…` link opens the
  builder's run drawer in place; there is no separate run page. A fire's
  `runId` is now the public `run_…` id (it was the internal id, which no
  fire carried before JB-11). `AgentRun` gained `jobFireId`.
- **The editor takes a channel id.** The Jobs editor's channel is a text
  field for the Slack channel id (`C…`); there is no channel picker yet.
- **The contracts changed in JB-11.** JB-11's task contract gained
  `packages/contracts/**` for `approval_timeout_minutes`.
- **A job's timezone defaults to UTC.** The design defaults to the org's
  timezone setting; the API, the console (the browser's zone) and MCP fall
  back to UTC when none is given.
- **The SDK has no webhook rotate.** `POST …/triggers/{jt}:rotate` is on the
  REST API only; `client.jobs` covers the rest of §10.

## Left for a person

Every item under "Demo for a person" above. In short, on stage with a
Slack workspace and an org admin:

1. The JB1 demo: a two-entry IST schedule calls a request inspector.
2. The JB2 demo: a Claude session creates a job over MCP, a person approves
   it in Slack, and a 500 endpoint pauses the job with a notice.
3. The JB3 demo: Approve on a card fires a job; a signed webhook fires one.
4. The JB4 demo: the 09:00 IST digest posts its thread and writes
   `digests/<date>`; an approval is decided by hand in the run's thread; a
   reply continues the run; a free org is refused the agent action.
