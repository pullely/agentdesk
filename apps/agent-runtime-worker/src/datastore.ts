import { DatastoreError, type DatastoreErrorCode, type StoreRequest } from "@saas/agent-core/datastore";
import type { StoreCall } from "@saas/agent-core";
import { checkStoreAccess, createDatastoreRepository, datastoreLimitsFromEntitlements, type DatastorePlanLimits } from "@saas/db/agents";
import type { SqlExecutor } from "@saas/db/d1";
import type { Env } from "./env.js";

// agentdesk-agent-datastore DS-4 — the agent's own datastore, as its store
// built-ins reach it. The ThreadAgent and the playground call the AgentStore
// directly (design §2); this is the caller's half every door does: the
// access check, the catalog row before a first write (§11), the plan's
// limits and the org's monthly write quota (§6). Writes are `run:<id>`.

/** An agent's AgentStore name: its org, then its project (the DO tenancy rule). */
export function agentStoreName(orgId: string, projectId: string): string {
  return `${orgId}:${projectId}`;
}

const CACHE_MS = 60_000;
const limitCache = new Map<string, { v: DatastorePlanLimits; at: number }>();
const writesCache = new Map<string, { v: number; at: number }>();

/** Test seam: forget the cached limits and write counts. */
export function clearRuntimeDatastoreCaches(): void {
  limitCache.clear();
  writesCache.clear();
}

async function cached<T>(cache: Map<string, { v: T; at: number }>, key: string, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.v;
  const v = await load();
  cache.set(key, { v, at: Date.now() });
  return v;
}

const WRITES = new Set(["put", "update", "delete"]);

/** The StoreCall the agent's store tools use, acting as `by` (run:<id>). */
export function agentStoreCall(env: Env, db: SqlExecutor, orgId: string, projectId: string): StoreCall {
  const repo = createDatastoreRepository(db);
  return async (req: StoreRequest) => {
    if (!env.AGENT_STORE) throw new DatastoreError("invalid", "The datastore is not available here.");
    const store = "store" in req ? req.store : null;
    let createdRow = false;
    let limits: DatastorePlanLimits | null = null;

    if (store !== null) {
      const access = await checkStoreAccess(db, { orgId, actorProjectId: projectId, ownerProjectId: projectId, store, op: WRITES.has(req.op) ? "write" : "read" });
      if (access === "denied") throw new DatastoreError("not_found", `No store "${store}".`, { store });
      const row = await repo.getStore(orgId, projectId, store);
      if (row?.deletedAt) throw new DatastoreError("not_found", `Store "${store}" is being deleted.`, { store });
      if (WRITES.has(req.op)) {
        limits = await cached(limitCache, orgId, () => datastoreLimitsFromEntitlements(db, orgId));
        if (limits.writesMonthly !== null) {
          const since = `${new Date().toISOString().slice(0, 7)}-01T00:00:00.000Z`;
          const used = await cached(writesCache, orgId, () => repo.writesSince(orgId, since));
          if (used >= limits.writesMonthly) {
            throw new DatastoreError("quota_exceeded", `This organization has used its ${limits.writesMonthly} datastore writes this month.`, {
              limit: "limit.datastore_writes_monthly",
              value: limits.writesMonthly,
            });
          }
        }
        // The agent's first write to a new name creates the store: the catalog row first (§11).
        if (!row && req.op !== "delete") createdRow = (await repo.createStore({ orgId, projectId, name: store, createdBy: null })).created;
      }
    }

    const call = {
      ...req,
      ...(limits ? { limits: { itemBytes: limits.itemBytes, agentBytes: limits.agentBytes, agentItems: limits.agentItems, stores: limits.stores } } : {}),
      tenant: { orgId, projectId },
    };
    const stub = env.AGENT_STORE.get(env.AGENT_STORE.idFromName(agentStoreName(orgId, projectId)));
    const res = await stub.fetch("https://agent-store/call", { method: "POST", body: JSON.stringify(call) });
    const body = (await res.json().catch(() => null)) as { data?: unknown; error?: { code: string; message: string; details?: Record<string, unknown> } } | null;
    if (res.ok && body && "data" in body) return body.data;
    // The DO refused a write to a store this call created: undo the row (§11).
    if (createdRow && store !== null) await repo.removeStore(orgId, projectId, store).catch(() => undefined);
    const e = body?.error;
    if (e && e.code !== "internal_error") throw new DatastoreError(e.code as DatastoreErrorCode, e.message, e.details);
    throw new Error(e?.message ?? `the datastore answered ${res.status}`);
  };
}
