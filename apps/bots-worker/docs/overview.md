# bots-worker

agentdesk's bot bounded context: one bot per Cirrus project — its profile, its versioned config (one draft, one published, immutable once published), its tool grants, publish, the playground relay to agent-runtime-worker, and the runs it recorded.

Part of the agentdesk runtime (specs/epics/agentdesk-agent-bots). Reached only through api-edge's agents facade.

## Depends on

- cloudflare-d1 (PLATFORM_DB: bots_*, connectors_grants, agent_runs)
- membership-worker, policy-worker (authorization)
- agent-runtime-worker (AGENT_RUNTIME: the playground)
- jobs-worker (JOBS_WORKER: an agent's jobs — sync, Run now, secrets; agentdesk-agent-jobs JB-4)
- billing-worker (BILLING_WORKER: datastore and job limits)

## Jobs (JB-4)

`/v1/organizations/{org}/projects/{prj}/jobs` — list and create;
`…/jobs:preview` for an unsaved spec; `…/jobs/{job}` get, `PATCH` and
`DELETE` with `If-Match: <specVersion>`; `…/jobs/{job}:run|:pause|:resume|:preview`;
`PUT|DELETE …/jobs/{job}/secrets/{NAME}`; `GET …/jobs/{job}/fires`;
`POST …/jobs/{job}/triggers/{jt}:rotate` (JB-10). A save that adds a webhook
trigger answers with `webhooks: [{trigger, url, secret}]`: the only time the
secret is shown (jobs-worker mints it in the vault). Reading is
`run.read` (a viewer sees no bodies, header values or responses); the rest is
`bot.config.write`. Limits: `limit.jobs_per_agent`,
`limit.job_min_interval_minutes`, `limit.job_agent_runs`. An agent action on
a plan without `limit.job_agent_runs` is refused 403 `quota_exceeded`, the
limit named (JB-12). A fire of an agent job carries `runId` (`run_…`), and
`GET /v1/organizations/{org}/runs/{run}` gives that run's trace, with
`source: "job"` and `jobFireId` (`jf_…`) naming the fire back.

## Depended on by

- api-edge
