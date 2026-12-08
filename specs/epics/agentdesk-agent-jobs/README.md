# Epic: agentdesk-agent-jobs (JB)

**An agent can have jobs. A job says when to act and what to do. "When" is
one or more triggers: cron entries in the agent's timezone, a one-off time,
an answered button, a datastore change, a signed inbound webhook, or a
person pressing Run now. "What" is one action: call any HTTPS endpoint with
a templated request and secrets from the vault, wake a relay so a waiting
MCP session gets an event, or run the agent itself unattended with its own
model, tools and approvals. One Durable Object per agent keeps the
schedule, fires on time, records every fire and never fires the same slot
twice. Jobs are managed in the console, the API, the SDK and over MCP.**

Today anything that must happen at a time, or right after something
happens, needs a system outside agentdesk: a GitHub Actions cron that works
out what is due and calls an API with a token kept in another secret store;
a session that polls `wait` or `prompt_status` for fifteen minutes in case
someone clicks; a laptop that must be awake. agentdesk already knows the
agent, its timezone, its secrets, its buttons and its datastore. It should
own the clock and the reaction to events too. Nothing in this epic is
specific to one product or caller: a Claude routine, a CI pipeline, a
Zapier hook or the agent's own model are all just targets.

## Status

| Field | Value |
|-------|-------|
| Status | Shipped 2026-12-08 (JB-2–JB-13 merged; stage and prod). User guide: `docs/agentdesk/user-guide.md` §10; reference: `docs/agentdesk/jobs-reference.md` |
| Cluster | **JB** (JB0–JB5) |
| Owner(s) | new `apps/jobs-worker`, `apps/agent-runtime-worker`, `apps/bots-worker`, `apps/agent-mcp-worker`, `apps/slack-gateway-worker`, `apps/api-edge`, `packages/agent-core`, `packages/db`, `packages/contracts`, `packages/sdk`, `apps/web-console-next` |
| Builds on | `agentdesk-agent-bots` (agents, runs, the vault, grants and policy, MCP capabilities, buttons), `agentdesk-slack-relay` (management channel, approvals in Slack, relays and `wait`), `agentdesk-agent-datastore` (stores, watches, change events) |
| Decisions locked | (1) **One `AgentJobs` Durable Object per agent** fires on its alarm; D1 holds the catalog and history. (2) A job = triggers + one action; several cron entries of one job that fall due together fire **once**, carrying all their labels. (3) Fires are **at most once** per slot by default; retries are opt-in and carry an idempotency key. (4) Secrets are write-only vault references; request bodies are templates whose event values are escaped and marked untrusted. (5) Over MCP, `jobs.read` defaults to allow, `jobs.write` and `jobs.run` to ask first. (6) Unattended agent runs use the same loop, grants and policy as Slack turns; an `approve` tool call posts a card and waits. |
| Gate | Each task is one PR, verified on stage after merge, before the next starts. |
| Shipped as | see IMPLEMENTATION-STATUS |

## Read order

1. `design.md`: the model, triggers, actions, the scheduler, templates and
   secrets, unattended runs, access, limits, events, the alternative rejected
2. `implementation-plan.md`: milestones, tasks, what "done" means
3. `risks-and-open-questions.md`
4. `IMPLEMENTATION-STATUS.md`: what actually shipped

## Milestones at a glance

| Milestone | What it lands | Demo | Tasks |
|---|---|---|---|
| JB0 — the spec | this doc set and the task contracts | — | JB-1 |
| JB1 — schedules that call a URL | cron, timezone and template library; `jobs-worker` with the `AgentJobs` DO; the catalog, fires and secrets (migration 440); limits and metering; REST and SDK; the HTTP action with SSRF guard, retries opt-in and response capture | a job with two cron entries calls a test endpoint at 09:00 and 11:00 IST; the 11:00 call carries both labels when both entries are due; history shows status and the captured link | JB-2, JB-3, JB-4, JB-5 |
| JB2 — the console and MCP | the Jobs tab (cron preview, test fire without sending, Run now, history), MCP tools and capabilities (migration 450), audit events, failure notices and auto-pause | a Claude session asks to create a job, a person approves the card, the job appears in the console and fires | JB-6, JB-7, JB-8 |
| JB3 — event triggers | answered buttons, datastore changes, signed inbound webhooks, debounce, and the relay action | clicking Approve on a card fires the job within seconds, with who clicked what in the payload | JB-9, JB-10 |
| JB4 — unattended agent runs | the headless run in `agent-runtime-worker`, the run thread, outputs to a channel or a store, approvals while nobody watches, run limits | at 09:00 the agent writes a digest and posts it to its channel with no outside system involved | JB-11, JB-12 |
| JB5 — docs and status | user guide, recipes, API reference, IMPLEMENTATION-STATUS | — | JB-13 |
