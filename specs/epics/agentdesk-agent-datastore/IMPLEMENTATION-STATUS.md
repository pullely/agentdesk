# agentdesk-agent-datastore (DS) — Implementation status

As-built ≠ intent. This file records what actually shipped.

| Milestone | State | PRs |
|---|---|---|
| DS0 — the spec | ✅ Merged | DS-1 (#68) |
| DS1 — the store and built-in tools | ✅ Merged (demo for a person: below) | DS-2 (#69), DS-3 (#70), DS-4 (#71) |
| DS2 — MCP access | ✅ Merged (demo for a person: below) | DS-5 (#72), DS-6 (#73) |
| DS3 — sharing and the console page | ✅ Merged (demo for a person: below) | DS-7 (#74), DS-8 (#75) |
| DS4 — schemas, events, adoption | ✅ Merged (demo for a person: below) | DS-9 (#76), DS-10 (#77), DS-11 (this PR) |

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
- **Stage**: migration 400 applied (db-migrate stage log of the merge
  run); the MCP endpoint answers 401 without a key; api-edge `/health` ok.
- **Tests**: agent-mcp 56 (4 new: read under allow, allowed write as
  `mcp:<client>`, off hides; ask-first card and apply on approve, stale
  approval conflicts; the 121st call; another org's client); db 644 (1 new:
  migration 400 keeps every capability row and its primary key).

### DS-6 — console store capability toggles (#73)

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
- **Stage**: the merge run deployed the console to stage and prod; the
  stage agent page's bundle carries the new toggles. The DS2 demo is for a
  person (below).

### DS-7 — sharing a store with another agent (#74)

- **Shares**: migration `410_agent_store_shares` (owner, store, grantee,
  `read` | `write`; one row per grantee, never "all agents"; no row is no
  share). `checkStoreAccess` answers `own`, `shared-read`, `shared-write`
  or `denied`, read from D1 on every call (a revoke applies to the next
  one); both agents must be active in the share's org; a grantee never
  manages (deletes the store or shares it on). `storeAccessAllows` says
  whether an answer lets a read or a write through.
- **One caller's half** for every agent and MCP door
  (`packages/db/src/agents/datastore-call.ts`, `prepareStoreCall`): access,
  a store being deleted, the plan's limits and monthly quota, the catalog
  row before an owner's first write. A grantee reaches only a store that
  exists; it cannot create one in the owner's DO. The runtime and MCP
  callers now share it (DS-5's duplicate is gone).
- **The agent**: the store built-ins take `agent` (the owner's `prj_…` id);
  `storeList` without a store adds `shared` (agent id, name, store,
  access). A write through a share is the grantee's `run:<id>`. A write the
  share does not allow answers `forbidden` (new code, 403).
- **MCP**: the store tools take `owner`; `store_list_stores` adds `shared`.
  Both gates apply: the capability (`store.read` / `store.write`) and the
  share. An approval card names the owner's store.
- **REST** (bots-worker, forwarded by api-edge): `GET …/datastore` lists
  the agent's own stores (`access: "own"`) then the ones shared with it
  (`owner: {id, name}`, `access`). `GET|PUT|DELETE
  …/{store}/shares[/{agent}]` (`bot.config.write`) share with another
  agent of the org, change the access or revoke, audited on the owner as
  `datastore.share.granted|revoked` (an unchanged PUT is not). Deleting a
  store removes its shares. `GET …/{store}/changes?since&limit` (`run.read`)
  reads the DO's change log (new `changes` op): seq, key, op, version, who,
  when, never the value.
- **Archive**: `archiveProject` removes the agent's shares both ways;
  access already ignores archived agents.
- **SDK**: `client.datastore.shares`, `share`, `unshare`, `changes`;
  `stores` is typed as own-or-shared.
- **Tests**: db 649 (4 new: no share, read vs write, never manage, across
  orgs, revoke, listing, archive and store delete), agent-runtime 80 (3
  new: B reads A's shared store and its write is refused, an unknown agent
  id, the change log), agent-mcp 57 (1 new: the share and the capability
  must both allow, writes as the client, the card names the owner),
  bots-worker 46 (3 new: share routes audited, across orgs refused, the
  grantee's listing, revoke and store delete; permissions; changes),
  agent-core 51, SDK 135 (1 new), api-edge route table.

- **Stage**: the merge run (Orun 7V07SBJ7XP1ZP244VGHXDX73HC, 41 jobs)
  applied `410_agent_store_shares` on stage (`db-migrate.stage.migrate`:
  `applied: ["410_agent_store_shares"]`) and prod; the edge's health is
  200 and `…/datastore/{store}/shares[/{agent}]` and `…/changes` answer
  401 without a key. The sharing demo is for a person (below).

### DS-8 — the console Data tab (#75)

- **Data tab** in the agent builder (`?tab=data`), between Versions and
  MCP access, laid out for desktop and phone
  (`components/agents/builder/data.tsx`, model in `data-model.ts`):
  - the agent's stores with item counts, and its usage against the plan
    (stores, bytes, items; a bar on the tightest limit);
  - an item table per store with a key-prefix search and Load more (the
    list cursor), each row with a value preview, version, writer and time;
  - a JSON editor: a save sends the version it opened as If-Match
    (If-None-Match: * for a new item); a 409 keeps the person's edit and
    shows what the item is now, with Reload theirs; delete sends If-Match
    too;
  - Export NDJSON (`<agent>-<store>.ndjson`), Delete store, New store;
  - Shared with: the agents a store is shared with, share (read or read
    and write) with another agent of the org, revoke;
  - Recent changes: the last 20 entries of the change log, without values;
  - stores other agents shared with this one, linking to the owner's
    page (`?tab=data`), where a person works with them.
- **Viewers** (no `bot.config.write`) see stores, items, values and
  changes, and get no create, edit, delete or share controls; the share
  list is not fetched for them.
- **API**: the store listing's meta carries `canWrite` and the plan's
  `limits` (bots-worker); `client.datastore.storesOverview` reads them.
- **Tests**: web-console-next 375 (8 new in `data-tab.test.ts`, through
  the real SDK and `wrap`: stores and usage from the API, items and paging,
  If-Match / If-None-Match on save, a 409 shown as a conflict, editor
  validation, viewer and shared-store controls, NDJSON export), bots-worker
  (1 new: the listing's `canWrite` and `limits`), SDK 137 (2 new).
- **Stage**: the merge run (13 checks) deployed bots-worker, the SDK and
  the console to stage and prod. The stage console's agent page chunk
  carries the Data tab (`Export NDJSON`); the store listing answers 401
  without a session. The edit-then-ask demo needs a console sign-in and is
  for a person (below).

### DS-9 — a JSON Schema per store (#76)

- **Catalog**: migration `420_agent_store_schemas` adds `schema_json`
  (≤ 16 KB) and `schema_version` (0, up on every change) to
  `agent_stores`; `setSchema` sets or clears it.
- **The check** (`@saas/agent-core/datastore`, `schema.ts`): draft
  2020-12 with `@cfworker/json-schema` (no eval). A schema is an object or
  a boolean, at most 16 KB, of no other draft, with known `type` names,
  and must compile (an unresolved `$ref` is refused). A refused value is
  `schema_invalid` (new code, 422) with the first three errors as
  `{path, message}`: the leaves ("/day: does not match any of …"), not
  "property day does not match".
- **The DO** checks every put and update after the merge, on what it
  would store. Every write carries the catalog's `schema_version`
  (`prepareStoreCall` → `doWriteFields`, and bots-worker's routes); when
  it differs from the DO's copy in `meta`, the DO reads the schema from D1
  before the write. A new op, `check_schema`, counts the live items a
  schema would refuse (with up to 10 examples) without changing them.
  Deleting a store forgets its schema.
- **REST**: `PATCH …/datastore/{store}` takes `schema` (null clears it)
  beside `description`. Setting one runs `check_schema` first, saves it
  whatever it finds (only new writes are checked), answers `schemaCheck`
  and is audited (`datastore.store.updated` with `schemaVersion` and
  `failing`). A store shows `schema` and `schemaVersion`. A grantee never
  sets one (`manage`).
- **SDK**: `updateStore(…, { schema })` answers `schemaCheck`.
- **Console**: the Data tab's Schema card edits the schema (empty removes
  it), says how many items do not fit, and a save the schema refuses shows
  its errors beside the edit. A viewer sees the schema read-only.
- **Tests**: agent-core 55 (4 new: shape, size, drafts, types, `$ref`,
  leaf errors, three at most), agent-runtime 83 (3 new, through the store
  built-ins, the catalog and the DO: a valid write, an invalid put and an
  update invalid after the merge, a changed and a cleared schema applying
  on the next write, `check_schema` and the 16 KB / compile refusals), db
  651 (migration 420 keeps every store; `setSchema` versions), bots-worker
  16 (2 new: set, check, audit, `schema_invalid` on PUT and PATCH, clear,
  16 KB, a viewer), SDK 138 (1 new), web-console-next 378 (3 new).
- **Stage**: the merge run (Orun run `232HY3P5XBCAY180ZB4C8GP6SQ`, 46
  jobs) applied `420_agent_store_schemas` on stage, then prod; the edge's
  health answers 200 and `PATCH …/datastore/{store}` answers 401 without a
  session. Setting a schema in the console is for a person (below).

### DS-10 — store changes as relay events (#77)

- **Catalog**: migration `430_agent_store_watches` adds
  `agent_store_watches` (relay, owner agent, store, prefix, 7-day expiry)
  and rebuilds `agent_relay_events` to allow kind `store` and to add
  `collapse_key`. Every row keeps its `seq` (cursors and `delivered_seq`
  still hold) and the next seq continues after the last.
- **MCP** (`watches.ts`): `store_watch({agent?, store, prefix?, relay?,
  owner?})` and `store_unwatch({watch})` under `store.read`, counted in
  the 120-a-minute store limit and recorded as runs. A watch needs read
  access to the store (the agent's own, or one shared with it) and one of
  the connection's open or paused relays for that agent (named, or the
  only one). At most 5 per relay; the same relay, store and prefix again
  restarts its 7 days. `relay_end` removes the relay's watches and says
  how many (`unwatched`).
- **The DO** writes the events itself, after a put, update or delete
  commits: one `store` event per open or paused relay with a matching
  watch, whose prefix the key has, unless that relay's connection made the
  write (`by = mcp:mcc_…`). The text is `{owner, store, key, op, version,
  by}`, never the value. An undelivered event for the same key is
  replaced, so quick changes collapse into the latest; the event ends the
  relay's current wait like a reply. Whether anything watches a store is
  read from D1 at most once a minute (a new `watches_changed` op, sent by
  store_watch, store_unwatch and relay_end, drops that at once); a failure
  here is logged and never fails the committed write.
- **wait** shows `{relay, kind: "store", owner, store, key, op, version,
  by, note}`, the key inside `<untrusted>`, and says to read the item with
  `store_get`.
- **Tests**: db 658 (7 new: the 430 rebuild keeps every event and its seq
  and the seq continues; emit, never the writer's own relay, prefix,
  collapse until handed out, an ended relay, refresh, five per relay, a
  client's own watches only), agent-runtime 87 (4 new, through the store
  built-ins and the DO: put, update and delete each one event without the
  value; five quick updates one event at version 5; the watcher's own
  write and a key outside the prefix are quiet; a refused write and an
  ended relay emit nothing), agent-mcp 59 (2 new, over `/mcp`: watch,
  another connection's five writes come back from `wait` as one event
  without the value, `relay_end` ends the watch; unwatch only one's own;
  a store not shared is refused).
- **Stage**: the merge run (Orun run `6046YW9CGR7PFSVSDCW60HHWD2`, 32
  jobs) applied `430_agent_store_watches` on stage, then prod, and
  deployed agent-runtime and agent-mcp; the edge's health answers 200 and
  the store listing 401 without a session. A relay watching `drafts` and a
  change made in the Data tab needs a Claude session, Slack and a console
  sign-in: it is for a person (below).

### DS-11 — docs, the program-ops guide, the status (this PR)

- **User guide** (`docs/agentdesk/user-guide.md`): section 9, Datastore —
  the model, the agent's tools, the Data tab, the MCP capabilities and
  watches, sharing, the untrusted rule and no secrets, and the limits by
  plan; section 6's capability table gains the two datastore rows.
- **Architecture** (`apps/agent-runtime-worker/docs/architecture.md`):
  AgentStore — the door, the caller's half, the DO's tables and ops, the
  order of a write, and what happens after the commit.
- **`program-ops-guide.md`**: moving sourceplane/program-ops' `[ops]` CRM
  notes to `drafts` (`draft:<thread>:<n>`), `processed_mail` (90-day TTL)
  and `settings` (`last_digest_date`), with `store.write` on Allow,
  compare-and-set at each step and a one-off, re-runnable import. The
  change itself is made in sourceplane/program-ops.
- **README**: status Shipped; the guide joins the read order.

## The epic, as shipped

Every milestone is merged and checked on stage: DS-1 to DS-11, PRs #68 to
#78. Migrations 390, 400, 410, 420 and 430 are applied on stage and prod;
the AgentStore DO is bound in agent-runtime-worker for every environment.
What a person still needs to try (a console sign-in, Slack or a Claude
session) is listed below; nothing in it was faked.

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
- **DS-5: the caller was duplicated** (`mcpStoreCall` repeating the
  runtime's `agentStoreCall`) because DS-5's contract did not touch
  agent-runtime-worker. DS-7 folded both into `prepareStoreCall` in
  `@saas/db`; MCP still reaches the DO over `/internal/store`.
- **DS-5: the MCP writer is `mcp:mcc_<client id>`** (the client's public
  id), not a raw uuid, so the console can link it.
- **DS-5 / DS-7: over MCP the owner of a shared store is `owner`**, since
  the MCP tools already use `agent` for the agent the client acts as.
- **DS-6: the console's approvals list is the MCP tab's "Waiting for
  you".** The `review/approval` page only routes a Slack card's "Review in
  agentdesk" link to that tab, so it needed no change.
- **DS-6: the stage demo needs a person** (a Slack workspace, a Claude
  session with an agent MCP key and someone in `#agentdesk-admins`); it is
  written down below, not run.
- **DS-5: the 120-a-minute limit is counted from `agent_run_steps`** (the
  MCP run log), not a new counter table.

- **DS-7: no database trigger removes shares on archive.** The migration
  runner splits statements on `;`, so a trigger body cannot be applied;
  `archiveProject` deletes them instead, and the access check ignores
  inactive agents, so a share left behind grants nothing.
- **DS-7: a new error code, `forbidden` (403)**, for a write a read share
  does not allow; `not_found` stays for no share at all, so a grantee
  learns nothing about stores it was not given.
- **DS-7: the REST item routes stay the owner's.** A person works with a
  shared store on the owning agent's page; the grantee's listing links
  there by `owner.id`. The console's approval lines (DS-6) do not yet name
  the owner of a shared store; the Slack card does.
- **DS-7: `changes?since` is a change number (seq)**, not a time: the
  answer's `next` is passed back. Without `since`, the newest `limit`.

- **DS-8: bots-worker's store listing gained `meta.canWrite` and
  `meta.limits`**, outside DS-8's affects (`apps/web-console-next`,
  `packages/sdk`): the console has no other way to know the caller's
  permission on an agent or the plan's datastore limits.

- **DS-9: `DatastoreStore` gained `schema` and `schemaVersion`, and
  `DatastoreSchemaCheck` is new, in `packages/contracts`** (outside DS-9's
  affects): AGENTS.md puts every API shape there.
- **DS-9: the lockfile took more than the new package.** `pnpm add
  @cfworker/json-schema` also wrote a few optional platform packages the
  committed lock lacked (`@emnapi/*`, `@napi-rs/*`, `node-liblzma`); pnpm
  wrote it, as AGENTS.md asks.
- **DS-9: `apps/agent-mcp-worker` passes the schema version** (one line,
  `doWriteFields`), outside DS-9's affects: without it a write over MCP
  would go unchecked after a schema change until another door wrote.
- **DS-9: a schema check is a DO op (`check_schema`)**, not done by
  bots-worker on the items it lists: the DO reads its items without
  paging them over the wire.

- **DS-10: the DO finds the watches itself.** Design §10 has the catalog
  row flag a watched store and each caller pass the watch list with the
  write. Instead the DO asks D1 whether the store is watched (cached a
  minute, dropped by `watches_changed`) and writes the events after the
  commit. Every write reaches the DO, so writes from the console's Data
  tab (bots-worker, outside DS-10's affects), the runtime and MCP are all
  covered, and no caller changed.
- **DS-10: one event per relay, not per watch**, and the text also names
  the store's `owner`, so a relay watching a shared store and its own one
  of the same name can tell them apart.
- **DS-10: the key in `wait` is wrapped in `<untrusted>`**: anyone with
  write access chooses it.

## For a person to try on stage

The epic's three demos, in short (details in the entries below):

1. **An agent remembers a value across threads.** Grant an agent
   `storeGet` and `storePut` and publish. In one Slack thread, tell it
   "remember that the release is on Friday" (it calls `storePut` on
   `settings/release_day`). In a new thread, ask "when is the release?":
   it calls `storeGet` and answers Friday. The Data tab shows the item.
2. **A Claude session writes an item through the connector.** Connect
   Claude Code to the agent's MCP URL and ask it to save
   `release_day = Friday` in `settings`. Approve the card in Slack (or set
   Change the datastore to Allow first). `store_get` returns it with
   `updatedBy: mcp:mcc_…`.
3. **Agent B reads agent A's shared store.** On A's Data tab, share
   `drafts` with B, Read. Grant B `storeGet`. In B's playground, ask for
   the item in A's `drafts`: it calls `storeGet` with `agent` and answers.
   A write is refused `forbidden`; after Revoke, `not_found`.

- **DS-10, watching a store**: connect Claude Code to an agent's MCP URL
  (with `store.read` on), ask it to "use the agentdesk relay" to start a
  relay, then to `store_watch` the `drafts` store and `wait`. In the stage
  console's Data tab, open the same agent's `drafts` and save an item:
  `wait` returns `{kind: "store", store: "drafts", key, op: "put",
  version, by: "user:…"}` without the value, and Claude reads the item
  with `store_get`. Save it five times quickly: one event, at the last
  version. End the relay: further saves reach nothing.
- **DS-9, schemas**: in the stage console's Data tab, open `settings`,
  set the schema `{"type":"object","required":["day"],"properties":{"day":{"enum":["Mon","Tue","Wed","Thu","Fri"]}}}`:
  it says how many items do not fit. Save `{"day":"Sunday"}` on an item:
  the editor shows `/day: Instance does not match any of …` and nothing is
  saved. In the playground ask the agent to remember that the release is
  on Sunday: `storePut` answers `schema_invalid` with the same error and
  the agent says so.
- **DS3 demo, the Data tab (DS-8)**: sign in to the stage console, open
  an agent that has `storeGet` granted, then its Data tab. Add a store
  `settings`, New item `release_day` with `"Friday"`, Save (v1). In the
  playground ask "When is the release?": the run calls `storeGet` and
  answers Friday. Edit it to `"Monday"` in a second tab and save; save the
  first tab's stale edit: it shows "Changed since you opened it: it is now
  at version 2". Export NDJSON downloads one line. As a viewer, the same
  tab shows the item with no Save, Delete or Share.
- **DS3 demo, sharing (DS-7)**: with a stage API key that has
  `bot.config.write` on agent A (`$A`) and agent B (`$B`):
  `PUT $EDGE/v1/organizations/$ORG/projects/$A/datastore/drafts/items/int-229 {"value":{"text":"hello"}}`;
  `PUT …/projects/$A/datastore/drafts/shares/$B {"access":"read"}` → 201.
  `GET …/projects/$B/datastore` lists `drafts` with `owner.id = $A`,
  `access: read`. Grant agent B `storeGet`, `storeList` and `storePut` in
  the console; in B's playground ask "What is in agent $A's drafts store,
  key int-229?": it calls `storeGet` with `agent` and answers hello. Ask it
  to change that item: `storePut` answers `forbidden` (read-only). `DELETE
  …/drafts/shares/$B`, ask again: `not_found`.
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
