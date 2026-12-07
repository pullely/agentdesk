import type { SqlExecutor } from "../d1/executor.js";
import { hexToUuid, uuidToHex } from "../ids/index.js";
import { checkStoreAccess, createDatastoreRepository, datastoreLimitsFromEntitlements, storeAccessAllows, type DatastorePlanLimits, type StoreAccess, type StoreAccessOp } from "./datastore.js";

// agentdesk-agent-datastore DS-7 — the caller's half of a store call, the one
// every agent and MCP door runs before it reaches an AgentStore (design §6,
// §7, §11): the access check (own or shared), a store being deleted reads
// as absent, the plan's limits and the org's monthly write quota for a
// write, and the catalog row before an owner's first write to a new name.
// The doors only differ in how they reach the DO (a binding, or agent
// runtime's /internal/store).

export type StoreCallOp = "get" | "put" | "update" | "delete" | "list" | "stores" | "changes" | "check_schema" | "watches_changed" | "create_store" | "delete_store";
export type StoreRefusalCode = "not_found" | "forbidden" | "quota_exceeded" | "invalid";

/** A refusal for the caller to answer; the doors turn it into their own error. */
export class StoreRefusal extends Error {
  readonly code: StoreRefusalCode;
  readonly details: Record<string, unknown> | undefined;
  constructor(code: StoreRefusalCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "StoreRefusal";
    this.code = code;
    this.details = details;
  }
}

export interface PreparedStoreCall {
  access: StoreAccess;
  /** The plan's limits for a write, for the DO; null for a read. */
  limits: DatastorePlanLimits | null;
  /** This call made the catalog row: undo it if the DO refuses. */
  createdRow: boolean;
  /** The catalog's schema_version for the store (DS-9): a write passes it to the DO. */
  schemaVersion: number;
}

const READS = new Set<StoreCallOp>(["get", "list", "changes", "stores"]);
const WRITES = new Set<StoreCallOp>(["put", "update", "delete"]);
export const storeOpKind = (op: StoreCallOp): StoreAccessOp => (READS.has(op) ? "read" : WRITES.has(op) ? "write" : "manage");

const CACHE_MS = 60_000;
const limitCache = new Map<string, { v: DatastorePlanLimits; at: number }>();
const writesCache = new Map<string, { v: number; at: number }>();

/** Test seam: forget the cached limits and write counts. */
export function clearStoreCallCaches(): void {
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

/** An agent's public id (`prj_<hex>`), as the store tools name another agent. */
export const agentPublicId = (projectId: string) => `prj_${uuidToHex(projectId)}`;
/** The project id of an agent named by its public id (or its bare uuid); null if it is neither. */
export function agentFromPublicId(ref: string): string | null {
  const t = ref.trim();
  if (/^prj_[0-9a-f]{32}$/i.test(t)) return hexToUuid(t.slice(4));
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t) ? t.toLowerCase() : null;
}

/**
 * Check and prepare one call by the agent `actorProjectId` to the store
 * `store` of the agent `ownerProjectId` (the same agent for its own). Throws
 * StoreRefusal for anything the caller should answer instead of calling.
 */
export async function prepareStoreCall(
  db: SqlExecutor,
  q: { orgId: string; actorProjectId: string; ownerProjectId: string; op: StoreCallOp; store: string | null },
): Promise<PreparedStoreCall> {
  const own = q.actorProjectId === q.ownerProjectId;
  const kind = storeOpKind(q.op);
  if (q.store === null) {
    // Listing stores is the agent's own (shared ones come from D1, sharedStores).
    if (q.op !== "stores" || !own) throw new StoreRefusal("invalid", "Name a store.", { field: "store" });
    return { access: "own", limits: null, createdRow: false, schemaVersion: 0 };
  }
  const store = q.store;
  const access = await checkStoreAccess(db, { orgId: q.orgId, actorProjectId: q.actorProjectId, ownerProjectId: q.ownerProjectId, store, op: kind });
  if (access === "denied") {
    throw new StoreRefusal("not_found", own ? `No store "${store}".` : `No store "${store}" is shared with you by that agent.`, { store });
  }
  if (!storeAccessAllows(access, kind)) {
    throw new StoreRefusal(
      "forbidden",
      access === "shared-read" && kind === "write" ? `Store "${store}" is shared with you read-only.` : `Only the agent that owns store "${store}" can do that.`,
      { store, access },
    );
  }
  const repo = createDatastoreRepository(db);
  const row = await repo.getStore(q.orgId, q.ownerProjectId, store);
  if (row?.deletedAt) throw new StoreRefusal("not_found", `Store "${store}" is being deleted.`, { store });
  // A grantee reaches a store that exists; only the owner makes one by writing.
  if (!own && !row) throw new StoreRefusal("not_found", `No store "${store}" is shared with you by that agent.`, { store });
  const schemaVersion = row?.schemaVersion ?? 0;
  if (kind !== "write") return { access, limits: null, createdRow: false, schemaVersion };

  const limits = await cached(limitCache, q.orgId, () => datastoreLimitsFromEntitlements(db, q.orgId));
  if (limits.writesMonthly !== null) {
    const since = `${new Date().toISOString().slice(0, 7)}-01T00:00:00.000Z`;
    const used = await cached(writesCache, q.orgId, () => repo.writesSince(q.orgId, since));
    if (used >= limits.writesMonthly) {
      throw new StoreRefusal("quota_exceeded", `This organization has used its ${limits.writesMonthly} datastore writes this month.`, {
        limit: "limit.datastore_writes_monthly",
        value: limits.writesMonthly,
      });
    }
  }
  // The owner's first write to a new name creates the store: the catalog row first (§11).
  const createdRow = !row && q.op !== "delete" ? (await repo.createStore({ orgId: q.orgId, projectId: q.ownerProjectId, name: store, createdBy: null })).created : false;
  return { access, limits, createdRow, schemaVersion };
}

/** The DO refused a write to a store this call created: undo the row (§11). */
export async function undoStoreCall(db: SqlExecutor, q: { orgId: string; ownerProjectId: string; store: string | null }, prepared: PreparedStoreCall): Promise<void> {
  if (!prepared.createdRow || q.store === null) return;
  await createDatastoreRepository(db)
    .removeStore(q.orgId, q.ownerProjectId, q.store)
    .catch(() => undefined);
}

/** What a write adds to its DO call: the limits and the catalog's schema version. */
export const doWriteFields = (prepared: PreparedStoreCall) =>
  prepared.limits ? { limits: doLimits(prepared.limits), schemaVersion: prepared.schemaVersion } : {};

/** The DO's limits from the plan's (the monthly quota stays with the caller). */
export const doLimits = (l: DatastorePlanLimits) => ({ itemBytes: l.itemBytes, agentBytes: l.agentBytes, agentItems: l.agentItems, stores: l.stores });

/** Stores shared with an agent, as its store tools list them (design §7). */
export async function sharedStores(db: SqlExecutor, orgId: string, granteeProjectId: string) {
  const rows = await createDatastoreRepository(db).sharedWith(orgId, granteeProjectId);
  return rows.map((r) => ({ agent: agentPublicId(r.ownerProjectId), agentName: r.ownerName, name: r.store, access: r.access, items: r.itemCount, bytes: r.bytes }));
}
