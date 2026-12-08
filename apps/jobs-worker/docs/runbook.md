# jobs-worker — runbook

## How it deploys

Merges to `main` converge automatically: CI plans changed components and
runs this component's lane (stage, then prod). The deploy log lists
`env.AGENT_JOBS (AgentJobs)` and applies the Durable Object migration.

## Verify

- The deploy log of the merge run shows the `AGENT_JOBS` binding and the
  cron `* * * * *`.
- `GET /health` (from a Worker with a service binding) reports
  `jobs: true`.
- A job created through the API shows `next_at` in `agent_jobs` and, after
  its time, a row in `agent_job_fires`.

## Common failures

- **A job did not fire.** Look at `agent_jobs.next_at`: if it is more than
  two minutes in the past the sweeper nudges the DO every minute; its log
  says `sweeper nudged N agent(s)`. A fire that started but never finished
  shows `failed` with `error = interrupted` once its lease runs out; it is
  never run twice.
- **A job fired late with reason `catch_up`.** The platform was down at the
  slot; `catch_up` on the job's policy decides what happens to missed slots.
- **Fires are recorded `skipped_quota`.** The org used its plan's
  `limit.job_fires_monthly` this UTC month (metering, metric `job_fires`).
  The DO reads the count at most once a minute and takes a new limit with
  the next sync or Run now.
- **Setting a secret answers 503.** `VAULT_KEK_V1` is not set on this
  Worker: it is an optional runtime secret of the component, set by
  `secrets-live` from the workspace's secret of that name.
- **A fire failed before sending.** Its `error` says why: the URL, the
  allow-list (`jobs.http_allowed_hosts`), a private address the host
  resolves to, a secret that is not set, or `SIGNING_SECRET` missing with
  `sign: true`. No request was made.
- **A fire shows `running` for minutes.** It is waiting for a retry
  (`attempt` and `http_status` show the last try); the alarm runs it after
  the backoff.
- **The console shows a job the DO does not know.** The sweeper re-syncs an
  overdue agent from D1; editing the job (a new `spec_version`) syncs it too.
- **A job paused itself (`paused_reason = failures`).** It failed
  `pause_after_failures` times in a row; the management channel has the
  notice and `job.paused` is in the event log. Fix the target, then Resume
  in the console (or `POST …/jobs/{job}:resume`); the count starts again.
- **A prompt or store job did not fire.** The job must be enabled (the
  catalog flag `has_prompt`/`has_store` is set from its spec on save), the
  click must be a button of a prompt this agent posted, and the choice must
  be in `choices`. A store job waits out its debounce (10 s by default); a
  write by a run the job itself started does not fire it unless
  `policy.max_chain` allows. A trigger with `where` never takes a delete
  or an expiry.
- **No failure notice in Slack.** The org has no management channel, the
  shared app is not installed in its workspace, or the job already posted
  one in the last hour. The failures are in its history and as `job.failed`.
