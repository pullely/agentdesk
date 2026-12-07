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
  /** The store's JSON Schema text (DS-9), or null for none. */
  schemaJson: string | null;
  /** Goes up on every schema change; 0 before the first. */
  schemaVersion: number;
}

export type StoreAccessOp = "read" | "write" | "manage";
/** own: the agent's own store; shared-read / shared-write: shared with it (DS-7). */
export type StoreAccess = "own" | "shared-read" | "shared-write" | "denied";
export type ShareAccess = "read" | "write";

/** Whether an access answer lets `op` through: a grantee never manages (deletes, shares on). */
export function storeAccessAllows(access: StoreAccess, op: StoreAccessOp): boolean {
  if (access === "own") return true;
  if (access === "shared-write") return op === "read" || op === "write";
  if (access === "shared-read") return op === "read";
  return false;
}

export interface StoreShareRow {
  orgId: string;
  ownerProjectId: string;
  store: string;
  granteeProjectId: string;
  access: ShareAccess;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A store shared with an agent, as its listings show it. */
export interface SharedStoreRow {
  ownerProjectId: string;
  ownerName: string;
  store: string;
  access: ShareAccess;
  description: string | null;
  itemCount: number;
  bytes: number;
}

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
  schemaJson: s(r.schema_json),
  schemaVersion: Number(r.schema_version ?? 0),
});

const mapShare = (r: SqlRow): StoreShareRow => ({
  orgId: String(r.org_id),
  ownerProjectId: String(r.owner_project_id),
  store: String(r.store),
  granteeProjectId: String(r.grantee_project_id),
  access: String(r.access) === "write" ? "write" : "read",
  createdBy: s(r.created_by),
  createdAt: String(r.created_at),
  updatedAt: String(r.updated_at),
});

/**
 * Who may reach the store `store` of the agent `ownerProjectId`, acting as
 * the agent `actorProjectId` (for a person, the agent whose page they are
 * on), and how (design §7). The owner must be an active project of the org;
 * its own stores are "own". Another agent gets the access of a share the
 * owner made to it, if both are active in the same org; a grantee never
 * manages the store (`op` "manage" is denied). Read on every call: a revoke
 * applies to the next one. Use storeAccessAllows for read vs write.
 */
export async function checkStoreAccess(
  db: SqlExecutor,
  q: { orgId: string; actorProjectId: string; ownerProjectId: string; store: string; op: StoreAccessOp },
): Promise<StoreAccess> {
  if (q.actorProjectId === q.ownerProjectId) {
    const { rows } = await db.execute(`SELECT 1 AS ok FROM projects_projects WHERE org_id = $1 AND id = $2 AND status = 'active'`, [q.orgId, q.ownerProjectId]);
    return rows.length ? "own" : "denied";
  }
  if (q.op === "manage") return "denied";
  const { rows } = await db.execute(
    `SELECT sh.access AS access FROM agent_store_shares sh
       JOIN projects_projects o ON o.id = sh.owner_project_id AND o.org_id = sh.org_id AND o.status = 'active'
       JOIN projects_projects g ON g.id = sh.grantee_project_id AND g.org_id = sh.org_id AND g.status = 'active'
     WHERE sh.org_id = $1 AND sh.owner_project_id = $2 AND sh.store = $3 AND sh.grantee_project_id = $4`,
    [q.orgId, q.ownerProjectId, q.store, q.actorProjectId],
  );
  if (!rows[0]) return "denied";
  return String(rows[0].access) === "write" ? "shared-write" : "shared-read";
}

/** An agent's datastore limits (design §6); null is "no limit". */
export interface DatastorePlanLimits {
  itemBytes: number | null;
  agentBytes: number | null;
  agentItems: number | null;
  stores: number | null;
  writesMonthly: number | null;
}

/** The free plan's: what applies to an org with no entitlement row for a key. */
export const FREE_DATASTORE_PLAN_LIMITS: DatastorePlanLimits = {
  itemBytes: 65_536,
  agentBytes: 10_485_760,
  agentItems: 10_000,
  stores: 10,
  writesMonthly: 100_000,
};

const LIMIT_KEYS: Record<keyof DatastorePlanLimits, string> = {
  itemBytes: "limit.datastore_item_bytes",
  agentBytes: "limit.datastore_agent_bytes",
  agentItems: "limit.datastore_agent_items",
  stores: "limit.datastore_stores",
  writesMonthly: "limit.datastore_writes_monthly",
};

/**
 * The org's datastore limits from its materialized entitlement rows (DS-4:
 * the runtime has PLATFORM_DB, not billing-worker). An override row wins
 * over a plan row; a disabled row is a limit of 0; a missing key is the
 * free plan's value, as billing-worker's own fallback answers.
 */
export async function datastoreLimitsFromEntitlements(db: SqlExecutor, orgId: string): Promise<DatastorePlanLimits> {
  const keys = Object.values(LIMIT_KEYS);
  const { rows } = await db.execute(
    `SELECT entitlement_key, enabled, limit_value, source FROM billing_entitlements
     WHERE org_id = $1 AND entitlement_key IN (${keys.map((_, i) => `$${i + 2}`).join(", ")})
     ORDER BY CASE source WHEN 'override' THEN 0 ELSE 1 END`,
    [orgId, ...keys],
  );
  const out: DatastorePlanLimits = { ...FREE_DATASTORE_PLAN_LIMITS };
  const seen = new Set<string>();
  for (const r of rows) {
    const key = String(r.entitlement_key);
    if (seen.has(key)) continue;
    seen.add(key);
    const field = (Object.keys(LIMIT_KEYS) as Array<keyof DatastorePlanLimits>).find((f) => LIMIT_KEYS[f] === key);
    if (!field) continue;
    out[field] = Number(r.enabled) === 0 ? 0 : r.limit_value === null || r.limit_value === undefined ? null : Number(r.limit_value);
  }
  return out;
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

    /** Set or clear the store's schema (DS-9): its version goes up, so the DO reloads it. */
    async setSchema(orgId: string, projectId: string, name: string, schemaJson: string | null): Promise<AgentStoreRow | null> {
      const { rows } = await db.execute(
        `UPDATE agent_stores SET schema_json = $4, schema_version = schema_version + 1, updated_at = $5
         WHERE org_id = $1 AND project_id = $2 AND name = $3 AND deleted_at IS NULL RETURNING *`,
        [orgId, projectId, name, schemaJson, now()],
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

    // ── shares (DS-7, design §7) ──

    /** The store's shares, newest first. */
    async listShares(orgId: string, ownerProjectId: string, store: string): Promise<StoreShareRow[]> {
      const { rows } = await db.execute(
        `SELECT * FROM agent_store_shares WHERE org_id = $1 AND owner_project_id = $2 AND store = $3 ORDER BY created_at DESC, grantee_project_id`,
        [orgId, ownerProjectId, store],
      );
      return rows.map(mapShare);
    },

    /**
     * Share the store with another active agent of the same org, or change
     * the access of a share; null when the grantee is not one (another org,
     * archived, or the owner itself). `changed` says whether anything moved.
     */
    async putShare(input: { orgId: string; ownerProjectId: string; store: string; granteeProjectId: string; access: ShareAccess; createdBy: string | null }): Promise<{ share: StoreShareRow; changed: boolean } | null> {
      if (input.ownerProjectId === input.granteeProjectId) return null;
      const { rows: grantee } = await db.execute(`SELECT 1 AS ok FROM projects_projects WHERE org_id = $1 AND id = $2 AND status = 'active'`, [input.orgId, input.granteeProjectId]);
      if (!grantee.length) return null;
      const before = (
        await db.execute(`SELECT access FROM agent_store_shares WHERE org_id = $1 AND owner_project_id = $2 AND store = $3 AND grantee_project_id = $4`, [
          input.orgId,
          input.ownerProjectId,
          input.store,
          input.granteeProjectId,
        ])
      ).rows[0];
      const at = now();
      const { rows } = await db.execute(
        `INSERT INTO agent_store_shares (org_id, owner_project_id, store, grantee_project_id, access, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
         ON CONFLICT (owner_project_id, store, grantee_project_id) DO UPDATE SET access = excluded.access, updated_at = excluded.updated_at
         WHERE agent_store_shares.org_id = excluded.org_id
         RETURNING *`,
        [input.orgId, input.ownerProjectId, input.store, input.granteeProjectId, input.access, input.createdBy, at],
      );
      if (!rows[0]) return null;
      return { share: mapShare(rows[0]), changed: !before || String(before.access) !== input.access };
    },

    /** Revoke one share; whether there was one. */
    async removeShare(orgId: string, ownerProjectId: string, store: string, granteeProjectId: string): Promise<boolean> {
      const { rowCount } = await db.execute(
        `DELETE FROM agent_store_shares WHERE org_id = $1 AND owner_project_id = $2 AND store = $3 AND grantee_project_id = $4 RETURNING store`,
        [orgId, ownerProjectId, store, granteeProjectId],
      );
      return rowCount > 0;
    },

    /** Every share of a store (when it is deleted). */
    async removeStoreShares(orgId: string, ownerProjectId: string, store: string): Promise<void> {
      await db.execute(`DELETE FROM agent_store_shares WHERE org_id = $1 AND owner_project_id = $2 AND store = $3`, [orgId, ownerProjectId, store]);
    },

    /** Stores other active agents of the org shared with this one, with their owner's name. */
    async sharedWith(orgId: string, granteeProjectId: string): Promise<SharedStoreRow[]> {
      const { rows } = await db.execute(
        `SELECT sh.owner_project_id AS owner_project_id, o.name AS owner_name, sh.store AS store, sh.access AS access,
                st.description AS description, COALESCE(st.item_count, 0) AS item_count, COALESCE(st.bytes, 0) AS bytes
           FROM agent_store_shares sh
           JOIN projects_projects o ON o.id = sh.owner_project_id AND o.org_id = sh.org_id AND o.status = 'active'
           JOIN projects_projects g ON g.id = sh.grantee_project_id AND g.org_id = sh.org_id AND g.status = 'active'
           JOIN agent_stores st ON st.project_id = sh.owner_project_id AND st.name = sh.store AND st.org_id = sh.org_id AND st.deleted_at IS NULL
         WHERE sh.org_id = $1 AND sh.grantee_project_id = $2
         ORDER BY o.name, sh.store`,
        [orgId, granteeProjectId],
      );
      return rows.map((r) => ({
        ownerProjectId: String(r.owner_project_id),
        ownerName: String(r.owner_name),
        store: String(r.store),
        access: String(r.access) === "write" ? "write" : "read",
        description: s(r.description),
        itemCount: Number(r.item_count ?? 0),
        bytes: Number(r.bytes ?? 0),
      }));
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
