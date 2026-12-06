# agentdesk-agent-datastore — implementation plan

Milestones land in order. Each task is one pull request: `pnpm typecheck`,
the touched packages' tests, merged when green, verified on stage after the
deploy, then the next task starts. The last task of a milestone updates
IMPLEMENTATION-STATUS. Schema changes are new numbered
migrations in `packages/db/src/migrations/NNN_name/`, registered in
`packages/db/src/manifest.ts` with their checksum. A new binding goes in
the worker's `wrangler.template.jsonc` (dev, stage and prod) and renders
through `tooling/wire`.

**Sequencing.** DS-2 builds the DO with no callers. DS-3 puts the catalog,
limits and the REST door in front of it. DS-4 gives it to the agent. MCP
(DS-5, DS-6) reuses DS-3's access path and DS-4's untrusted wrapping.
Sharing (DS-7) extends the one access check every caller already uses, so
it lands after both doors exist. The console page (DS-8) needs sharing to
show it. Schemas (DS-9) and events (DS-10) change the DO's write path, so
they come last, before the docs (DS-11).

## DS0 — the spec (DS-1)

This doc set and `tasks/DS-1…DS-11`.

**Done when** the files are on `main`.

## DS1 — the store and built-in tools

### DS-2 — the AgentStore Durable Object

`packages/agent-core/src/datastore/`: name and key rules, value size, JSON
Merge Patch, increment and append at paths, the `where` compiler (bound
parameters only), cursors, the secret check (design §3, §12). The
`AgentStore` class in `apps/agent-runtime-worker/src/agent-store.ts` with
SQLite tables `items`, `changes`, `meta`; get, put, update, delete, list,
stores, delete-store; compare-and-set; expiry and change-log pruning by
alarm; the per-agent write rate; limits passed in by the caller. Binding
`AGENT_STORE` and a `v2` DO migration (`new_sqlite_classes: ["AgentStore"]`)
in `wrangler.template.jsonc` for every env. `POST /internal/store` on the
worker, and `/health` reports `store: true`.

**Done when**
- tests: put / get / update / delete / list round-trip; `if_version` conflicts return the current version; `if_version: 0` only creates; increment and append are atomic and refuse wrong types; `where` and `prefix` filter and page with a cursor; the 1,000-row scan stops with a cursor; expired items read as absent and the alarm deletes them; over-size values, over-limit counts and secret-looking values are refused
- `tooling/wire` renders the binding for dev, stage and prod
- on stage, `/health` shows the store bound

### DS-3 — catalog, REST routes, limits, metering, SDK

Migration `390_agent_datastore`: `agent_stores` (design §2). Repository
`packages/db/src/agents/datastore.ts` with `checkStoreAccess` (own only for
now) and catalog writes. Entitlements `limit.datastore_*` in
`apps/billing-worker/src/plan-catalog.ts`, materialized for existing orgs
the way plan rows already are. Metrics `datastore_reads` and
`datastore_writes`, flushed by the DO's alarm. Routes on `bots-worker`
(design §8, without shares and changes), forwarded by
`apps/api-edge/src/agents-facade.ts`; audit events for people's changes.
The usage summary written back to `agent_stores`. `packages/sdk/src/datastore.ts`.

**Done when**
- tests: creating, listing and deleting stores; item routes with `If-Match` and `If-None-Match: *`; a viewer can read and cannot write; a write over a plan limit is `quota_exceeded`; the monthly write quota is checked; every person's change writes an audit event without the value; usage reaches `agent_stores` after the alarm; metering records are idempotent per flush
- SDK tests: get, put with `ifVersion`, update, delete, list iterates cursors, export
- on stage, `curl` with an API key creates a store, puts an item and reads it back

### DS-4 — the store built-in tools

`storeGet`, `storePut`, `storeUpdate`, `storeDelete`, `storeList` in
`BUILTIN_TOOL_NAMES` / `BUILTIN_TOOL_DESCRIPTIONS`
(`packages/agent-core/src/refs.ts`) and `builtinTools`
(`packages/agent-core/src/tools/builtins.ts`), wired in
`apps/agent-runtime-worker/src/engine.ts` for Slack turns and the playground.
Results wrapped with `untrusted()`. Granted per tool; the builder's tool
list shows them. `agent-mcp-worker` leaves them out of the `tools.use`
re-export.

**Done when**
- tests: an ungranted store tool is not offered; granted, it writes with `updated_by = run:<id>`; a result is inside `<untrusted>`; `approve` mode asks first like other built-ins; a write to an unknown store creates it; MCP `tools/list` never shows `storeGet` and the rest
- on stage (the DS1 demo): in the playground, thread 1 "remember that the release is on Friday" calls `storePut`; a new thread "when is the release?" calls `storeGet` and answers Friday

## DS2 — MCP access

### DS-5 — MCP store tools and capabilities

Migration `400_mcp_store_capabilities` rebuilds `agent_mcp_capabilities`
so its CHECK allows `store.read` and `store.write`. `McpCapability`,
`MCP_CAPABILITIES` and `MCP_DEFAULTS` (`packages/db/src/agents/mcp.ts`) and
`McpCapabilityName` (`packages/contracts/src/agents.ts`) gain them, with
defaults read allow, write approve. Tools `store_list_stores`, `store_get`,
`store_list`, `store_put`, `store_update`, `store_delete` in
`apps/agent-mcp-worker/src/tools.ts` (design §5), calling the DO over
`AGENT_RUNTIME`. Results wrapped untrusted. Approve-mode writes become
approvals and cards (`postApprovalCard`) that show the change; approved,
they run with the asked `if_version`. 120 store calls a minute per client.
`agent_list` reports the two capabilities. The `initialize` instructions
gain one sentence on the datastore.

**Done when**
- tests: read tools work under allow and are hidden when off; a write in approve mode creates an approval and a card with the change, and applies on approve; a stale approval fails with `version_conflict`; a write in allow mode applies at once with `updated_by = mcp:<client>`; the 121st call in a minute is refused; another org's client cannot reach the store
- the migration keeps every existing capability row

### DS-6 — console capability toggles and the demo

The MCP tab (`apps/web-console-next/src/components/agents/builder/panels.tsx`)
lists "Read the datastore" and "Change the datastore" with Off / Allow /
Ask first, and the hint that bookkeeping relays need Allow. The approval
review page and the console approvals list render a store change as store,
key and value or patch.

**Done when**
- console tests: the toggles render with their defaults and save; a store approval renders its change
- on stage (the DS2 demo): a Claude session through the connector calls `store_put` on `settings/release_day`; it is approved in `#agentdesk-admins`; the agent, asked in Slack, reads it with `storeGet` and answers

## DS3 — sharing and the console page

### DS-7 — sharing a store with another agent

Migration `410_agent_store_shares` (design §7). `checkStoreAccess` answers
own / shared-read / shared-write / denied. Share routes on `bots-worker`,
audited. The built-ins take `agent`, the MCP tools take `owner`;
`storeList` / `store_list_stores` include stores shared with the agent,
marked with their owner and access. Changes route `GET …/changes?since`
reading the DO's change log.

**Done when**
- tests: no share means denied; read lets get and list and refuses writes; write lets put, update and delete and never deletes the store or shares it on; a share across orgs is refused; revoking takes effect on the next call; over MCP both the share and the capability must allow; sharing and revoking are audited
- on stage (the DS3 demo): agent A shares `drafts` read-only with agent B; B, asked in the playground, reads an item from A's `drafts`; B's attempt to write is refused

### DS-8 — the console Data tab

A **Data** tab in the agent builder (`Tab` in
`apps/web-console-next/src/components/agents/builder/builder.tsx`), on
desktop and phone: stores with counts and size against the plan, create and
delete; an items table with prefix search and paging; a JSON editor that
saves with `If-Match` and shows a conflict with a reload; delete with
confirm; export to NDJSON; the shares panel; recent changes. Viewers see it
read-only.

**Done when**
- console tests: the stores and items render from the API (unit-tested model); saving sends `If-Match`; a 409 shows the conflict; a viewer sees no edit controls; export downloads NDJSON
- on stage, the tab shows the DS3 demo's stores and an edit made there is read by the agent

## DS4 — schemas, events, adoption

### DS-9 — per-store JSON Schema

Migration `420_agent_store_schemas`: `schema_json`, `schema_version` on
`agent_stores`. `@cfworker/json-schema` in the DO; the DO reloads the
schema when the caller's `schema_version` differs. `PATCH …/datastore/{store}`
sets or clears it, reporting how many existing items fail. The Data tab
edits it.

**Done when**
- tests: a valid write passes; an invalid put and an update that becomes invalid after the merge are refused with `schema_invalid` and the errors; a changed schema applies on the next write; a schema over 16 KB is refused; setting a schema reports failing items
- on stage, a store with a schema refuses a bad value from the console and from an agent

### DS-10 — store changes as relay events

Migration `430_agent_store_watches`: `agent_store_watches`, and
`agent_relay_events` rebuilt to allow kind `store`. MCP tools `store_watch`
and `store_unwatch`. The caller passes the store's watches to the DO; the
DO writes `store` events after the commit, skipping the writer's own
client, collapsing repeats on one key. `wait` renders them (design §10).

**Done when**
- tests: a watched change becomes one `store` event that `wait` returns; the watcher's own write does not; a prefix filters; five quick writes on one key give one event; a watch ends with its relay; the event never carries the value; the rebuild keeps every relay event
- on stage (the DS4 demo): a relay watches `drafts`; someone edits a draft in the Data tab; the session's `wait` returns the change

### DS-11 — docs, the program-ops guide, the status

`docs/agentdesk/user-guide.md` gains a Datastore section (the model, the
tools, capabilities, limits, sharing and the untrusted rule), and
`apps/agent-runtime-worker/docs/architecture.md` describes `AgentStore`. A guide, `specs/epics/agentdesk-agent-datastore/program-ops-guide.md`,
describes moving program-ops' `[ops]` CRM notes to stores (`drafts` keyed
`draft:<thread>:<n>`, `processed_mail` with a 90-day TTL, `settings` with
`last_digest_date`), compare-and-set for each step, and a one-off import of
the existing notes. The change itself is made in sourceplane/program-ops,
not here. IMPLEMENTATION-STATUS is written as shipped.

**Done when**
- the user-guide section, the architecture note and the guide are on `main`
- IMPLEMENTATION-STATUS records what shipped and every departure from this design
