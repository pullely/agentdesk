import { DurableObject } from "cloudflare:workers";
import {
  DatastoreError,
  LIST_DEFAULT_LIMIT,
  LIST_MAX_LIMIT,
  LIST_SCAN_ROWS,
  ITEM_BYTES_HARD_CAP,
  STORE_ERROR_STATUS,
  applyUpdate,
  checkBy,
  checkIfVersion,
  checkKey,
  checkNoSecret,
  checkStoreName,
  checkTtl,
  compileWhere,
  decodeCursor,
  encodeCursor,
  itemBytes,
  resolveLimits,
  serializeValue,
  type DatastoreLimits,
  type DeleteResult,
  type DeleteStoreResult,
  type Json,
  type ListResult,
  type StoreItem,
  type StoreRequest,
  type StoreSummary,
  type StoresResult,
  type ChangesResult,
  type StoreChange,
  type WriteResult,
  type CheckSchemaResult,
  type SchemaCheck,
  checkSchemaShape,
  compileSchema,
  enforceSchema,
} from "@saas/agent-core/datastore";
import { createDatastoreRepository, createJobsRepository, createStoreWatchesRepository, type StoreChangeEvent } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { createMeteringRepository } from "@saas/db/metering";
import type { Env } from "./env.js";

// THE AGENT STORE — one Durable Object (SQLite) per agent, named
// org_id:project_id (agentdesk-agent-datastore design §2). It holds the
// agent's items, a 7-day change log and its usage. It trusts its caller:
// every caller has run the access check and passes the agent's limits.
//
//   items   (store, key) → value, bytes, version, updated_at/by, expires_at
//   changes seq → store, key, op, version, by, at   (7 days or 10,000 rows)
//   stores  name → items, bytes, created_at/by, deleting
//   meta    k → v   (schema_v:<store> and schema:<store>: the store's JSON
//                    Schema as of the catalog's schema_version, DS-9)
//
// Every operation is synchronous SQL inside one transaction, so a
// compare-and-set, an increment or an append is one read and one write
// that nothing can interleave with.

/** Expired items and half-deleted stores are cleared this many rows at a time. */
const BATCH = 500;
/** delete_store clears at most this many rows in the call; the alarm does the rest. */
const DELETE_STORE_INLINE_ROWS = 5000;
const CHANGES_KEEP_MS = 7 * 24 * 3600 * 1000;
/** How long the DO trusts what it read about a store's watches (DS-10). */
const WATCH_CHECK_MS = 60_000;
const CHANGES_KEEP_ROWS = 10_000;
/** The change log is pruned inline every this many changes. */
const PRUNE_EVERY = 256;
/** The per-agent write rate (design §6): a burst of 100, 20 a second sustained. */
const WRITE_BURST = 100;
const WRITE_PER_SECOND = 20;
/** Metering and the usage summary are flushed at most this often (design §6, §11). */
const FLUSH_EVERY_MS = 60_000;

/** Whose store this is (internal ids), sent by the door: for metering and the usage summary (DS-3). */
interface Tenant {
  orgId: string;
  projectId: string;
}

interface ItemRow {
  store: string;
  key: string;
  value: string;
  bytes: number;
  version: number;
  updated_at: string;
  updated_by: string;
  expires_at: number | null;
}

interface StoreRow {
  name: string;
  items: number;
  bytes: number;
  created_at: string;
  deleting: number;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function toItem(row: ItemRow): StoreItem {
  return {
    store: row.store,
    key: row.key,
    value: JSON.parse(row.value) as unknown,
    version: Number(row.version),
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
    expiresAt: row.expires_at == null ? null : iso(Number(row.expires_at)),
  };
}

export class AgentStore extends DurableObject<Env> {
  private sql: SqlStorage;
  private tokens = WRITE_BURST;
  private tokensAt = Date.now();
  /** Compiled schemas, by store, for the version in meta. */
  private schemas = new Map<string, { version: number; check: SchemaCheck | null }>();
  /** Whether a relay watches a store (DS-10), as last read from D1; at most a minute old. */
  private watched = new Map<string, { watched: boolean; at: number }>();
  /** Whether this agent has a job with a store trigger (JB-9), as last read. */
  private storeJobs: { has: boolean; at: number } | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(
        `CREATE TABLE IF NOT EXISTS items (store TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, bytes INTEGER NOT NULL, version INTEGER NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL, expires_at INTEGER, PRIMARY KEY (store, key))`,
      );
      this.sql.exec(`CREATE INDEX IF NOT EXISTS items_expiry ON items (expires_at) WHERE expires_at IS NOT NULL`);
      this.sql.exec(
        `CREATE TABLE IF NOT EXISTS changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, store TEXT NOT NULL, key TEXT NOT NULL, op TEXT NOT NULL, version INTEGER NOT NULL, by TEXT NOT NULL, at INTEGER NOT NULL)`,
      );
      this.sql.exec(`CREATE INDEX IF NOT EXISTS changes_at ON changes (at)`);
      this.sql.exec(
        `CREATE TABLE IF NOT EXISTS stores (name TEXT PRIMARY KEY, items INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, created_by TEXT NOT NULL, deleting INTEGER NOT NULL DEFAULT 0)`,
      );
      this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
    });
  }

  /** POST with a StoreRequest body → { data } or { error }. */
  override async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response("not found", { status: 404 });
    let body: StoreRequest;
    try {
      body = (await request.json()) as StoreRequest;
    } catch {
      return Response.json({ error: { code: "invalid", message: "The body is not JSON." } }, { status: 400 });
    }
    try {
      const data = await this.call(body);
      return Response.json({ data });
    } catch (e) {
      if (e instanceof DatastoreError) {
        return Response.json(
          { error: { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) } },
          { status: STORE_ERROR_STATUS[e.code] },
        );
      }
      console.error("agent-store: unhandled", e instanceof Error ? e.message : "error");
      return Response.json({ error: { code: "internal_error", message: "Internal error" } }, { status: 500 });
    }
  }

  /** One operation. Throws DatastoreError for anything the caller should see. */
  async call(req: StoreRequest & { tenant?: Tenant }): Promise<unknown> {
    if (!req || typeof req !== "object") throw new DatastoreError("invalid", "A request is an object with an op.");
    const limits = resolveLimits(req.limits);
    const now = Date.now();
    this.noteTenant(req.tenant);
    let result: unknown;
    switch (req.op) {
      case "get":
        result = this.get(checkStoreName(req.store), checkKey(req.key), now);
        this.count("reads", false);
        break;
      case "list":
        result = this.list(req, now);
        this.count("reads", false);
        break;
      case "stores":
        result = this.stores();
        this.count("reads", false);
        break;
      case "changes":
        result = this.changes(req);
        this.count("reads", false);
        break;
      case "watches_changed":
        this.watched.delete(checkStoreName(req.store));
        result = { ok: true };
        break;
      case "check_schema":
        result = this.checkSchema(checkStoreName(req.store), req.schema, now);
        break;
      case "put":
      case "update":
      case "delete":
      case "create_store": {
        this.takeWriteToken(now);
        if (req.op === "put" || req.op === "update") await this.loadSchema(checkStoreName(req.store), req.schemaVersion);
        result = this.ctx.storage.transactionSync(() => {
          const out = this.write(req, limits, now);
          this.count(req.op === "create_store" ? null : "writes", true);
          return out;
        });
        if (req.op !== "delete" && req.op !== "create_store") {
          const expiresAt = (result as WriteResult).item.expiresAt;
          if (expiresAt) await this.alarmBy(Date.parse(expiresAt));
        }
        // DS-10: after the commit, tell the relays watching this store.
        if (req.op !== "create_store") {
          const version = req.op === "delete" ? Number((result as DeleteResult).version ?? 0) : (result as WriteResult).item.version;
          await this.emitChange(req.store, { key: req.key, op: req.op, version, by: req.by });
          await this.reportToJobs(req.store, { key: req.key, op: req.op, version, by: req.by }, req.op === "delete" ? undefined : (result as WriteResult).item.value);
        }
        break;
      }
      case "delete_store": {
        const out = this.ctx.storage.transactionSync(() => {
          const r = this.deleteStore(checkStoreName(req.store), checkBy(req.by), now);
          this.count(null, true);
          return r;
        });
        if (!out.done) await this.alarmBy(now + 1000);
        result = out;
        break;
      }
      default:
        throw new DatastoreError("invalid", `Unknown op: ${String((req as { op?: unknown }).op).slice(0, 40)}`, { field: "op" });
    }
    await this.scheduleFlush(now);
    return result;
  }

  // ── Metering and the usage summary (design §6, §11) ─────────────

  private meta(k: string): string | null {
    const row = this.sql.exec(`SELECT v FROM meta WHERE k = ?`, k).toArray()[0];
    return row ? String(row.v) : null;
  }

  private setMeta(k: string, v: string): void {
    this.sql.exec(`INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`, k, v);
  }

  /** The agent this DO belongs to, as the first caller that says so named it. */
  private noteTenant(tenant: Tenant | undefined): void {
    if (!tenant || typeof tenant.orgId !== "string" || typeof tenant.projectId !== "string") return;
    if (this.meta("org_id") === null) {
      this.setMeta("org_id", tenant.orgId);
      this.setMeta("project_id", tenant.projectId);
    }
  }

  /** Count a read or a write for metering; a change also marks the usage summary stale. */
  private count(metric: "reads" | "writes" | null, changed: boolean): void {
    if (metric) {
      this.sql.exec(
        `INSERT INTO meta (k, v) VALUES (?, '1') ON CONFLICT (k) DO UPDATE SET v = CAST(CAST(v AS INTEGER) + 1 AS TEXT)`,
        `unflushed_${metric}`,
      );
    }
    if (changed) this.setMeta("usage_dirty", "1");
  }

  /** Flush at most once a minute: no sooner than a minute after the last flush. */
  private async scheduleFlush(now: number): Promise<void> {
    if (!this.env.PLATFORM_DB || this.meta("org_id") === null) return;
    const pending = this.meta("usage_dirty") === "1" || Number(this.meta("unflushed_reads") ?? 0) > 0 || Number(this.meta("unflushed_writes") ?? 0) > 0;
    if (!pending) return;
    const last = Number(this.meta("flushed_at") ?? 0);
    await this.alarmBy(Math.max(now + 1000, last + FLUSH_EVERY_MS));
  }

  /**
   * Write the counted reads and writes to metering_usage_records, with an
   * idempotency key per flush (a retried flush records nothing twice), and
   * the per-store usage to agent_stores. On failure everything stays counted
   * for the next alarm.
   */
  private async flush(now: number): Promise<void> {
    const db = this.env.PLATFORM_DB;
    const orgId = this.meta("org_id");
    const projectId = this.meta("project_id");
    if (!db || !orgId || !projectId) return;
    const reads = Number(this.meta("unflushed_reads") ?? 0);
    const writes = Number(this.meta("unflushed_writes") ?? 0);
    const dirty = this.meta("usage_dirty") === "1";
    if (!reads && !writes && !dirty) return;
    const seq = Number(this.meta("flush_seq") ?? 0) + 1;
    const executor = createSqlExecutor(db);
    try {
      if (reads || writes) {
        const base = { orgId, projectId: null, resourceId: projectId, metadata: { source: "datastore" } };
        const rows = [
          ...(reads ? [{ ...base, id: crypto.randomUUID(), metric: "datastore_reads", quantity: reads, idempotencyKey: `datastore:${projectId}:${seq}:reads` }] : []),
          ...(writes ? [{ ...base, id: crypto.randomUUID(), metric: "datastore_writes", quantity: writes, idempotencyKey: `datastore:${projectId}:${seq}:writes` }] : []),
        ];
        const out = await createMeteringRepository(executor).ingestUsageBatch(rows);
        // A conflict is this flush already recorded (a retry): that is success.
        const failed = out.ok ? out.value.results.some((r) => !r.ok && r.error.kind !== "conflict") : true;
        if (failed) throw new Error("metering ingest failed");
        // Subtract what was flushed: calls made during the await stay counted.
        this.sql.exec(`UPDATE meta SET v = CAST(MAX(CAST(v AS INTEGER) - ?, 0) AS TEXT) WHERE k = 'unflushed_reads'`, reads);
        this.sql.exec(`UPDATE meta SET v = CAST(MAX(CAST(v AS INTEGER) - ?, 0) AS TEXT) WHERE k = 'unflushed_writes'`, writes);
        this.setMeta("flush_seq", String(seq));
      }
      if (dirty) {
        this.setMeta("usage_dirty", "0");
        const stores = (this.sql.exec(`SELECT name, items, bytes FROM stores WHERE deleting = 0`).toArray() as unknown as StoreRow[]).map((r) => ({
          name: r.name,
          items: Number(r.items),
          bytes: Number(r.bytes),
        }));
        try {
          await createDatastoreRepository(executor).syncUsage(orgId, projectId, stores);
        } catch (e) {
          this.setMeta("usage_dirty", "1");
          throw e;
        }
      }
      this.setMeta("flushed_at", String(now));
    } catch (e) {
      console.error("agent-store: flush failed", e instanceof Error ? e.message : "error");
    }
  }

  // ── Reads ────────────────────────────────────────────────────────

  private liveRow(store: string, key: string, now: number): ItemRow | null {
    const row = this.sql.exec(`SELECT * FROM items WHERE store = ? AND key = ?`, store, key).toArray()[0] as ItemRow | undefined;
    if (!row) return null;
    if (row.expires_at != null && Number(row.expires_at) <= now) return null;
    return row;
  }

  private get(store: string, key: string, now: number): StoreItem {
    const row = this.liveRow(store, key, now);
    if (!row) throw new DatastoreError("not_found", `No item "${key}" in store "${store}".`, { store, key });
    return toItem(row);
  }

  private list(req: Extract<StoreRequest, { op: "list" }>, now: number): ListResult {
    const store = checkStoreName(req.store);
    const after = decodeCursor(req.cursor);
    const limit = req.limit == null ? LIST_DEFAULT_LIMIT : req.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > LIST_MAX_LIMIT) {
      throw new DatastoreError("invalid", `limit is 1–${LIST_MAX_LIMIT}.`, { field: "limit" });
    }
    let prefix: string | null = null;
    if (req.prefix != null && req.prefix !== "") {
      if (typeof req.prefix !== "string" || req.prefix.length > 256) throw new DatastoreError("invalid", "prefix is a string of at most 256 characters.", { field: "prefix" });
      prefix = req.prefix;
    }
    const where = compileWhere(req.where);

    // Scan at most LIST_SCAN_ROWS rows in key order, reading only keys and
    // whether each one matches; then read the values of the page's items.
    const conds = ["store = ?"];
    const params: unknown[] = [store];
    if (after !== null) {
      conds.push("key > ?");
      params.push(after);
    }
    if (prefix !== null) {
      conds.push("substr(key, 1, ?) = ?");
      params.push(prefix.length, prefix);
    }
    const scanned = this.sql
      .exec(
        `SELECT key, expires_at, (${where.sql}) AS m FROM items WHERE ${conds.join(" AND ")} ORDER BY key LIMIT ?`,
        ...where.params,
        ...params,
        LIST_SCAN_ROWS,
      )
      .toArray() as Array<{ key: string; expires_at: number | null; m: number | null }>;

    const keys: string[] = [];
    let cursorKey: string | null = null;
    for (let i = 0; i < scanned.length; i++) {
      const row = scanned[i]!;
      const live = row.expires_at == null || Number(row.expires_at) > now;
      if (!live || !row.m) continue;
      keys.push(row.key);
      if (keys.length === limit) {
        // More rows after this one (in the window, or past a full window) → a cursor.
        if (i < scanned.length - 1 || scanned.length === LIST_SCAN_ROWS) cursorKey = row.key;
        break;
      }
    }
    if (keys.length < limit && scanned.length === LIST_SCAN_ROWS) {
      // The scan cap was reached before the page filled: return what was found
      // and a cursor past the last row read.
      cursorKey = scanned[scanned.length - 1]!.key;
    }

    let items: StoreItem[] = [];
    if (keys.length > 0) {
      const rows = this.sql
        .exec(`SELECT * FROM items WHERE store = ? AND key IN (${keys.map(() => "?").join(", ")}) ORDER BY key`, store, ...keys)
        .toArray() as unknown as ItemRow[];
      items = rows.map(toItem);
    }
    return { items, cursor: cursorKey === null ? null : encodeCursor(cursorKey) };
  }

  /** The store's change log (DS-7, design §8): what changed, by whom, never the value. */
  private changes(req: Extract<StoreRequest, { op: "changes" }>): ChangesResult {
    const store = checkStoreName(req.store);
    const limit = req.limit == null ? LIST_DEFAULT_LIMIT : req.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > LIST_MAX_LIMIT) throw new DatastoreError("invalid", `limit is 1–${LIST_MAX_LIMIT}.`, { field: "limit" });
    const since = req.since ?? null;
    if (since !== null && (!Number.isInteger(since) || since < 0)) throw new DatastoreError("invalid", "since is a change number from an earlier answer.", { field: "since" });
    const rows = (
      since === null
        ? this.sql.exec(`SELECT * FROM (SELECT * FROM changes WHERE store = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq`, store, limit)
        : this.sql.exec(`SELECT * FROM changes WHERE store = ? AND seq > ? ORDER BY seq LIMIT ?`, store, since, limit)
    ).toArray() as Array<{ seq: number; store: string; key: string; op: string; version: number; by: string; at: number }>;
    const changes: StoreChange[] = rows.map((r) => ({
      seq: Number(r.seq),
      store: r.store,
      key: r.key,
      op: r.op,
      version: Number(r.version),
      by: r.by,
      at: new Date(Number(r.at)).toISOString(),
    }));
    return { changes, next: changes.length ? changes[changes.length - 1]!.seq : (since ?? 0) };
  }

  private stores(): StoresResult {
    const rows = this.sql.exec(`SELECT name, items, bytes, created_at, deleting FROM stores WHERE deleting = 0 ORDER BY name`).toArray() as unknown as StoreRow[];
    const stores: StoreSummary[] = rows.map((r) => ({ name: r.name, items: Number(r.items), bytes: Number(r.bytes), createdAt: r.created_at }));
    const usage = this.usage();
    return { stores, usage };
  }

  private usage(): { items: number; bytes: number; stores: number } {
    const u = this.sql
      .exec(`SELECT COALESCE(SUM(items), 0) AS items, COALESCE(SUM(bytes), 0) AS bytes, COALESCE(SUM(CASE WHEN deleting = 0 THEN 1 ELSE 0 END), 0) AS stores FROM stores`)
      .one() as { items: number; bytes: number; stores: number };
    return { items: Number(u.items), bytes: Number(u.bytes), stores: Number(u.stores) };
  }

  // ── Writes ───────────────────────────────────────────────────────

  /** The per-agent write rate: a token bucket, kept in memory. */
  private takeWriteToken(now: number): void {
    this.tokens = Math.min(WRITE_BURST, this.tokens + (Math.max(0, now - this.tokensAt) / 1000) * WRITE_PER_SECOND);
    this.tokensAt = now;
    if (this.tokens < 1) {
      const retryAfterMs = Math.ceil(((1 - this.tokens) / WRITE_PER_SECOND) * 1000);
      throw new DatastoreError("rate_limited", "Too many writes to this agent's datastore; slow down.", { retryAfterMs });
    }
    this.tokens -= 1;
  }

  private storeRow(name: string): StoreRow | null {
    return (this.sql.exec(`SELECT * FROM stores WHERE name = ?`, name).toArray()[0] as StoreRow | undefined) ?? null;
  }

  /** The store's row, created on first write if the plan allows another store. */
  private ensureStore(name: string, by: string, limits: DatastoreLimits, now: number): { row: StoreRow; created: boolean } {
    const existing = this.storeRow(name);
    if (existing) {
      if (existing.deleting) throw new DatastoreError("invalid", `Store "${name}" is being deleted; try again in a moment.`, { store: name });
      return { row: existing, created: false };
    }
    if (limits.stores !== null && this.usage().stores >= limits.stores) {
      throw new DatastoreError("quota_exceeded", `This agent has reached its limit of ${limits.stores} stores (limit.datastore_stores).`, {
        limit: "limit.datastore_stores",
        value: limits.stores,
      });
    }
    this.sql.exec(`INSERT INTO stores (name, items, bytes, created_at, created_by) VALUES (?, 0, 0, ?, ?)`, name, iso(now), by);
    return { row: this.storeRow(name)!, created: true };
  }

  private write(req: Extract<StoreRequest, { op: "put" | "update" | "delete" | "create_store" }>, limits: DatastoreLimits, now: number): WriteResult | DeleteResult | StoreSummary {
    const store = checkStoreName(req.store);
    const by = checkBy(req.by);
    if (req.op === "create_store") {
      const { row } = this.ensureStore(store, by, limits, now);
      return { name: row.name, items: Number(row.items), bytes: Number(row.bytes), createdAt: row.created_at };
    }
    const key = checkKey(req.key);
    const ifVersion = checkIfVersion(req.ifVersion);
    const physical = this.sql.exec(`SELECT * FROM items WHERE store = ? AND key = ?`, store, key).toArray()[0] as ItemRow | undefined;
    const live = physical && (physical.expires_at == null || Number(physical.expires_at) > now) ? physical : undefined;

    // Compare-and-set: 0 means "only if absent", n means "only if at version n".
    if (ifVersion !== null) {
      const current = live ? Number(live.version) : 0;
      if (ifVersion !== current) {
        throw new DatastoreError(
          "version_conflict",
          live ? `"${key}" is at version ${current}, not ${ifVersion}.` : `"${key}" does not exist (asked for version ${ifVersion}).`,
          { store, key, current: live ? { version: current, value: JSON.parse(live.value) as unknown } : null },
        );
      }
    }

    if (req.op === "delete") {
      if (!live) throw new DatastoreError("not_found", `No item "${key}" in store "${store}".`, { store, key });
      this.removeRow(physical!, "delete", by, now);
      return { deleted: true, version: Number(live.version) };
    }

    const ttl = checkTtl(req.ttlSeconds);
    let value: Json;
    if (req.op === "put") {
      value = req.value as Json;
    } else {
      value = applyUpdate(live ? (JSON.parse(live.value) as Json) : undefined, { merge: req.merge, increment: req.increment, append: req.append });
    }
    const json = serializeValue(value);
    const bytes = itemBytes(key, json);
    const itemCap = limits.itemBytes === null ? ITEM_BYTES_HARD_CAP : Math.min(limits.itemBytes, ITEM_BYTES_HARD_CAP);
    if (bytes > itemCap) {
      throw new DatastoreError("quota_exceeded", `The item is ${bytes} bytes; the limit is ${itemCap} (limit.datastore_item_bytes).`, {
        limit: "limit.datastore_item_bytes",
        value: itemCap,
        bytes,
      });
    }
    checkNoSecret(json);
    // DS-9: after the merge, on what would be stored.
    const schema = this.schemaCheck(store);
    if (schema) enforceSchema(schema, JSON.parse(json) as unknown, { store, key });

    const { row: storeRow } = this.ensureStore(store, by, limits, now);
    const usage = this.usage();
    const oldBytes = physical ? Number(physical.bytes) : 0;
    const addsItem = physical ? 0 : 1;
    if (addsItem && limits.agentItems !== null && usage.items + 1 > limits.agentItems) {
      throw new DatastoreError("quota_exceeded", `This agent has reached its limit of ${limits.agentItems} items (limit.datastore_agent_items).`, {
        limit: "limit.datastore_agent_items",
        value: limits.agentItems,
      });
    }
    if (bytes > oldBytes && limits.agentBytes !== null && usage.bytes - oldBytes + bytes > limits.agentBytes) {
      throw new DatastoreError("quota_exceeded", `This write would take the agent past its ${limits.agentBytes} bytes (limit.datastore_agent_bytes).`, {
        limit: "limit.datastore_agent_bytes",
        value: limits.agentBytes,
      });
    }

    const version = live ? Number(live.version) + 1 : 1;
    const at = iso(now);
    const expiresAt = ttl === null ? null : now + ttl * 1000;
    this.sql.exec(
      `INSERT INTO items (store, key, value, bytes, version, updated_at, updated_by, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (store, key) DO UPDATE SET value = excluded.value, bytes = excluded.bytes, version = excluded.version,
         updated_at = excluded.updated_at, updated_by = excluded.updated_by, expires_at = excluded.expires_at`,
      store,
      key,
      json,
      bytes,
      version,
      at,
      by,
      expiresAt,
    );
    this.sql.exec(`UPDATE stores SET items = items + ?, bytes = bytes + ? WHERE name = ?`, addsItem, bytes - oldBytes, storeRow.name);
    this.logChange(store, key, req.op, version, by, now);
    return {
      item: { store, key, value: JSON.parse(json) as unknown, version, updatedAt: at, updatedBy: by, expiresAt: expiresAt === null ? null : iso(expiresAt) },
      created: !live,
    };
  }

  private removeRow(row: ItemRow, op: "delete" | "expire", by: string, now: number): void {
    this.sql.exec(`DELETE FROM items WHERE store = ? AND key = ?`, row.store, row.key);
    this.sql.exec(`UPDATE stores SET items = items - 1, bytes = bytes - ? WHERE name = ?`, Number(row.bytes), row.store);
    this.logChange(row.store, row.key, op, Number(row.version), by, now);
  }

  private logChange(store: string, key: string, op: string, version: number, by: string, now: number): void {
    const { seq } = this.sql
      .exec(`INSERT INTO changes (store, key, op, version, by, at) VALUES (?, ?, ?, ?, ?, ?) RETURNING seq`, store, key, op, version, by, now)
      .one() as { seq: number };
    if (Number(seq) % PRUNE_EVERY === 0) this.pruneChanges(now);
  }

  /** The change log keeps 7 days or 10,000 rows, whichever is smaller. */
  private pruneChanges(now: number): void {
    this.sql.exec(`DELETE FROM changes WHERE at < ?`, now - CHANGES_KEEP_MS);
    this.sql.exec(`DELETE FROM changes WHERE seq <= (SELECT MAX(seq) FROM changes) - ?`, CHANGES_KEEP_ROWS);
  }

  // ── Change events (design §10) ──────────────────────────────────

  /**
   * One committed change, to the relays watching the store. Asks D1 whether
   * anything watches it at most once a minute (watches_changed asks again
   * at once); a failure here never fails the write, which has committed.
   */
  private async emitChange(store: string, change: StoreChangeEvent): Promise<void> {
    const db = this.env.PLATFORM_DB;
    const orgId = this.meta("org_id");
    const projectId = this.meta("project_id");
    if (!db || !orgId || !projectId) return;
    try {
      const repo = createStoreWatchesRepository(createSqlExecutor(db));
      const now = Date.now();
      const hit = this.watched.get(store);
      let watched = hit && now - hit.at < WATCH_CHECK_MS ? hit.watched : null;
      if (watched === null) {
        watched = await repo.isWatched(projectId, store);
        this.watched.set(store, { watched, at: now });
      }
      if (watched) await repo.emitStoreEvents({ orgId, ownerProjectId: projectId, store }, change);
    } catch (e) {
      console.error("agent-store: store events not written", e instanceof Error ? e.message : "error");
    }
  }

  /**
   * agentdesk-agent-jobs JB-9: one committed change, to the agent's store
   * jobs. The catalog says at most once a minute whether the agent has an
   * enabled job with a store trigger; only then does jobs-worker get the
   * facts and, for its `where` filters only, the new value. A failure here
   * never fails the write.
   */
  private async reportToJobs(store: string, change: { key: string; op: "put" | "update" | "delete" | "expire"; version: number; by: string }, value: unknown): Promise<void> {
    const db = this.env.PLATFORM_DB;
    const orgId = this.meta("org_id");
    const projectId = this.meta("project_id");
    if (!db || !this.env.JOBS_WORKER || !orgId || !projectId) return;
    try {
      const now = Date.now();
      if (!this.storeJobs || now - this.storeJobs.at >= WATCH_CHECK_MS) {
        this.storeJobs = { has: await createJobsRepository(createSqlExecutor(db)).hasEventJobs(orgId, projectId, "store"), at: now };
      }
      if (!this.storeJobs.has) return;
      await this.env.JOBS_WORKER.fetch("https://jobs-worker.internal/internal/jobs/event", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orgId, projectId, kind: "store", facts: { kind: "store", store, ...change }, ...(value === undefined ? {} : { value }) }),
      });
    } catch (e) {
      console.error("agent-store: job event not sent", e instanceof Error ? e.message : "error");
    }
  }

  /** Mark the store deleting and clear its items; the alarm finishes a large one. */
  // ── Schemas (design §9) ─────────────────────────────────────────

  /**
   * Bring the DO's copy of the store's schema to the catalog's version: a
   * call carries schema_version, and when it differs the schema is read from
   * D1 before the write. Without a version the copy in meta stands.
   */
  private async loadSchema(store: string, version: number | null | undefined): Promise<void> {
    if (typeof version !== "number" || !Number.isInteger(version) || version < 0) return;
    if (Number(this.meta(`schema_v:${store}`) ?? 0) === version) return;
    let json: string | null = null;
    let at = version;
    if (version > 0) {
      const db = this.env.PLATFORM_DB;
      const orgId = this.meta("org_id");
      const projectId = this.meta("project_id");
      if (!db || !orgId || !projectId) return;
      const row = await createDatastoreRepository(createSqlExecutor(db)).getStore(orgId, projectId, store);
      json = row?.schemaJson ?? null;
      at = row?.schemaVersion ?? 0;
    }
    this.setMeta(`schema_v:${store}`, String(at));
    if (json) this.setMeta(`schema:${store}`, json);
    else this.sql.exec(`DELETE FROM meta WHERE k = ?`, `schema:${store}`);
    this.schemas.delete(store);
  }

  private schemaCheck(store: string): SchemaCheck | null {
    const version = Number(this.meta(`schema_v:${store}`) ?? 0);
    const hit = this.schemas.get(store);
    if (hit && hit.version === version) return hit.check;
    const json = version > 0 ? this.meta(`schema:${store}`) : null;
    const check = json ? compileSchema(json) : null;
    this.schemas.set(store, { version, check });
    return check;
  }

  /** How many of the store's live items a schema would refuse, before a person sets it. */
  private checkSchema(store: string, schema: unknown, now: number): CheckSchemaResult {
    const shape = checkSchemaShape(schema);
    if (!shape.ok) throw new DatastoreError("invalid", shape.error, { field: "schema" });
    const check = compileSchema(shape.json);
    let checked = 0;
    let failing = 0;
    const examples: CheckSchemaResult["examples"] = [];
    for (const row of this.sql.exec(`SELECT key, value FROM items WHERE store = ? AND (expires_at IS NULL OR expires_at > ?)`, store, now).toArray()) {
      checked++;
      const errors = check(JSON.parse(String(row.value)) as unknown);
      if (!errors.length) continue;
      failing++;
      if (examples.length < 10) examples.push({ key: String(row.key), path: errors[0]!.path, message: errors[0]!.message });
    }
    return { checked, failing, examples };
  }

  private deleteStore(store: string, by: string, now: number): DeleteStoreResult {
    const row = this.storeRow(store);
    if (!row) return { deleted: 0, done: true };
    if (!row.deleting) {
      this.sql.exec(`UPDATE stores SET deleting = 1 WHERE name = ?`, store);
      this.sql.exec(`DELETE FROM meta WHERE k IN (?, ?)`, `schema_v:${store}`, `schema:${store}`);
      this.schemas.delete(store);
      this.logChange(store, "*", "delete", 0, by, now);
    }
    return this.clearStore(store, DELETE_STORE_INLINE_ROWS);
  }

  private clearStore(store: string, budget: number): DeleteStoreResult {
    let deleted = 0;
    while (deleted < budget) {
      const n = this.sql
        .exec(`DELETE FROM items WHERE rowid IN (SELECT rowid FROM items WHERE store = ? LIMIT ?) RETURNING bytes`, store, Math.min(BATCH, budget - deleted))
        .toArray().length;
      deleted += n;
      if (n < BATCH) break;
    }
    const left = Number((this.sql.exec(`SELECT COUNT(*) AS n FROM items WHERE store = ?`, store).one() as { n: number }).n);
    if (left === 0) {
      this.sql.exec(`DELETE FROM stores WHERE name = ?`, store);
      return { deleted, done: true };
    }
    const bytes = Number((this.sql.exec(`SELECT COALESCE(SUM(bytes), 0) AS b FROM items WHERE store = ?`, store).one() as { b: number }).b);
    this.sql.exec(`UPDATE stores SET items = ?, bytes = ? WHERE name = ?`, left, bytes, store);
    return { deleted, done: false };
  }

  // ── The alarm: expiry, half-done deletes ─────────────────────────

  /** Make sure the alarm fires no later than `at`. */
  private async alarmBy(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    let gone: ItemRow[] = [];
    const more = this.ctx.storage.transactionSync(() => {
      const expired = this.sql
        .exec(`SELECT * FROM items WHERE expires_at IS NOT NULL AND expires_at <= ? ORDER BY expires_at LIMIT ?`, now, BATCH)
        .toArray() as unknown as ItemRow[];
      for (const row of expired) this.removeRow(row, "expire", "system:expiry", now);
      gone = expired;
      if (expired.length) this.setMeta("usage_dirty", "1");
      const deleting = this.sql.exec(`SELECT name FROM stores WHERE deleting = 1`).toArray() as Array<{ name: string }>;
      let unfinished = false;
      for (const { name } of deleting) unfinished = !this.clearStore(name, BATCH).done || unfinished;
      if (deleting.length) this.setMeta("usage_dirty", "1");
      this.pruneChanges(now);
      return expired.length === BATCH || unfinished;
    });
    // An expiry is a change the agent's store jobs can listen for (JB-9).
    for (const row of gone) await this.reportToJobs(row.store, { key: row.key, op: "expire", version: Number(row.version), by: "system:expiry" }, undefined);
    const last = Number(this.meta("flushed_at") ?? 0);
    if (now >= last + FLUSH_EVERY_MS) await this.flush(now);
    if (more) {
      await this.ctx.storage.setAlarm(now + 1000);
      return;
    }
    const next = this.sql.exec(`SELECT MIN(expires_at) AS t FROM items WHERE expires_at IS NOT NULL`).one() as { t: number | null };
    let at: number | null = next.t != null ? Math.max(Number(next.t), now + 1000) : null;
    const pending =
      this.env.PLATFORM_DB &&
      this.meta("org_id") !== null &&
      (this.meta("usage_dirty") === "1" || Number(this.meta("unflushed_reads") ?? 0) > 0 || Number(this.meta("unflushed_writes") ?? 0) > 0);
    if (pending) {
      const flushAt = Math.max(now + 1000, Number(this.meta("flushed_at") ?? 0) + FLUSH_EVERY_MS);
      at = at === null ? flushAt : Math.min(at, flushAt);
    }
    if (at !== null) await this.ctx.storage.setAlarm(at);
  }
}
