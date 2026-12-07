# agent-runtime-worker — architecture

1. **POST /internal/turn** (from slack-gateway) → the thread's ThreadAgent: the turn is inserted into the object's `turns` FIFO (deduped on the Slack event ts) and an alarm is set; the call returns 202 at once.
2. **alarm()** drains up to 10 turns in order: decrypt the installation's bot token (vault), load the config (first turn pins it: stage → draft, prod → published), read the thread from Slack once on a cold start, post a placeholder with the bot's name/icon (chat:write.customize), stream text into it with chat.update every ~1.2 s, run the loop (engine.ts → @saas/agent-core runAgent with the bot's compiled grants), write the final reply, store both messages, compact past 40 messages into a bounded digest.
3. **engine.runTurn** records agent_runs + agent_run_steps (redacted I/O), usage (agent_runs, agent_tokens_in/out, agent_tool_calls) and a bot.run.completed audit event.
4. **POST /internal/playground** (from bots-worker) runs the same engine on the draft config without Slack.

Idle threads delete their storage 30 days after the last turn (alarm).

## AgentStore: the agent's datastore (agentdesk-agent-datastore)

One SQLite Durable Object per agent (`AGENT_STORE`, class `AgentStore` in `src/agent-store.ts`, named `<org_id>:<project_id>`) holds the agent's datastore items. D1 holds only the catalog: `agent_stores` (name, description, schema and its version, usage summary), `agent_store_shares` and `agent_store_watches`.

**The door.** `POST /internal/store` takes `{orgId, projectId, op, …}` and forwards it to the agent's AgentStore with the tenant. Three callers use it: this worker's own store built-ins (`src/datastore.ts`), bots-worker's REST routes (the console, SDK and API), and agent-mcp-worker's `store_*` tools.
- Before it calls, each caller runs `prepareStoreCall` (`@saas/db/agents`). It checks access (the agent's own store, or a share), creates the catalog row before a first write, applies the plan's limits and the monthly write quota, and reads the schema version.
- The caller passes `{limits, schemaVersion}` with a write. If the DO refuses, the caller undoes a catalog row it just made (`undoStoreCall`).

**Inside the DO.** The tables are:
- `items`: store, key, JSON value, version, `updated_by`, `expires_at`;
- `changes`: the change log. It never holds values, and it is pruned after 7 days or 10,000 rows;
- `stores`: per-store counts and bytes, and a half-done delete;
- `meta`: the tenant, schema copies, and usage not yet flushed.

The ops are `get`, `list`, `put`, `update`, `delete`, `stores`, `changes`, `create_store`, `delete_store`, `check_schema` and `watches_changed`. A write:
1. checks the key, the size, the secret check and the per-agent rate (20 a second, bursts of 100);
2. applies compare-and-set (`ifVersion`; `0` means only if absent);
3. merges, for an update;
4. checks the store's JSON Schema, reloading it from D1 when `schemaVersion` differs from its copy;
5. checks the limits;
6. commits the item and one change row.

**After the commit**
- A put, update or delete writes `store` relay events to D1 for the relays watching the store. Whether a store is watched is read at most once a minute; `watches_changed` clears that cache. The events go through `emitStoreEvents`, which skips the writer's own connection and collapses repeats on one key. An error here is logged and never fails the write.
- Usage (reads, writes, bytes) is flushed to metering once a minute.
- An alarm deletes expired items and finishes a large `delete_store`.

**Values reaching a model** are wrapped as untrusted by the store tools (`@saas/agent-core/tools/store`). The DO stores and returns plain JSON.
