# agentdesk-agent-datastore (DS) — Implementation status

As-built ≠ intent. This file records what actually shipped.

| Milestone | State | PRs |
|---|---|---|
| DS0 — the spec | ✅ Merged | DS-1 (#68) |
| DS1 — the store and built-in tools | ✅ Merged (demo for a person: below) | DS-2 (#69), DS-3 (#70), DS-4 (#71) |
| DS2 — MCP access | ✅ Merged (demo for a person: below) | DS-5 (#72), DS-6 (this PR) |
| DS3 — sharing and the console page | ⏳ Not started | DS-7, DS-8 |
| DS4 — schemas, events, adoption | ⏳ Not started | DS-9, DS-10, DS-11 |

## What shipped

### DS-2 — the AgentStore Durable Object (#69)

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

### DS-3 — catalog, REST routes, limits, metering, SDK (#70)

- **Catalog**: migration `390_agent_datastore` creates `agent_stores`
  (PK `project_id, name`; description ≤ 500; `item_count`, `bytes`,
  `usage_synced_at`; soft delete by `deleted_at`). Repository and
  `checkStoreAccess` (own only until DS-7) in
  `packages/db/src/agents/datastore.ts`.
- **Limits**: `limit.datastore_item_bytes`, `_agent_bytes`, `_agent_items`,
  `_stores` and `_writes_monthly` per plan in
  `apps/billing-worker/src/plan-catalog.ts` (design §6's table). bots-worker
  reads them through `entitlements/check` (new `BILLING_WORKER` binding,
  `bots-worker` allowed as an internal caller), cached 60 s per isolate, and
  passes them to the DO. The monthly write quota is summed from
  `metering_usage_records` (`datastore_writes`) since the 1st (UTC), cached
  60 s.
- **Metering and usage**: the DO counts reads and writes in `meta` and, from
  its alarm at most once a minute, writes `datastore_reads` /
  `datastore_writes` to `metering_usage_records` with the idempotency key
  `datastore:<project>:<flush seq>:<metric>` (a retried flush records
  nothing twice), and the per-store `item_count` / `bytes` to `agent_stores`
  (creating a row for a store the agent made by writing). The door passes
  the internal org and project ids to the DO for this.
- **REST** on bots-worker (`apps/bots-worker/src/datastore.ts`), forwarded
  by api-edge (`/datastore`, `/{store}`, `/{store}/items[/{key}]`,
  `/{store}/export`; `If-Match` / `If-None-Match` now forwarded): list,
  create, get, describe and delete stores; get, put, patch, delete and list
  items; NDJSON export. `If-Match: <version>`, `If-None-Match: *` (only if
  absent); a mismatch is `409 version_conflict`. Reading is `run.read`,
  writing `bot.config.write`. Every change by a person is an audit event
  (`datastore.store.created|updated|deleted`,
  `datastore.item.put|updated|deleted`) with store, key and version, never
  the value. `updated_by` is `user:<subject>`.
- **SDK**: `client.datastore` (`packages/sdk/src/datastore.ts`): `stores`,
  `createStore`, `getStore`, `updateStore`, `deleteStore`, `get`, `put`,
  `update`, `delete` (typed `ifVersion`), `list` (async iterator across
  cursors), `export` (NDJSON parsed to items). `Transport.requestRaw` for
  non-envelope bodies.
- **Tests**: bots-worker 43 (12 new, running the real `AgentStore` on
  node:sqlite behind the routes), SDK 133 (7 new), api-edge route table.
- **Stage**: migration 390 applied (db-migrate stage log); api-edge `/health`
  ok; the datastore routes answer 401 without credentials and 404 for an
  unknown sub-path. The API-key round trip is for a person (below).

### DS-4 — the store built-in tools (#71)

- `storeGet`, `storePut`, `storeUpdate`, `storeDelete`, `storeList` join
  `BUILTIN_TOOL_NAMES` (`STORE_TOOL_NAMES` in `refs.ts`) and are built by
  `storeTools` (`packages/agent-core/src/tools/store.ts`). Values come back
  inside `<untrusted>`; key, version, `updatedBy` and expiry stay outside. A
  refusal (`version_conflict` with the current version and wrapped value,
  `quota_exceeded`, `looks_like_secret`, …) is an answer to the model, not
  an error. `storeList` with no store lists the stores.
- The runtime's caller (`apps/agent-runtime-worker/src/datastore.ts`):
  `checkStoreAccess`, the catalog row before a first write (removed if the
  DO refuses), the plan's limits and the monthly write quota, then the DO
  directly. Writes are `run:<run id>`. Slack turns and the playground both
  get them through `toolsFor`; draft and published share one store.
- Granted per tool (allow / ask first / off) like the other built-ins; the
  console's Add tools lists them with a one-line hint.
- MCP `tools.use` (`/internal/mcp/tools` and `/tool`) never offers or runs
  them.
- **Tests**: agent-core 51 (3 new), agent-runtime 77 (5 new: not offered
  ungranted or by `*`; remember-then-recall across threads as `run:<id>`
  inside `<untrusted>`; ask-first pauses and writes nothing; the monthly
  quota is refused to the model; MCP never shows them), console model 21
  (1 new).
- **Stage**: the merge run deployed agent-runtime, agent-mcp, api-edge and
  the console to stage and prod (49 checks green); api-edge `/health` ok,
  the datastore routes 401 without credentials. No migration. The DS1 demo
  is for a person (below).

### DS-5 — MCP store tools (#72)

- **Capabilities**: `store.read` (default allow) and `store.write` (default
  ask first) join `slack.read`, `slack.post`, `agent.ask`, `tools.use`
  (`packages/db/src/agents/mcp.ts`, contracts `McpCapabilityName`).
  Migration `400_mcp_store_capabilities` rebuilds `agent_mcp_capabilities`
  with the wider CHECK, copying every row; no row is still the default.
- **Tools** (`apps/agent-mcp-worker/src/store.ts`): `store_list_stores`,
  `store_get`, `store_list` under `store.read`; `store_put`, `store_update`,
  `store_delete` under `store.write`, with `if_version` and `ttl_seconds`.
  They run agent-core's `storeTools` (one implementation, values inside
  `<untrusted>`), through a caller like the runtime's (access check,
  catalog row before a first write, limits, monthly quota) that reaches the
  DO through `AGENT_RUNTIME` `/internal/store`. Writes are
  `mcp:mcc_<client>`. Off hides the tools from `tools/list`.
- **Ask first**: a write becomes an approval like the other MCP actions;
  its Slack card shows the change (`Put settings / release_day (if at
  version 0)` and the value or patch, clipped). Approving runs it with the
  `if_version` asked for, so a stale approval answers `version_conflict`.
- **Limits**: 120 store calls a minute per client (counted from the run
  log), on top of the DO's own write rate. Every call is a run naming the
  client; a refusal is a failed run and an MCP error result.
- **Tests**: agent-mcp 56 (4 new: read under allow, allowed write as
  `mcp:<client>`, off hides; ask-first card and apply on approve, stale
  approval conflicts; the 121st call; another org's client); db 644 (1 new:
  migration 400 keeps every capability row and its primary key).

### DS-6 — console store capability toggles (this PR)

- The MCP tab lists **Read the datastore** (default Allow) and **Change the
  datastore** (default Ask first) after the four existing capabilities,
  with Off / Allow / Ask first. The hint under Change says a bookkeeping
  relay that writes often needs Allow. A capability with no saved row
  shows its default. The list, defaults, hints and the one-key save patch
  now live in `components/agents/builder-mcp.ts` (`MCP_CAPS`,
  `capabilityMode`, `capabilityPatch`).
- A store write waiting for approval reads as its change in the MCP tab's
  "Waiting for you" (`approvalChange` → `storeChange`):
  `Put settings / release_day (if at version 0)` and the value or patch,
  clipped to 1,500 characters, the same lines as the Slack card.
- **Tests**: console 367 (3 new: toggles, defaults and hint; the save
  patch; store approvals render their change), SDK 134 (1 new: saving
  `store.write` sends the capabilities patch).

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
- **DS-3: limits for orgs on a plan assigned before DS-3** come from
  billing's free-tier fallback (`DEFAULT_TIER_ENTITLEMENTS`), as AD-19 did
  for its keys, not from a backfill. A paid org assigned before DS-3 gets
  the free datastore limits until its plan is re-assigned.
- **DS-3: the monthly write quota is read from `metering_usage_records`**
  directly (D1, cached 60 s), not through metering-worker's quota check;
  bots-worker already holds `PLATFORM_DB`. It lags real writes by up to the
  DO's one-minute flush.
- **DS-3: `GET …/datastore` lists the agent's own stores** from the
  catalog; stores shared with it join in DS-7.
- **DS-4: a wildcard builtin grant (`*`) does not include the store
  tools.** Design §4 says they are granted per tool and a new agent has
  none; an agent granted `*` before DS-4 would otherwise gain them
  silently.
- **DS-4: the runtime reads the datastore limits from
  `billing_entitlements` in D1** (`datastoreLimitsFromEntitlements`), not
  through billing-worker, which it has no binding to. An override row wins
  over a plan row; a missing key is the free plan's value, as billing's own
  fallback answers.
- **DS-4: the store tools take no `agent` argument yet**; it comes with
  shares (DS-7).
- **DS-5: the caller is duplicated.** `mcpStoreCall` in agent-mcp-worker
  repeats the runtime's `agentStoreCall` (access, catalog row, limits,
  quota) because DS-5's contract does not touch agent-runtime-worker; it
  reaches the DO over `/internal/store` instead of a DO binding. To fold
  into one in `@saas/db` with DS-7.
- **DS-5: the MCP writer is `mcp:mcc_<client id>`** (the client's public
  id), not a raw uuid, so the console can link it.
- **DS-5: the MCP store tools take no `agent` argument for another agent's
  store**; they act on the agent the client is connected to (DS-7 adds
  shares).
- **DS-6: the console's approvals list is the MCP tab's "Waiting for
  you".** The `review/approval` page only routes a Slack card's "Review in
  agentdesk" link to that tab, so it needed no change.
- **DS-6: the stage demo needs a person** (a Slack workspace, a Claude
  session with an agent MCP key and someone in `#agentdesk-admins`); it is
  written down below, not run.
- **DS-5: the 120-a-minute limit is counted from `agent_run_steps`** (the
  MCP run log), not a new counter table.

## For a person to try on stage

- **DS2 demo (DS-6)**: in the console, open the agent's MCP tab: Read the
  datastore shows Allow, Change the datastore Ask first. Create an API key
  and add it to Claude Code with the snippet shown. Grant the agent
  `storeGet` (Allow) in Tools and publish. In Claude Code ask it to
  `store_put` `{"day":"Friday"}` at `settings/release_day`. The card in
  `#agentdesk-admins` shows `Put settings / release_day` and the value;
  approve it. In Slack ask the agent "When is the release?": it calls
  `storeGet` and answers Friday.
- **DS-5 (Claude session through the connector)**: connect Claude Code to an
  agent's MCP URL, then ask it to "save release_day = Friday in the
  settings store". With `store.write` at its default (ask first), a card
  arrives in Slack showing `Put settings / release_day` and the value;
  approve it, and `store_get` returns it with `updatedBy: mcp:mcc_…`. Set
  `store.write` to Allow and the write lands at once; set `store.read` Off
  and the `store_*` tools leave `tools/list`.

- **DS-3 (API key)**: with a stage API key that has `bot.config.write` on an
  agent (`ORG`, `PRJ` public ids):
  `POST $EDGE/v1/organizations/$ORG/projects/$PRJ/datastore {"name":"notes"}` → 201;
  `PUT …/datastore/notes/items/hello {"value":{"n":1}}` with
  `If-None-Match: *` → 201, version 1; `GET …/items/hello` → the value,
  `ETag: "1"`; the same PUT again with `If-None-Match: *` → 409
  `version_conflict`.
- **DS1 demo (playground)**: in the console, open an agent, grant
  `storePut` and `storeGet` (Allow), save the draft. In the playground say
  "Remember that the release is on Friday" (it calls `storePut`). Start a
  new conversation and ask "When is the release?": it calls `storeGet` and
  answers Friday. The run's steps show both calls.
