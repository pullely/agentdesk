import { DatastoreError, type DatastoreErrorCode, type StoreRequest } from "@saas/agent-core/datastore";
import type { StoreCall } from "@saas/agent-core";
import { agentFromPublicId, clearStoreCallCaches, doLimits, prepareStoreCall, sharedStores, StoreRefusal, undoStoreCall } from "@saas/db/agents";
import type { SqlExecutor } from "@saas/db/d1";
import type { Env } from "./env.js";

// agentdesk-agent-datastore DS-4, DS-7 — the datastore as the agent's store
// built-ins reach it. The ThreadAgent and the playground call the
// AgentStore directly (design §2) after the caller's half every door runs
// (@saas/db prepareStoreCall: own or shared access, limits, the monthly
// quota, the catalog row first). A shared store is its owner's DO; writes
// through a share are still `run:<id>` of the agent that made them.

/** An agent's AgentStore name: its org, then its project (the DO tenancy rule). */
export function agentStoreName(orgId: string, projectId: string): string {
  return `${orgId}:${projectId}`;
}

/** Test seam: forget the cached limits and write counts. */
export function clearRuntimeDatastoreCaches(): void {
  clearStoreCallCaches();
}

/** A refusal from the caller's half, as the store tools expect it. */
export const asDatastoreError = (e: StoreRefusal) => new DatastoreError(e.code as DatastoreErrorCode, e.message, e.details);

/** The StoreCall the agent's store tools use: its own stores, and the ones shared with it. */
export function agentStoreCall(env: Env, db: SqlExecutor, orgId: string, projectId: string): StoreCall {
  return async (req: StoreRequest, agent?: string) => {
    if (!env.AGENT_STORE) throw new DatastoreError("invalid", "The datastore is not available here.");
    const owner = agent ? agentFromPublicId(agent) : projectId;
    if (!owner) throw new DatastoreError("not_found", `No agent "${agent}". Use the agent id storeList shows for a shared store.`, { field: "agent" });
    const store = "store" in req ? req.store : null;
    const q = { orgId, actorProjectId: projectId, ownerProjectId: owner, op: req.op, store };
    let prepared;
    try {
      prepared = await prepareStoreCall(db, q);
    } catch (e) {
      throw e instanceof StoreRefusal ? asDatastoreError(e) : e;
    }

    const call = { ...req, ...(prepared.limits ? { limits: doLimits(prepared.limits) } : {}), tenant: { orgId, projectId: owner } };
    const stub = env.AGENT_STORE.get(env.AGENT_STORE.idFromName(agentStoreName(orgId, owner)));
    const res = await stub.fetch("https://agent-store/call", { method: "POST", body: JSON.stringify(call) });
    const body = (await res.json().catch(() => null)) as { data?: unknown; error?: { code: string; message: string; details?: Record<string, unknown> } } | null;
    if (res.ok && body && "data" in body) {
      if (req.op === "stores" && body.data && typeof body.data === "object") return { ...(body.data as object), shared: await sharedStores(db, orgId, projectId) };
      return body.data;
    }
    await undoStoreCall(db, q, prepared);
    const e = body?.error;
    if (e && e.code !== "internal_error") throw new DatastoreError(e.code as DatastoreErrorCode, e.message, e.details);
    throw new Error(e?.message ?? `the datastore answered ${res.status}`);
  };
}
