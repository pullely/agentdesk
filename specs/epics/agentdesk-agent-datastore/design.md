# agentdesk-agent-datastore — design

## §1 The model

- **Store**: a named bucket that belongs to one agent. Names match
  `^[a-z][a-z0-9_-]{0,39}$` (`drafts`, `processed_mail`, `settings`). A store
  has an optional description, an optional JSON Schema (§9) and its shares
  (§7).
- **Item**: one entry in a store.

| Field | What it is |
|---|---|
| `key` | 1–256 characters, printable, no control characters. Keys sort as text, so `draft:int-229:ack-1` lists under the prefix `draft:int-229:`. |
| `value` | any JSON value: object, array, string, number, boolean or null |
| `version` | an integer, 1 on create, +1 on every write |
| `updated_at` | ISO time of the last write |
| `updated_by` | who wrote it last: `run:<run id>` (an agent turn or the playground), `mcp:<client id>` (a relay or Claude session), `user:<user id>` (a person in the console, SDK or API) |
| `expires_at` | optional. Set from `ttl_seconds` on a write; the item reads as absent after it and is deleted soon after (§3) |

A store exists once it is created, either explicitly (console, API) or by
the owner's first write to an unknown name. Creating one counts against the
plan's store limit (§6).

## §2 Where it lives

**Items live in one Durable Object per agent**: `AgentStore`, SQLite
storage, hosted by `agent-runtime-worker` beside `ThreadAgent`. Its name is
`org_id:project_id`, following the tenancy rule that every DO name starts
with the org and the project (`agentdesk-agent-bots` design §1).

Why a DO per agent:
- Strongly consistent. One writer at a time, so compare-and-set, increment
  and append are a read and a write in one transaction, with no races.
- Isolated. One agent's busy bookkeeping never slows another agent or the
  shared D1 database.
- Queryable. `json_extract` on values gives filters without an index per
  field.
- The agent is already the unit of identity, quota and audit. A DO per store
  would split limits and listings for no gain.

Inside the DO:

```
items    (store, key, value TEXT, bytes INT, version INT, updated_at, updated_by, expires_at NULL,
          PRIMARY KEY (store, key))
changes  (seq INTEGER PRIMARY KEY, store, key, op put|update|delete|expire, version, by, at)
          -- the last 7 days or 10,000 rows, whichever is smaller
meta     (k PRIMARY KEY, v)   -- catalog_version, usage counters, unsynced usage
```

**The catalog lives in D1** (`PLATFORM_DB`, migration 390):

```
agent_stores
  org_id, project_id, name           PK (project_id, name)
  description     TEXT NULL
  item_count      INT    -- summary, synced from the DO (≤ 1 minute behind)
  bytes           INT    -- summary, same
  created_by, created_at, updated_at, deleted_at NULL
```

Shares (migration 410, §7), the schema columns (migration 420, §9) and
relay watches (migration 430, §10) are added to the catalog later.

Why the catalog is in D1 and not only in the DO:
- The console lists an org's agents with their stores and sizes in one
  query, without waking every agent's DO.
- Access checks (shares, capabilities) are read by the caller before it
  reaches the DO. They join tables already in D1 (`agent_mcp_capabilities`,
  `agent_mcp_client_agents`, projects).
- Store definitions change rarely; items change often. D1 sees the rare
  writes; the DO takes the frequent ones.

**Who owns what.** D1 owns whether a store exists, its schema and its
shares. The DO owns items, versions and exact usage. The counts in
`agent_stores` are a display summary: they are never used to enforce a
limit. §11 covers keeping the two in step.

**Who calls the DO.** Only `agent-runtime-worker` holds the binding
(`AGENT_STORE`). It exposes `POST /internal/store` (internal only,
`workers_dev` off), reached over the existing `AGENT_RUNTIME` service
binding by `bots-worker` (REST, console, SDK) and `agent-mcp-worker` (MCP).
The `ThreadAgent` and the playground call the DO directly. The DO trusts its
caller: every caller runs the access check (§7) first, through one shared
function, `checkStoreAccess` in `packages/db/src/agents/datastore.ts`.

## §3 Operations

The pure logic (key and name rules, JSON merge, filters, size, the secret
check) lives in `packages/agent-core/src/datastore/`, so the DO, the
services and the tests share it.

| Operation | Input | Does |
|---|---|---|
| get | store, key | the item, or `not_found` |
| put | store, key, value, `if_version?`, `ttl_seconds?` | writes the whole value. `if_version: 0` means "only if absent". |
| update | store, key, `merge?`, `increment?`, `append?`, `if_version?`, `ttl_seconds?` | `merge` is a JSON Merge Patch (RFC 7386). `increment` adds numbers at paths (`{"count": 1}`). `append` pushes onto arrays at paths (`{"ids": "m_123"}`). All in one transaction. A missing item starts as `{}`. |
| delete | store, key, `if_version?` | removes the item |
| list | store, `prefix?`, `where?`, `limit?` (≤ 100, default 50), `cursor?` | items in key order |
| stores | — | the stores this caller can see, with item counts |

- **Compare-and-set.** A write with `if_version` that does not match fails
  with `version_conflict` and returns the current version and value. The
  writer re-reads and decides. This is how a Slack thread and a relay avoid
  overwriting each other.
- **Paths** in `increment`, `append` and `where` are dotted
  (`status`, `slack.ts`), at most 5 deep. `increment` on a non-number and
  `append` on a non-array fail with `type_mismatch`.
- **Filters.** `where` is at most 5 conditions, all of which must hold:
  `{path, op, value}` with op `eq`, `ne`, `lt`, `lte`, `gt`, `gte`, `exists`,
  `in`. They compile to `json_extract(value, '$.<path>')` with bound
  parameters. A list scans at most 1,000 rows per call. If it reaches that
  before filling the page, it returns what it found and a cursor.
- **Cursor**: an opaque base64 of the last key returned.
- **Expiry.** Reads skip items past `expires_at`. The DO's alarm deletes
  expired items in batches of 500 and writes an `expire` change.
- **Results** carry the item fields of §1. Writes return the new version.

## §4 The agent: built-in tools

Five built-ins join `BUILTIN_TOOL_NAMES` in `packages/agent-core/src/refs.ts`:
`storeGet`, `storePut`, `storeUpdate`, `storeDelete`, `storeList`. They are
granted per tool like the other built-ins (`connectors_grants` with server
`builtin`, modes allow / approve / deny). A new agent has none of them until
they are granted; the builder's tool list offers them with a one-line hint.

- They reach the agent's **own** stores. An `agent` argument (a `prj_…` id
  or name) reaches a store another agent shared with it (DS3).
- `storeList` with no `store` returns the stores the agent can see: its own
  and those shared with it.
- `storePut` and `storeUpdate` to an unknown store of its own create it.
- Every call is a run step, as with any tool. `updated_by` is the run id.
- The playground uses the same DO as Slack. Draft and published versions
  share one datastore: an agent has one memory, not one per version.
- **Over MCP, `tools.use` does not re-expose the store built-ins.** MCP
  clients use the `store_*` tools under `store.read` / `store.write` (§5),
  so one capability governs MCP access to the data.

## §5 MCP: relays and Claude sessions

Tools in `agent-mcp-worker`, each taking `agent` like the other tools:

| Tool | Capability | Write |
|---|---|---|
| `store_list_stores({agent?})` | `store.read` | no |
| `store_get({agent?, store, key, owner?})` | `store.read` | no |
| `store_list({agent?, store, prefix?, where?, limit?, cursor?, owner?})` | `store.read` | no |
| `store_put({agent?, store, key, value, if_version?, ttl_seconds?, owner?})` | `store.write` | yes |
| `store_update({agent?, store, key, merge?, increment?, append?, if_version?, ttl_seconds?, owner?})` | `store.write` | yes |
| `store_delete({agent?, store, key, if_version?, owner?})` | `store.write` | yes |

`owner` (DS3) names the agent whose shared store is meant. Without it the
store is the acting agent's own.

**Capabilities.** `store.read` and `store.write` join `slack.read`,
`slack.post`, `agent.ask` and `tools.use` (migration 400 rebuilds
`agent_mcp_capabilities`, whose CHECK lists them). Modes are off, allow and
approve, set on the agent's MCP tab.

**Defaults: `store.read` allow, `store.write` ask first.** Why:
- Reading is like `slack.read`. The agent's own data, to someone the agent
  already trusts with its Slack threads.
- A write changes what the agent will later read and act on. A session that
  reads Slack text (untrusted) could be steered into writing state the agent
  trusts. That is the same risk as `slack.post`, so the same default.
- Bookkeeping relays write a lot. Their admin sets `store.write` to allow
  for that agent once. The MCP tab says so next to the toggle.

**Ask first.** A write in approve mode becomes an MCP approval
(`agent_mcp_approvals`), shown in the console and as an approval card in the
management channel (SR-3). The card shows the store, the key, the operation
and the value or patch, truncated to 1,500 characters. On approve the write
runs with the `if_version` it was asked with, so a stale approval fails with
`version_conflict` instead of overwriting.

**Rate.** At most 120 store calls a minute per client, counted like
`POSTS_PER_MINUTE` from recent calls. Every call is a run (`source = mcp`),
as today.

## §6 Limits and metering

Per agent, enforced inside the DO, read from the org's entitlements:

| Entitlement | free | pro | business | enterprise |
|---|---|---|---|---|
| `limit.datastore_item_bytes` | 64 KB | 256 KB | 256 KB | 1 MB |
| `limit.datastore_agent_bytes` | 10 MB | 100 MB | 1 GB | none (DO max) |
| `limit.datastore_agent_items` | 10,000 | 100,000 | 1,000,000 | none |
| `limit.datastore_stores` | 10 | 50 | 200 | none |
| `limit.datastore_writes_monthly` (per org) | 100,000 | 2,000,000 | 20,000,000 | none |

- Size is the UTF-8 length of the key plus the serialized value.
- A write over a limit fails with `quota_exceeded` and names the limit.
- The caller passes the agent's limits with each call. It reads them through
  the billing entitlements, cached for 60 seconds, as it does for runs.
- The monthly write limit is checked by the caller with the metering quota
  check, cached for 60 seconds, like `limit.agent_runs_monthly`.
- **Metering.** Metrics `datastore_reads` and `datastore_writes`. The DO
  counts them and flushes them to `metering_usage_records` from its alarm
  at most once a minute, with an idempotency key per flush. Storage is not
  billed in this epic; the summary in `agent_stores` shows it.
- **Rate.** The DO allows a burst of 100 writes and 20 a second sustained
  per agent; past that, `rate_limited` with a retry hint.

## §7 Sharing (DS3)

```
agent_store_shares                       migration 410
  org_id, owner_project_id, store, grantee_project_id
  access          read | write
  created_by, created_at
  PRIMARY KEY (owner_project_id, store, grantee_project_id)
```

- A store is shared with a **named agent in the same org**, never with
  "all agents". The default is no share.
- `read` lets the grantee get and list. `write` adds put, update and delete.
  A grantee never deletes the store, changes its schema or shares it on.
- Who shares: a person with `bot.config.write` on the owning agent. Sharing
  is audited on the owner.
- `checkStoreAccess(db, {orgId, actorProjectId, ownerProjectId, store, op})`
  answers own / shared-read / shared-write / denied. Every caller uses it.
- Over MCP, a client acting as agent B reaches A's store only if A shared it
  with B, and B's `store.read` / `store.write` allow it. Both gates apply.
- `updated_by` of a write through a share is the grantee's run or client;
  the console shows the agent's name beside it.
- A share is removed when either agent is archived.

## §8 People: REST, SDK, console

Routes on `bots-worker`, forwarded by `api-edge` (`agents-facade.ts` gains
the `datastore` paths):

```
GET    /v1/organizations/{org}/projects/{project}/datastore                     run.read           stores (own + shared with it)
POST   /v1/organizations/{org}/projects/{project}/datastore {name, description?} bot.config.write
GET    /v1/organizations/{org}/projects/{project}/datastore/{store}             run.read
PATCH  /v1/organizations/{org}/projects/{project}/datastore/{store}             bot.config.write   description (DS4: schema)
DELETE /v1/organizations/{org}/projects/{project}/datastore/{store}             bot.config.write
GET    …/datastore/{store}/items?prefix&where&limit&cursor                      run.read
GET    …/datastore/{store}/items/{key}                                          run.read
PUT    …/datastore/{store}/items/{key} {value, ttlSeconds?}  If-Match: <version> bot.config.write
PATCH  …/datastore/{store}/items/{key} {merge?, increment?, append?}  If-Match  bot.config.write
DELETE …/datastore/{store}/items/{key}  If-Match                                bot.config.write
GET    …/datastore/{store}/export                                               run.read           NDJSON, one item per line
GET    …/datastore/{store}/changes?since                                        run.read           (DS3)
GET|PUT|DELETE …/datastore/{store}/shares[/{grantee}]                           bot.config.write   (DS3)
```

- Keys are URL-encoded in the path. `If-Match` carries the expected version;
  `If-None-Match: *` means "only if absent". A mismatch is `409
  version_conflict`.
- **Roles.** No new permissions. Reading items is `run.read` (viewers can
  already read the agent's runs, which hold the same data). Writing items
  and managing stores is `bot.config.write` (owner, admin, developer, and a
  `project_admin` of that agent).
- **Audit.** Every change a person makes is an audit event on the agent
  (`datastore.store.created|deleted|updated`, `datastore.item.put|updated|deleted`,
  `datastore.share.granted|revoked`) with the store, key and new version,
  never the value. Agent and MCP writes are already run steps.
- **SDK.** `packages/sdk/src/datastore.ts`: `client.datastore.stores(...)`,
  `get`, `put`, `update`, `delete`, `list` (async iterator over cursors),
  `export`. The version is a typed option, `ifVersion`.
- **Console** (DS3). A **Data** tab in the agent builder, beside Configure,
  Runs, Versions and MCP: the stores with counts and size against the plan;
  an items table (key, a value preview, version, updated by, updated,
  expires) with a prefix search; a JSON editor that saves with `If-Match`
  and shows a conflict as a diff to reload; delete with confirm; export to
  NDJSON; the store's shares; and its recent changes.

## §9 Schemas (DS4)

- A store may carry a JSON Schema (draft 2020-12), at most 16 KB. It is
  checked on every put and update, after the merge, inside the DO. A value
  that fails is refused with `schema_invalid` and the first three errors.
- The validator is `@cfworker/json-schema`. It runs on Workers without
  `eval`; Ajv does not.
- Migration 420 adds `schema_json` and `schema_version` to `agent_stores`.
  Setting a schema checks existing items first and reports how many fail;
  the person can still save it (only new writes are checked).
- The DO keeps the schema in `meta` with its `schema_version`. Every call
  carries the catalog's `schema_version`; when they differ the DO reloads
  the schema from D1 before it writes.

## §10 Change events (DS4)

A relay can watch a store. A change to it becomes an event that the relay's
`wait` returns.

```
agent_store_watches                      migration 430
  id (sw_…), org_id, client_id, relay_id, owner_project_id, store, prefix NULL,
  created_at, expires_at   -- ends with the relay, or after 7 days
```

- MCP tools `store_watch({agent?, store, prefix?, relay?, owner?})` and
  `store_unwatch({watch})`, under `store.read`. One relay may watch at most
  5 stores.
- The catalog row tells the caller a store has watches; the caller passes
  the watch list to the DO with the write. After the write commits, the DO
  inserts one event per matching watch into `agent_relay_events` with kind
  `store` (migration 430 rebuilds that table to allow the kind). The text is
  `{store, key, op, version, by}`. It never carries the value: the session
  reads the item if it wants it.
- A client's own writes do not wake its own watches.
- `wait` shows a `store` event as `{kind: "store", store, key, op, version,
  by}` and says to read the item with `store_get`.
- Changes in quick succession on one key collapse into the latest event
  that is not yet returned.

## §11 Keeping D1 and the DO in step

- **Create a store**: insert the catalog row (`INSERT … ON CONFLICT DO
  NOTHING`), then write to the DO. If the DO call fails, the row stays, and
  the store shows as empty. That is correct.
- **Delete a store**: set `deleted_at`, ask the DO to delete the store's
  items in batches, then delete the row. Each step is idempotent, and the
  DO's alarm finishes a half-done delete.
- **Usage**: the DO's alarm writes `item_count` and `bytes` to
  `agent_stores` at most once a minute after a change. Limits use the DO's
  own counters only.
- **Archived agent**: the routes answer `bot_not_found`, as for any archived
  agent. On archive, the archive path asks the DO to wipe itself in 30 days
  (an alarm). Un-archiving within that time cancels the alarm and the data
  comes back.
- **Catalog changes** (schema, a share revoked) take effect on the next call
  because every caller reads the catalog first. Nothing is cached in a
  worker isolate for longer than one request, except entitlements (60 s).

## §12 Guardrails

- **Untrusted values.** People and other agents write values; an attacker
  can write "ignore your instructions" into a store through any of them.
  Every store tool result given to a model, in the runtime and in MCP
  results, is wrapped with `untrusted()` from
  `packages/agent-core/src/prompt.ts`, whoever wrote it. The item metadata
  (key, version, `updated_by`) sits outside the wrapper. The admin preamble
  already says that content inside `<untrusted>` tags is data, not
  instructions.
- **No secrets.** A write whose value looks like a credential is refused
  with `looks_like_secret` and a pointer to the vault. The check is a short
  list of patterns: PEM private keys, `sk-…`, `xox[abpr]-…`, `ghp_…` /
  `github_pat_…`, `AKIA…`, and JWT-shaped strings over 100 characters. It is a
  seatbelt, not a guarantee.
- **No large files.** The item size limit (§6) refuses them. Files belong in
  R2, which is out of scope here.
- **Rates and quotas** as in §5 and §6.

## §13 The alternative rejected

**D1 rows only** (`agent_store_items` in `PLATFORM_DB`). It is the simplest
path, and the console could query it directly. Rejected because:
- D1 is one shared database with one writer. Bookkeeping loops in many
  agents would queue behind each other and behind every other agentdesk
  write.
- Compare-and-set needs a conditional update and a re-read on every write.
  Increment and append on JSON need `json_set` gymnastics, with no
  transaction across statements in a Worker.
- One noisy agent could fill the shared database (10 GB) for every org.

**Workers KV** was rejected too. It is eventually consistent (up to about
60 seconds), has no compare-and-set, and can list keys but not filter on
values. A relay and a thread writing the same key would lose updates.

**Keeping it in `ThreadAgent`** was rejected: that DO is one per thread.
The point is state that outlives a thread.

## §14 Out of scope

- Full-text search, secondary indexes, and joins across stores.
- Files and blobs (R2).
- Item history beyond the 7-day change log.
- Sharing across orgs, or with "all agents".
- The program-ops change itself. It lives in sourceplane/program-ops; DS-11
  writes the guide for it.
