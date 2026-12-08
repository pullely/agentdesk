# jobs-worker

agentdesk's agent jobs (epic `agentdesk-agent-jobs`): one `AgentJobs`
Durable Object per agent keeps the agent's schedule, fires each slot at most
once, records every fire, and runs the job's action. Internal only
(`workers_dev` off): reached over service bindings.

## Doors

- `POST /internal/jobs/sync` `{orgId, projectId, job}` — a job changed in D1
  (created, edited, paused, deleted); the DO ignores an older `specVersion`.
- `POST /internal/jobs/run` `{orgId, projectId, jobId, params?, dryRun?, by}` — Run now.
- `POST /internal/jobs/event` `{orgId, projectId, kind, facts}` — an answered
  button, a store change or an inbound webhook (event triggers: JB-9, JB-10).
- `POST /internal/jobs/state` — the DO's view of the agent's jobs.
- `GET /health` — reports `jobs: true` when the DO is bound.

The minute cron is the **sweeper**: it reads enabled jobs whose `next_at`
is more than two minutes old from D1 and nudges their agent's DO with the
D1 rows. It never fires anything itself.

## Depends on

- **cloudflare-d1** — the jobs catalog and history (`agent_jobs`,
  `agent_job_fires`, migration 440)
- **agent-core** — cron, time zones, slots, templates (`@saas/agent-core/jobs`)
