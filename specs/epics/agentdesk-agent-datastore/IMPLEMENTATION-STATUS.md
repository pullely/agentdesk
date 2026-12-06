# agentdesk-agent-datastore (DS) — Implementation status

As-built ≠ intent. This file records what actually shipped.

| Milestone | State | PRs |
|---|---|---|
| DS0 — the spec | 🟡 In review | DS-1 (this PR) |
| DS1 — the store and built-in tools | 🟡 In progress | DS-2 (this PR), DS-3, DS-4 |
| DS2 — MCP access | ⏳ Not started | DS-5, DS-6 |
| DS3 — sharing and the console page | ⏳ Not started | DS-7, DS-8 |
| DS4 — schemas, events, adoption | ⏳ Not started | DS-9, DS-10, DS-11 |

## What shipped

### DS-2 — the AgentStore Durable Object

- **Shared logic** in `packages/agent-core/src/datastore/` (export
  `@saas/agent-core/datastore`): store-name and key rules, item size, the
  limits (free-plan defaults when a caller sends none, `null` = no limit,
  1 MB hard cap), JSON Merge Patch, increment and append at dotted paths
  (≤ 5 deep), the `where` compiler (paths and values as bound parameters,
  never in the SQL text), cursors (base64url of the last key), the secret
  check and the DO's wire shape (`StoreRequest`, results, error → status).
- **`AgentStore`** in `apps/agent-runtime-worker/src/agent-store.ts`, one
  per agent, named `org_id:project_id`. SQLite tables `items`, `changes`,
  `stores`, `meta`. Ops `get`, `put`, `update`, `delete`, `list`, `stores`,
  `create_store`, `delete_store`. Every write is one `transactionSync`:
  compare-and-set (`ifVersion`, 0 = only if absent; a conflict returns the
  current version and value), size / item / byte / store limits, the secret
  check. Expired items read as absent; the alarm deletes them 500 at a time
  with an `expire` change. The change log is pruned to 7 days / 10,000
  rows. Write rate: burst 100, 20/s per agent (`rate_limited` with
  `retryAfterMs`).
- **Door**: `POST /internal/store` (`{orgId, projectId, op, …}`) on the
  internal-only worker; `/health` reports `store`.
- **Wiring**: binding `AGENT_STORE` and DO migration `v2`
  (`new_sqlite_classes: ["AgentStore"]`) for dev, stage and prod.
- **Tests**: agent-core 10 (rules, merge patch RFC 7386 examples, paths,
  where, cursors, secrets); agent-runtime 15 (round-trip, CAS, atomic
  increment/append, filters and paging, the 1,000-row scan cap, expiry by
  alarm, change-log pruning, limits, secrets, rate, delete-store, the door,
  health, the rendered wrangler config).

## Departures from the design

- **DS-2: a `stores` table in the DO.** Design §2 lists `items`, `changes`
  and `meta`. The DO also keeps `stores (name, items, bytes, created_at,
  created_by, deleting)`, so per-store counts, the store limit and a
  half-done delete need no scan of `items`. D1 still owns whether a store
  exists (DS-3); this table is the DO's own bookkeeping.
- **DS-2: a `create_store` op.** Not in §3's table; DS-3's explicit create
  (§11: catalog row, then the DO) needs the DO to count the store against
  `limit.datastore_stores` before it holds an item.
- **DS-2: the write-rate bucket lives in memory.** It resets when the DO is
  evicted, which only ever loosens it briefly; persisting it would cost a
  write per write.
- **DS-2: deleting a store writes one change (`key = "*"`)**, not one per
  item.
- **DS-2: stage check.** agent-runtime-worker has `workers_dev` off, so its
  `/health` is not reachable from outside; the stage check is the deploy
  log listing `env.AGENT_STORE (AgentStore)` and the `v2` migration applied.
