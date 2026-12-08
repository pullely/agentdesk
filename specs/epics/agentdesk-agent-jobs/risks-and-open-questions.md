# agentdesk-agent-jobs — risks and open questions

| # | Risk | Mitigation |
|---|---|---|
| 1 | **A fire runs twice.** Two alarms, a restart mid-request or a sweeper nudge start the same slot again, and the target does the work twice (two emails, two sessions). | The slot row is inserted before the action runs, in the DO's own SQLite; a conflict stops it (design §4). Retries are off by default and carry `Idempotency-Key` when on (§5). A crash after the insert and before the request means a missed fire, never a double one; the history shows it as `failed: interrupted`. |
| 2 | **A fire is missed.** An alarm is lost, or the platform is down at the slot. | The sweeper nudges any DO whose `next_at` is over 2 minutes late (§4). `catch_up: latest` fires the latest missed slot once within an hour (§5). The history shows `catch_up` so people know it was late. |
| 3 | **SSRF.** A job calls an internal address or a cloud metadata endpoint. | Resolved-address check for IPv4 and IPv6, no redirects, `https` only, host fixed in the template, optional org allow-list (§3.1). Workers cannot reach private networks anyway; the check is defence in depth. |
| 4 | **Secrets leak.** A token ends up in a body, a log, a captured response or an MCP answer. | Secrets are write-only, headers only, redacted from excerpts and errors, never in events (§6). `job_secret_set` always needs approval. |
| 5 | **Prompt injection through events.** A store value, a webhook body or a button value steers an unattended agent run. | Events carry facts, not values (§2.2). `event.body` and stored values are wrapped untrusted. The run has the agent's grants only, approvals for risky tools, step and time caps (§7). Agents cannot create jobs (§8). |
| 6 | **Loops.** A job's run writes a store item that fires the same job, forever. | Own-run events never fire the same job, and `max_chain` defaults to 0 (§2.2). Plan limits on interval and monthly fires, and auto-pause on failures, bound the rest (§8, §9). |
| 7 | **Cost of agent runs.** A schedule every 5 minutes with a large model burns the run quota and model spend. | `limit.job_agent_runs` is off on free; agent runs count against the run quota; `max_steps` and `max_minutes` caps; the console shows runs per job in the history. |
| 8 | **DST and timezone surprises.** A 02:30 job fires twice or not at all on a change day. | Explicit rules (§2.1), the next five times shown before saving, and tests across both changes in several zones. |
| 9 | **D1 and the DO drift.** The console shows a job the DO does not know, or a deleted job still fires. | D1 first, then the DO with `spec_version`; the DO ignores older versions. The sweeper also re-syncs a DO whose catalog version is behind. A delete is a tombstone in the DO first, so it stops firing before D1 forgets it. |
| 10 | **Unattended approvals stall.** A run waits for an approval nobody sees. | Cards go to the run's thread or the management channel, expire after `approval_timeout_minutes` as a deny, and the run continues (§7). |

## Open questions (with defaults)

1. **Should the agent get job tools later** ("remind me every Monday")?
   Default: no in this epic. If added, they would be `jobs.self` with
   ask-first, limited to `agent` actions on its own channel.
2. **Org-level jobs** not tied to one agent (for cross-agent batches).
   Default: out of scope; a job lives on the agent that owns the action.
3. **Holiday calendars.** Default: not built; pause the job or add a
   `params.skip_dates` the target honours.
4. **Long agent runs** past 30 minutes. Default: capped; a later epic can
   move them onto Cloudflare Workflows.
5. **Inbound webhook auth beyond HMAC** (OAuth, mTLS). Default: HMAC only.
