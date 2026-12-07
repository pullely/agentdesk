# Epic: agentdesk-agent-datastore (DS)

**Every agent gets a small JSON datastore to keep state between threads and
runs. It has named stores, and each store holds items: a key, a JSON value,
a version, who changed it last and an optional expiry. The agent reads and
writes it with built-in tools. A Claude session or relay reads and writes it
over MCP, under two new capabilities. Another agent reaches a store only when
the owner shares it. People browse and edit it in the console, the SDK and
the REST API. Every write can say which version it expects, so two writers
never overwrite each other by accident.**

Today an agent forgets everything outside one thread. Programs that run on
agentdesk keep their bookkeeping elsewhere. sourceplane/program-ops writes
notes like `[ops] draft int-229-ack-1 v1 slack=C…/ts prompt=mpr_…` into a CRM
and parses them back. That is slow, racy and hard to read. A datastore is the
right home for it.

## Status

| Field | Value |
|-------|-------|
| Status | Shipped 2026-12-07 (DS0–DS4 merged; see IMPLEMENTATION-STATUS) |
| Cluster | **DS** (DS0–DS4) |
| Owner(s) | `apps/agent-runtime-worker`, `apps/bots-worker`, `apps/agent-mcp-worker`, `packages/agent-core`, `packages/db`, `packages/sdk`, `apps/web-console-next` |
| Builds on | `agentdesk-agent-bots` (built-in tools, grants, MCP capabilities AD5–AD7, runs), `agentdesk-slack-relay` (approval cards, relays, `wait`) |
| Decisions locked | (1) **One Durable Object per agent** (`AgentStore`, SQLite) holds the items; D1 holds only the catalog (stores, schema, shares, usage summary). (2) Every write may carry an expected version (compare-and-set). (3) Over MCP, `store.read` defaults to **allow** and `store.write` to **ask first**, like `slack.post`. (4) Other agents get nothing unless the owner shares a store with a named agent, read or read-write. (5) Every value returned to a model is wrapped as untrusted. (6) No secrets and no files: the vault and R2 hold those. |
| Gate | Each task is one PR, verified on stage after merge, before the next starts. |
| Shipped as | see IMPLEMENTATION-STATUS |

## Read order

1. `design.md`: the model, the storage, the operations, access, guardrails, events, the alternative rejected
2. `implementation-plan.md`: milestones, tasks, what "done" means
3. `risks-and-open-questions.md`
4. `IMPLEMENTATION-STATUS.md`: what actually shipped
5. `program-ops-guide.md`: moving sourceplane/program-ops' `[ops]` notes to stores

## Milestones at a glance

| Milestone | What it lands | Demo | Tasks |
|---|---|---|---|
| DS0 — the spec | this doc set and the task contracts | — | DS-1 |
| DS1 — the store and built-in tools | the `AgentStore` Durable Object, the catalog (migration 390), REST routes, limits and metering, the SDK, the `store*` built-in tools | an agent in the playground remembers a value in one thread and recalls it in another | DS-2, DS-3, DS-4 |
| DS2 — MCP access | `store_*` MCP tools, capabilities `store.read` / `store.write` (migration 400), approval cards for writes, console toggles | a Claude session through the connector writes an item; the agent reads it in Slack | DS-5, DS-6 |
| DS3 — sharing and the console page | shares (migration 410), the Datastore tab: stores, items, JSON editor, export, recent changes, audit | agent B reads agent A's shared store | DS-7, DS-8 |
| DS4 — schemas, events, adoption | per-store JSON Schema (migration 420), store changes as relay events (migration 430), docs, the program-ops guide | a relay's `wait` returns the change someone made in the console | DS-9, DS-10, DS-11 |
