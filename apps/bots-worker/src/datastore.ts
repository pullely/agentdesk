import { STORE_NAME_RE, type DatastoreLimits } from "@saas/agent-core/datastore";
import { agentFromPublicId, agentPublicId, checkStoreAccess, createDatastoreRepository, type AgentStoreRow, type StoreAccessOp, type StoreShareRow } from "@saas/db/agents";
import { uuidFromPublicId } from "@saas/db";
import type { SqlExecutor } from "@saas/db/d1";
import { fail, invalid, list, notFound, ok, unavailable, type Actor } from "@saas/worker-kit";
import type { Env } from "./env.js";

// agentdesk-agent-datastore DS-3: an agent's datastore for people — the REST
// routes the console, the SDK and API keys use (design §8). The catalog is
// in D1; items live in the agent's AgentStore, reached over AGENT_RUNTIME
// (POST /internal/store). Reading is run.read; writing and managing stores
// is bot.config.write. Every change a person makes is audited, never with
// the value.

const P = "^/v1/organizations/([^/]+)/projects/([^/]+)/datastore";
const STORES = new RegExp(`${P}$`);
const STORE = new RegExp(`${P}/([^/]+)$`);
const ITEMS = new RegExp(`${P}/([^/]+)/items$`);
const ITEM = new RegExp(`${P}/([^/]+)/items/([^/]+)$`);
const EXPORT = new RegExp(`${P}/([^/]+)/export$`);
const CHANGES = new RegExp(`${P}/([^/]+)/changes$`);
const SHARES = new RegExp(`${P}/([^/]+)/shares$`);
const SHARE = new RegExp(`${P}/([^/]+)/shares/([^/]+)$`);

type Gate = (m: RegExpMatchArray, action: string) => Promise<{ orgId: string; projectId: string; project: { name: string } } | null>;
type Audit = (orgId: string, type: string, projectId: string, payload: Record<string, unknown>) => Promise<unknown>;
type Route = [string, RegExp, (m: RegExpMatchArray) => Promise<Response>];

// ── limits (design §6): billing entitlements, cached 60 s per isolate ──

const LIMIT_KEYS = {
  itemBytes: "limit.datastore_item_bytes",
  agentBytes: "limit.datastore_agent_bytes",
  agentItems: "limit.datastore_agent_items",
  stores: "limit.datastore_stores",
  writesMonthly: "limit.datastore_writes_monthly",
} as const;
type Limits = DatastoreLimits & { writesMonthly: number | null };

/** The free plan's: what applies when billing cannot say. */
export const FREE_DATASTORE_LIMITS: Limits = { itemBytes: 65_536, agentBytes: 10_485_760, agentItems: 10_000, stores: 10, writesMonthly: 100_000 };
const CACHE_MS = 60_000;
const limitCache = new Map<string, { limits: Limits; at: number }>();
const writesCache = new Map<string, { n: number; at: number }>();

/** Test seam: forget cached limits and write counts. */
export function clearDatastoreCaches(): void {
  limitCache.clear();
  writesCache.clear();
}

export async function limitOf(env: Env, publicOrgId: string, key: string): Promise<number | null | undefined> {
  const res = await env.BILLING_WORKER!.fetch("https://billing.internal/v1/internal/billing/entitlements/check", {
    method: "POST",
    headers: { "content-type": "application/json", "x-internal-caller": "bots-worker" },
    body: JSON.stringify({ orgId: publicOrgId, entitlementKey: key }),
  });
  if (!res.ok) return undefined;
  const d = ((await res.json().catch(() => null)) as { data?: { allowed?: boolean; limitValue?: number | null; reason?: string } } | null)?.data;
  if (!d) return undefined;
  // A disabled entitlement is a limit of zero; one billing does not know falls back to the free plan's.
  if (d.allowed === false) return d.reason === "disabled" ? 0 : undefined;
  return d.limitValue ?? null;
}

export async function datastoreLimits(env: Env, publicOrgId: string): Promise<Limits> {
  const hit = limitCache.get(publicOrgId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.limits;
  if (!env.BILLING_WORKER) return FREE_DATASTORE_LIMITS;
  try {
    const entries = Object.entries(LIMIT_KEYS) as Array<[keyof Limits, string]>;
    const values = await Promise.all(entries.map(([, key]) => limitOf(env, publicOrgId, key)));
    const limits = { ...FREE_DATASTORE_LIMITS };
    entries.forEach(([field], i) => {
      const v = values[i];
      if (v !== undefined) limits[field] = v;
    });
    limitCache.set(publicOrgId, { limits, at: Date.now() });
    return limits;
  } catch (e) {
    console.error("bots-worker: billing unreachable, using the free plan's datastore limits", (e as Error).message);
    return FREE_DATASTORE_LIMITS;
  }
}

/** The org's datastore writes this calendar month (UTC), cached 60 s. */
async function writesThisMonth(db: SqlExecutor, orgId: string): Promise<number> {
  const hit = writesCache.get(orgId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.n;
  const since = `${new Date().toISOString().slice(0, 7)}-01T00:00:00.000Z`;
  const n = await createDatastoreRepository(db).writesSince(orgId, since);
  writesCache.set(orgId, { n, at: Date.now() });
  return n;
}

// ── helpers ──

export function publicStore(s: AgentStoreRow) {
  return {
    name: s.name,
    description: s.description,
    itemCount: s.itemCount,
    bytes: s.bytes,
    usageSyncedAt: s.usageSyncedAt,
    // DS-9: the store's JSON Schema, or null.
    schema: s.schemaJson ? (JSON.parse(s.schemaJson) as unknown) : null,
    schemaVersion: s.schemaVersion,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

export function publicShare(s: StoreShareRow) {
  return { store: s.store, agent: agentPublicId(s.granteeProjectId), access: s.access, createdAt: s.createdAt, updatedAt: s.updatedAt };
}

/** If-Match: <version> → that version; If-None-Match: * → 0 ("only if absent"); none → null. */
export function expectedVersion(request: Request): number | null | "bad" {
  const none = request.headers.get("if-none-match");
  if (none !== null) return none.trim() === "*" ? 0 : "bad";
  const match = request.headers.get("if-match");
  if (match === null) return null;
  const v = match.trim().replace(/^W\//, "").replace(/^"(.*)"$/, "$1");
  return /^[1-9][0-9]{0,15}$/.test(v) ? Number(v) : "bad";
}

function decodeKey(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/** Answer a DO error in the platform's envelope. */
async function relay(res: Response, requestId: string): Promise<{ data: unknown } | Response> {
  const body = (await res.json().catch(() => null)) as { data?: unknown; error?: { code: string; message: string; details?: Record<string, unknown> } } | null;
  if (res.ok && body && "data" in body) return { data: body.data };
  const e = body?.error;
  return fail(e?.code ?? "internal_error", e?.message ?? "The datastore could not answer", res.status >= 400 ? res.status : 502, requestId, e?.details);
}

export function datastoreRoutes(env: Env, db: SqlExecutor, actor: Actor, request: Request, requestId: string, gate: Gate, audit: Audit): Route[] {
  const repo = createDatastoreRepository(db);
  // created_by is the person's internal id (null for an id that is not one).
  const createdBy = uuidFromPublicId(actor.subjectId);
  const by = `user:${actor.subjectId.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 120) || "unknown"}`;

  /** One call to the agent's AgentStore. */
  const store = async (orgId: string, projectId: string, call: Record<string, unknown>): Promise<{ data: unknown } | Response> => {
    if (!env.AGENT_RUNTIME) return unavailable(requestId);
    const res = await env.AGENT_RUNTIME.fetch("https://agent-runtime.internal/internal/store", {
      method: "POST",
      headers: { "content-type": "application/json", "x-request-id": requestId },
      body: JSON.stringify({ orgId, projectId, ...call }),
    });
    return relay(res, requestId);
  };

  /** Gate on the action, then the one access check every caller runs. */
  const open = async (m: RegExpMatchArray, action: string, op: StoreAccessOp, name: string | null) => {
    const g = await gate(m, action);
    if (!g) return null;
    if (name !== null) {
      const access = await checkStoreAccess(db, { orgId: g.orgId, actorProjectId: g.projectId, ownerProjectId: g.projectId, store: name, op });
      if (access === "denied") return null;
    }
    return g;
  };

  const storeName = (raw: string | undefined) => {
    const n = raw ? decodeKey(raw) : null;
    return n && STORE_NAME_RE.test(n) ? n : null;
  };

  /** Limits and the monthly write quota for a write; a Response when over it. */
  const writeLimits = async (publicOrgId: string, orgId: string): Promise<Limits | Response> => {
    const limits = await datastoreLimits(env, publicOrgId);
    if (limits.writesMonthly !== null && (await writesThisMonth(db, orgId)) >= limits.writesMonthly) {
      return fail("quota_exceeded", `This organization has used its ${limits.writesMonthly} datastore writes this month (limit.datastore_writes_monthly).`, 403, requestId, {
        limit: "limit.datastore_writes_monthly",
        value: limits.writesMonthly,
      });
    }
    return limits;
  };
  const doLimits = (l: Limits): DatastoreLimits => ({ itemBytes: l.itemBytes, agentBytes: l.agentBytes, agentItems: l.agentItems, stores: l.stores });

  /** An item route's store and key, or a 404. */
  const itemTarget = async (m: RegExpMatchArray, action: string, op: StoreAccessOp) => {
    const name = storeName(m[3]);
    const key = m[4] ? decodeKey(m[4]) : null;
    if (!name || key === null) return null;
    const g = await open(m, action, op, name);
    if (!g) return null;
    return { g, name, key };
  };

  const liveStore = async (orgId: string, projectId: string, name: string) => {
    const row = await repo.getStore(orgId, projectId, name);
    return row && !row.deletedAt ? row : null;
  };

  return [
    [
      "GET",
      STORES,
      async (m) => {
        const g = await open(m, "run.read", "read", null);
        if (!g) return notFound(requestId);
        // DS-7: the agent's own stores, then the ones other agents shared with it.
        const own = (await repo.listStores(g.orgId, g.projectId)).map((st) => ({ ...publicStore(st), access: "own" as const }));
        const shared = (await repo.sharedWith(g.orgId, g.projectId)).map((st) => ({
          name: st.store,
          description: st.description,
          itemCount: st.itemCount,
          bytes: st.bytes,
          access: st.access,
          owner: { id: agentPublicId(st.ownerProjectId), name: st.ownerName },
        }));
        // DS-8: what the console needs beside the list — whether this person may
        // change the agent's stores, and the plan's limits to show usage against.
        const canWrite = (await gate(m, "bot.config.write")) !== null;
        const l = await datastoreLimits(env, m[1]!);
        return Response.json({
          data: [...own, ...shared],
          meta: {
            requestId,
            cursor: null,
            canWrite,
            limits: { stores: l.stores, agentBytes: l.agentBytes, agentItems: l.agentItems, itemBytes: l.itemBytes, writesMonthly: l.writesMonthly },
          },
        });
      },
    ],
    [
      "POST",
      STORES,
      async (m) => {
        const body = await readBody<{ name?: unknown; description?: unknown }>(request);
        const name = typeof body?.name === "string" && STORE_NAME_RE.test(body.name) ? body.name : null;
        if (!name) return invalid(requestId, { name: ["1–40 characters: a lowercase letter, then lowercase letters, digits, _ or -"] });
        const description = body?.description === undefined || body.description === null ? null : String(body.description);
        if (description !== null && description.length > 500) return invalid(requestId, { description: ["at most 500 characters"] });
        const g = await open(m, "bot.config.write", "manage", name);
        if (!g) return notFound(requestId);
        const existing = await repo.getStore(g.orgId, g.projectId, name);
        if (existing?.deletedAt) return fail("conflict", `Store "${name}" is being deleted; try again in a moment.`, 409, requestId);
        if (existing) return fail("conflict", `Store "${name}" already exists.`, 409, requestId);
        const limits = await datastoreLimits(env, m[1]!);
        const { store: row, created } = await repo.createStore({ orgId: g.orgId, projectId: g.projectId, name, description, createdBy });
        if (!created) return fail("conflict", `Store "${name}" already exists.`, 409, requestId);
        const r = await store(g.orgId, g.projectId, { op: "create_store", store: name, by, limits: doLimits(limits) });
        if (r instanceof Response) {
          // The DO refused (over the store limit): undo the catalog row.
          await repo.removeStore(g.orgId, g.projectId, name);
          return r;
        }
        await audit(g.orgId, "datastore.store.created", g.projectId, { store: name });
        return ok(publicStore(row), requestId, 201);
      },
    ],
    [
      "GET",
      STORE,
      async (m) => {
        const name = storeName(m[3]);
        const g = name ? await open(m, "run.read", "read", name) : null;
        const row = g && name ? await liveStore(g.orgId, g.projectId, name) : null;
        return row ? ok(publicStore(row), requestId) : notFound(requestId, "Store not found");
      },
    ],
    [
      "PATCH",
      STORE,
      async (m) => {
        const name = storeName(m[3]);
        const g = name ? await open(m, "bot.config.write", "manage", name) : null;
        if (!g || !name) return notFound(requestId, "Store not found");
        const body = await readBody<{ description?: unknown; schema?: unknown }>(request);
        if (!body || !("description" in body || "schema" in body)) return invalid(requestId, { description: ["description or schema (null clears either)"] });
        let description: string | null | undefined;
        if ("description" in body) {
          description = body.description === null ? null : String(body.description);
          if (description !== null && description.length > 500) return invalid(requestId, { description: ["at most 500 characters"] });
        }
        if (!(await liveStore(g.orgId, g.projectId, name))) return notFound(requestId, "Store not found");
        // DS-9 (design §9): the DO checks the schema's shape and size and how
        // many live items it would refuse; the person can still save it, and
        // only new writes are checked.
        let schemaCheck: unknown = null;
        if ("schema" in body && body.schema !== null) {
          const r = await store(g.orgId, g.projectId, { op: "check_schema", store: name, schema: body.schema });
          if (r instanceof Response) return r;
          schemaCheck = r.data;
        }
        let row = description !== undefined ? await repo.updateStore(g.orgId, g.projectId, name, { description }) : await liveStore(g.orgId, g.projectId, name);
        if (row && "schema" in body) row = await repo.setSchema(g.orgId, g.projectId, name, body.schema === null ? null : JSON.stringify(body.schema));
        if (!row) return notFound(requestId, "Store not found");
        const fields = [...(description !== undefined ? ["description"] : []), ...("schema" in body ? ["schema"] : [])];
        await audit(g.orgId, "datastore.store.updated", g.projectId, {
          store: name,
          fields,
          ...("schema" in body ? { schemaVersion: row.schemaVersion, ...(schemaCheck ? { failing: (schemaCheck as { failing: number }).failing } : {}) } : {}),
        });
        return ok({ ...publicStore(row), ...("schema" in body ? { schemaCheck } : {}) }, requestId);
      },
    ],
    [
      "DELETE",
      STORE,
      async (m) => {
        const name = storeName(m[3]);
        const g = name ? await open(m, "bot.config.write", "manage", name) : null;
        if (!g || !name) return notFound(requestId, "Store not found");
        const row = await repo.getStore(g.orgId, g.projectId, name);
        if (!row) return notFound(requestId, "Store not found");
        // design §11: hide it, clear the DO, then drop the row. Each step is
        // idempotent; the DO's alarm finishes a large store.
        await repo.markDeleted(g.orgId, g.projectId, name);
        // DS-7: a deleted store is shared with no one.
        await repo.removeStoreShares(g.orgId, g.projectId, name);
        const r = await store(g.orgId, g.projectId, { op: "delete_store", store: name, by });
        if (r instanceof Response) return r;
        const done = (r.data as { done?: boolean }).done === true;
        if (done) await repo.removeStore(g.orgId, g.projectId, name);
        if (!row.deletedAt) await audit(g.orgId, "datastore.store.deleted", g.projectId, { store: name });
        return ok({ name, deleted: true, done }, requestId);
      },
    ],
    [
      "GET",
      ITEMS,
      async (m) => {
        const name = storeName(m[3]);
        const g = name ? await open(m, "run.read", "read", name) : null;
        if (!g || !name || !(await liveStore(g.orgId, g.projectId, name))) return notFound(requestId, "Store not found");
        const url = new URL(request.url);
        let where: unknown = undefined;
        const w = url.searchParams.get("where");
        if (w) {
          try {
            where = JSON.parse(w);
          } catch {
            return invalid(requestId, { where: ["a JSON list of {path, op, value}"] });
          }
        }
        const limitRaw = url.searchParams.get("limit");
        const r = await store(g.orgId, g.projectId, {
          op: "list",
          store: name,
          prefix: url.searchParams.get("prefix"),
          where,
          limit: limitRaw === null ? null : Number(limitRaw),
          cursor: url.searchParams.get("cursor"),
        });
        if (r instanceof Response) return r;
        const page = r.data as { items: unknown[]; cursor: string | null };
        return list(page.items, requestId, page.cursor);
      },
    ],
    [
      "GET",
      ITEM,
      async (m) => {
        const t = await itemTarget(m, "run.read", "read");
        if (!t || !(await liveStore(t.g.orgId, t.g.projectId, t.name))) return notFound(requestId, "Store not found");
        const r = await store(t.g.orgId, t.g.projectId, { op: "get", store: t.name, key: t.key });
        if (r instanceof Response) return r;
        const res = ok(r.data, requestId);
        res.headers.set("etag", `"${(r.data as { version: number }).version}"`);
        return res;
      },
    ],
    [
      "PUT",
      ITEM,
      async (m) => {
        const t = await itemTarget(m, "bot.config.write", "write");
        if (!t) return notFound(requestId, "Store not found");
        const ifVersion = expectedVersion(request);
        if (ifVersion === "bad") return invalid(requestId, { "if-match": ["If-Match is an item version; If-None-Match takes only *"] });
        const body = await readBody<{ value?: unknown; ttlSeconds?: unknown }>(request);
        if (!body || !("value" in body)) return invalid(requestId, { value: ["required (null is a value)"] });
        const limits = await writeLimits(m[1]!, t.g.orgId);
        if (limits instanceof Response) return limits;
        const existing = await repo.getStore(t.g.orgId, t.g.projectId, t.name);
        if (existing?.deletedAt) return fail("conflict", `Store "${t.name}" is being deleted; try again in a moment.`, 409, requestId);
        // The owner's first write to a new name creates the store (design §1).
        const created = existing ? false : (await repo.createStore({ orgId: t.g.orgId, projectId: t.g.projectId, name: t.name, createdBy })).created;
        const r = await store(t.g.orgId, t.g.projectId, {
          op: "put",
          store: t.name,
          key: t.key,
          value: body.value,
          ifVersion,
          ttlSeconds: body.ttlSeconds ?? null,
          by,
          limits: doLimits(limits),
          schemaVersion: existing?.schemaVersion ?? 0,
        });
        if (r instanceof Response) {
          if (created) await repo.removeStore(t.g.orgId, t.g.projectId, t.name);
          return r;
        }
        if (created) await audit(t.g.orgId, "datastore.store.created", t.g.projectId, { store: t.name });
        const out = r.data as { item: { version: number }; created: boolean };
        await audit(t.g.orgId, "datastore.item.put", t.g.projectId, { store: t.name, key: t.key, version: out.item.version });
        return ok(out, requestId, out.created ? 201 : 200);
      },
    ],
    [
      "PATCH",
      ITEM,
      async (m) => {
        const t = await itemTarget(m, "bot.config.write", "write");
        const live = t ? await liveStore(t.g.orgId, t.g.projectId, t.name) : null;
        if (!t || !live) return notFound(requestId, "Store not found");
        const ifVersion = expectedVersion(request);
        if (ifVersion === "bad") return invalid(requestId, { "if-match": ["If-Match is an item version; If-None-Match takes only *"] });
        const body = await readBody<{ merge?: unknown; increment?: unknown; append?: unknown; ttlSeconds?: unknown }>(request);
        if (!body) return invalid(requestId, { body: ["merge, increment or append"] });
        const limits = await writeLimits(m[1]!, t.g.orgId);
        if (limits instanceof Response) return limits;
        const r = await store(t.g.orgId, t.g.projectId, {
          op: "update",
          store: t.name,
          key: t.key,
          merge: body.merge,
          increment: body.increment,
          append: body.append,
          ifVersion,
          ttlSeconds: body.ttlSeconds ?? null,
          by,
          limits: doLimits(limits),
          schemaVersion: live.schemaVersion,
        });
        if (r instanceof Response) return r;
        const out = r.data as { item: { version: number } };
        await audit(t.g.orgId, "datastore.item.updated", t.g.projectId, { store: t.name, key: t.key, version: out.item.version });
        return ok(out, requestId);
      },
    ],
    [
      "DELETE",
      ITEM,
      async (m) => {
        const t = await itemTarget(m, "bot.config.write", "write");
        if (!t || !(await liveStore(t.g.orgId, t.g.projectId, t.name))) return notFound(requestId, "Store not found");
        const ifVersion = expectedVersion(request);
        if (ifVersion === "bad" || ifVersion === 0) return invalid(requestId, { "if-match": ["If-Match is an item version"] });
        const limits = await writeLimits(m[1]!, t.g.orgId);
        if (limits instanceof Response) return limits;
        const r = await store(t.g.orgId, t.g.projectId, { op: "delete", store: t.name, key: t.key, ifVersion, by });
        if (r instanceof Response) return r;
        const out = r.data as { version: number | null };
        await audit(t.g.orgId, "datastore.item.deleted", t.g.projectId, { store: t.name, key: t.key, version: out.version });
        return ok(out, requestId);
      },
    ],
    [
      "GET",
      EXPORT,
      async (m) => {
        const name = storeName(m[3]);
        const g = name ? await open(m, "run.read", "read", name) : null;
        if (!g || !name || !(await liveStore(g.orgId, g.projectId, name))) return notFound(requestId, "Store not found");
        // NDJSON, one item per line, paged through the DO 100 at a time.
        const encoder = new TextEncoder();
        let cursor: string | null = null;
        let done = false;
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (done) return controller.close();
            const r = await store(g.orgId, g.projectId, { op: "list", store: name, limit: 100, cursor });
            if (r instanceof Response) {
              controller.error(new Error("export failed"));
              return;
            }
            const page = r.data as { items: unknown[]; cursor: string | null };
            if (page.items.length) controller.enqueue(encoder.encode(page.items.map((i) => JSON.stringify(i)).join("\n") + "\n"));
            cursor = page.cursor;
            if (!cursor) done = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            "content-type": "application/x-ndjson; charset=utf-8",
            "content-disposition": `attachment; filename="${name}.ndjson"`,
            "x-request-id": requestId,
          },
        });
      },
    ],
    [
      "GET",
      CHANGES,
      async (m) => {
        const name = storeName(m[3]);
        const g = name ? await open(m, "run.read", "read", name) : null;
        if (!g || !name || !(await liveStore(g.orgId, g.projectId, name))) return notFound(requestId, "Store not found");
        const url = new URL(request.url);
        const num = (k: string): number | null | "bad" => {
          const v = url.searchParams.get(k);
          if (v === null || v === "") return null;
          return /^[0-9]{1,15}$/.test(v) ? Number(v) : "bad";
        };
        const since = num("since");
        const limit = num("limit");
        if (since === "bad") return invalid(requestId, { since: ["a change number (seq) from an earlier answer"] });
        if (limit === "bad") return invalid(requestId, { limit: ["1–100"] });
        const r = await store(g.orgId, g.projectId, { op: "changes", store: name, since, limit });
        if (r instanceof Response) return r;
        return ok(r.data, requestId);
      },
    ],
    [
      "GET",
      SHARES,
      async (m) => {
        const name = storeName(m[3]);
        const g = name ? await open(m, "bot.config.write", "manage", name) : null;
        if (!g || !name || !(await liveStore(g.orgId, g.projectId, name))) return notFound(requestId, "Store not found");
        return list((await repo.listShares(g.orgId, g.projectId, name)).map(publicShare), requestId);
      },
    ],
    [
      "PUT",
      SHARE,
      async (m) => {
        const name = storeName(m[3]);
        const grantee = m[4] ? agentFromPublicId(decodeKey(m[4]) ?? "") : null;
        const g = name ? await open(m, "bot.config.write", "manage", name) : null;
        if (!g || !name || !(await liveStore(g.orgId, g.projectId, name))) return notFound(requestId, "Store not found");
        const body = await readBody<{ access?: unknown }>(request);
        const access = body?.access === "read" || body?.access === "write" ? body.access : null;
        if (!access) return invalid(requestId, { access: ["read or write"] });
        if (!grantee || grantee === g.projectId) return invalid(requestId, { agent: ["another agent of this organization"] });
        // Only an active agent of the same org (design §7): never across orgs, never "all agents".
        const out = await repo.putShare({ orgId: g.orgId, ownerProjectId: g.projectId, store: name, granteeProjectId: grantee, access, createdBy });
        if (!out) return notFound(requestId, "Agent not found");
        if (out.changed) await audit(g.orgId, "datastore.share.granted", g.projectId, { store: name, grantee: agentPublicId(grantee), access });
        return ok(publicShare(out.share), requestId, out.share.createdAt === out.share.updatedAt && out.changed ? 201 : 200);
      },
    ],
    [
      "DELETE",
      SHARE,
      async (m) => {
        const name = storeName(m[3]);
        const grantee = m[4] ? agentFromPublicId(decodeKey(m[4]) ?? "") : null;
        const g = name ? await open(m, "bot.config.write", "manage", name) : null;
        if (!g || !name || !grantee) return notFound(requestId, "Share not found");
        if (!(await repo.removeShare(g.orgId, g.projectId, name, grantee))) return notFound(requestId, "Share not found");
        await audit(g.orgId, "datastore.share.revoked", g.projectId, { store: name, grantee: agentPublicId(grantee) });
        return ok({ store: name, agent: agentPublicId(grantee), revoked: true }, requestId);
      },
    ],
  ];
}

async function readBody<T>(request: Request): Promise<T | null> {
  try {
    const b = (await request.json()) as unknown;
    return b && typeof b === "object" && !Array.isArray(b) ? (b as T) : null;
  } catch {
    return null;
  }
}
