-- 420_agent_store_schemas: a JSON Schema per store (DS-9).
--
-- Context: agents
-- Epic: agentdesk-agent-datastore (DS4, design §9) — a store may carry a
--       JSON Schema (draft 2020-12, at most 16 KB), checked inside the
--       agent's AgentStore on every put and update after the merge.
--       schema_version goes up on every change; each call carries it and
--       the DO reloads the schema from here when its copy is older.
--       Setting a schema checks existing items first but does not change
--       them: only new writes are checked.

ALTER TABLE agent_stores ADD COLUMN schema_json TEXT CHECK (schema_json IS NULL OR length(schema_json) <= 16384);
ALTER TABLE agent_stores ADD COLUMN schema_version INTEGER NOT NULL DEFAULT 0;
