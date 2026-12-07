import type { SqlExecutor, SqlRow } from "../d1/executor.js";

// agentdesk-agent-datastore DS-3 — the catalog of an agent's datastore
// (design §2, §11). The items live in the agent's AgentStore Durable Object;
// D1 knows which stores exist, their description and a usage summary the DO
// writes back (≤ 1 minute behind, never used to enforce a limit). Every
// caller asks checkStoreAccess before it reaches the DO.

export interface AgentStoreRow {
  orgId: string;
  projectId: string;
  name: string;
  description: string | null;
  itemCount: number;
  bytes: number;
  usageSyncedAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export type StoreAccessOp = "read" | "write" | "manage";
/** own: the agent's own store. Shares (DS-7) add shared-read and shared-write. */
export type StoreAccess = "own" | "denied";

const s = (v: unknown) => (v === null || v === undefined ? null : String(v));
const now = () => new Date().toISOString();

const mapStore = (r: SqlRow): AgentStoreRow => ({
  orgId: String(r.org_id),
  projectId: String(r.project_id),
  name: String(r.name),
  description: s(r.description),
  itemCount: Number(r.item_count ?? 0),
  bytes: Number(r.bytes ?? 0),
  usageSyncedAt: s(r.usage_synced_at),
  createdBy: s(r.created_by),
  createdAt: String(r.created_at),
  updatedAt: String(r.updated_at),
  deletedAt: s(r.deleted_at),
});

/**
 * Who may do `op` on the store `store` of the agent `ownerProjectId`, acting
 * as the agent `actorProjectId` (for a person, the agent whose page they are
 * on). The owner must be an active project of the org. Until shares land
 * (DS-7) only an agent's own stores are reachable.
 */
export async function checkStoreAccess(
  db: SqlExecutor,
  q: { orgId: string; actorProjectId: string; ownerProjectId: string; store: string; op: StoreAccessOp },
): Promise<StoreAccess> {
  const { rows } = await db.execute(`SELECT 1 AS ok FROM projects_projects WHERE org_id = $1 AND id = $2 AND status = 'active'`, [q.orgId, q.ownerProjectId]);
  if (rows.length === 0) return "denied";
  return q.actorProjectId === q.ownerProjectId ? "own" : "denied";
}

export function createDatastoreRepository(db: SqlExecutor) {
  return {
    /** The agent's stores that are not being deleted, by name. */
    async listStores(orgId: string, projectId: string): Promise<AgentStoreRow[]> {
      const { rows } = await db.execute(`SELECT * FROM agent_stores WHERE org_id = $1 AND project_id = $2 AND deleted_at IS NULL ORDER BY name`, [orgId, projectId]);
      return rows.map(mapStore);
    },

    /** The store's row, including one being deleted (deletedAt set). */
    async getStore(orgId: string, projectId: string, name: string): Promise<AgentStoreRow | null> {
      const { rows } = await db.execute(`SELECT * FROM agent_stores WHERE org_id = $1 AND project_id = $2 AND name = $3`, [orgId, projectId, name]);
      return rows[0] ? mapStore(rows[0]) : null;
    },

    /** Insert the catalog row if it is not there (design §11: the row first, then the DO). */
    async createStore(input: { orgId: string; projectId: string; name: string; description?: string | null; createdBy: string | null }): Promise<{ store: AgentStoreRow; created: boolean }> {
      const at = now();
      const { rows } = await db.execute(
        `INSERT INTO agent_stores (org_id, project_id, name, description, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $6)
         ON CONFLICT (project_id, name) DO NOTHING RETURNING *`,
        [input.orgId, input.projectId, input.name, input.description ?? null, input.createdBy, at],
      );
      if (rows[0]) return { store: mapStore(rows[0]), created: true };
      return { store: (await this.getStore(input.orgId, input.projectId, input.name))!, created: false };
    },

    async updateStore(orgId: string, projectId: string, name: string, patch: { description: string | null }): Promise<AgentStoreRow | null> {
      const { rows } = await db.execute(
        `UPDATE agent_stores SET description = $4, updated_at = $5 WHERE org_id = $1 AND project_id = $2 AND name = $3 AND deleted_at IS NULL RETURNING *`,
        [orgId, projectId, name, patch.description, now()],
      );
      return rows[0] ? mapStore(rows[0]) : null;
    },

    /** Step one of a delete: the store disappears from listings at once. */
    async markDeleted(orgId: string, projectId: string, name: string): Promise<boolean> {
      const { rowCount } = await db.execute(
        `UPDATE agent_stores SET deleted_at = COALESCE(deleted_at, $4), updated_at = $4 WHERE org_id = $1 AND project_id = $2 AND name = $3 RETURNING name`,
        [orgId, projectId, name, now()],
      );
      return rowCount > 0;
    },

    /** Last step of a delete, once the DO holds none of its items; also undoes a create the DO refused. */
    async removeStore(orgId: string, projectId: string, name: string): Promise<void> {
      await db.execute(`DELETE FROM agent_stores WHERE org_id = $1 AND project_id = $2 AND name = $3`, [orgId, projectId, name]);
    },

    /**
     * The DO's usage summary (from its alarm). A store the DO knows and the
     * catalog does not — an agent's first write to a new name — gets its row;
     * a row being deleted is left alone.
     */
    async syncUsage(orgId: string, projectId: string, stores: Array<{ name: string; items: number; bytes: number }>): Promise<void> {
      const at = now();
      for (const st of stores) {
        await db.execute(
          `INSERT INTO agent_stores (org_id, project_id, name, item_count, bytes, usage_synced_at, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, NULL, $6, $6)
           ON CONFLICT (project_id, name) DO UPDATE SET item_count = excluded.item_count, bytes = excluded.bytes, usage_synced_at = excluded.usage_synced_at
           WHERE agent_stores.deleted_at IS NULL`,
          [orgId, projectId, st.name, st.items, st.bytes, at],
        );
      }
    },

    /** The org's datastore writes metered since `since` (ISO), for the monthly quota. */
    async writesSince(orgId: string, since: string): Promise<number> {
      const { rows } = await db.execute(
        `SELECT COALESCE(SUM(quantity), 0) AS n FROM metering_usage_records WHERE org_id = $1 AND metric = 'datastore_writes' AND recorded_at >= $2`,
        [orgId, since],
      );
      return Number(rows[0]?.n ?? 0);
    },
  };
}

export type DatastoreRepository = ReturnType<typeof createDatastoreRepository>;
