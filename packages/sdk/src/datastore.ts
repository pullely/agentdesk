import type { DatastoreItem, DatastoreSchemaCheck, DatastoreStore, DatastoreWhere, DatastoreWriteResult } from "@saas/contracts/agents";

import type { RequestOptions, Transport } from "./transport.js";

// agentdesk-agent-datastore (DS-3): an agent's datastore — named stores of
// JSON items with versions. Every write may say which version it expects
// (`ifVersion`; 0 means "only if absent"), so two writers never overwrite
// each other by accident: a mismatch throws a 409 `version_conflict`.

const base = (orgId: string, projectId: string) =>
  `/v1/organizations/${encodeURIComponent(orgId)}/projects/${encodeURIComponent(projectId)}/datastore`;
const storePath = (orgId: string, projectId: string, store: string) => `${base(orgId, projectId)}/${encodeURIComponent(store)}`;
const itemPath = (orgId: string, projectId: string, store: string, key: string) =>
  `${storePath(orgId, projectId, store)}/items/${encodeURIComponent(key)}`;

/** One of an agent's stores as its listing shows it: its own, or one another agent shared with it (DS-7). */
export type DatastoreListedStore =
  | (DatastoreStore & { access: "own" })
  | { name: string; description: string | null; itemCount: number; bytes: number; access: "read" | "write"; owner: { id: string; name: string } };

/** The plan's datastore limits; null is "no limit". */
export interface DatastorePlanLimits {
  stores: number | null;
  agentBytes: number | null;
  agentItems: number | null;
  itemBytes: number | null;
  writesMonthly: number | null;
}

export interface DatastoreOverview {
  stores: DatastoreListedStore[];
  canWrite: boolean;
  /** Null when the server did not say. */
  limits: DatastorePlanLimits | null;
}

/** A share of a store with another agent of the org (DS-7). */
export interface DatastoreShare {
  store: string;
  /** The agent it is shared with (prj_…). */
  agent: string;
  access: "read" | "write";
  createdAt: string;
  updatedAt: string;
}

/** One entry of a store's change log: what changed and who changed it, never the value. */
export interface DatastoreChange {
  seq: number;
  store: string;
  key: string;
  op: string;
  version: number;
  by: string;
  at: string;
}

export interface WriteOptions extends RequestOptions {
  /** The version the item must be at; 0 = only if it does not exist yet. */
  ifVersion?: number;
  /** Expire the item this many seconds after the write. */
  ttlSeconds?: number;
}

export interface ListOptions extends RequestOptions {
  prefix?: string;
  where?: DatastoreWhere[];
  /** Items per page, 1–100 (default 50). */
  limit?: number;
  cursor?: string;
}

function versionHeaders(opts: { ifVersion?: number; headers?: Record<string, string> }): Record<string, string> | undefined {
  if (opts.ifVersion === undefined) return opts.headers;
  return { ...(opts.headers ?? {}), ...(opts.ifVersion === 0 ? { "if-none-match": "*" } : { "if-match": String(opts.ifVersion) }) };
}

function requestOptions(opts: RequestOptions & { ifVersion?: number }): RequestOptions {
  const out: RequestOptions = {};
  if (opts.idempotencyKey !== undefined) out.idempotencyKey = opts.idempotencyKey;
  if (opts.signal !== undefined) out.signal = opts.signal;
  if (opts.requestId !== undefined) out.requestId = opts.requestId;
  const headers = versionHeaders(opts);
  if (headers !== undefined) out.headers = headers;
  return out;
}

export class DatastoreClient {
  constructor(private readonly transport: Transport) {}

  // ── stores ──
  /**
   * The stores, whether the caller may change them (bot.config.write) and
   * the plan's limits (null = no limit), for a page that shows usage (DS-8).
   */
  async storesOverview(orgId: string, projectId: string, opts: RequestOptions = {}): Promise<DatastoreOverview> {
    const { data, meta } = await this.transport.requestWithEnvelope<DatastoreListedStore[]>({ method: "GET", path: base(orgId, projectId) }, opts);
    const m = meta as { canWrite?: boolean; limits?: DatastorePlanLimits };
    return { stores: data, canWrite: m.canWrite === true, limits: m.limits ?? null };
  }
  /** The agent's own stores (`access: "own"`), then the stores other agents shared with it. */
  stores(orgId: string, projectId: string, opts: RequestOptions = {}) {
    return this.transport.request<DatastoreListedStore[]>({ method: "GET", path: base(orgId, projectId) }, opts);
  }
  createStore(orgId: string, projectId: string, body: { name: string; description?: string }, opts: RequestOptions = {}) {
    return this.transport.request<DatastoreStore>({ method: "POST", path: base(orgId, projectId), body }, opts);
  }
  getStore(orgId: string, projectId: string, store: string, opts: RequestOptions = {}) {
    return this.transport.request<DatastoreStore>({ method: "GET", path: storePath(orgId, projectId, store) }, opts);
  }
  /**
   * Change a store's description and/or its JSON Schema (DS-9; null clears
   * either). Setting a schema answers `schemaCheck`: how many live items it
   * would refuse. They stay; only new writes are checked, and a write that
   * does not fit throws 422 `schema_invalid` with the first errors.
   */
  updateStore(orgId: string, projectId: string, store: string, body: { description?: string | null; schema?: unknown }, opts: RequestOptions = {}) {
    return this.transport.request<DatastoreStore & { schemaCheck?: DatastoreSchemaCheck | null }>({ method: "PATCH", path: storePath(orgId, projectId, store), body }, opts);
  }

  deleteStore(orgId: string, projectId: string, store: string, opts: RequestOptions = {}) {
    return this.transport.request<{ name: string; deleted: boolean; done: boolean }>({ method: "DELETE", path: storePath(orgId, projectId, store) }, opts);
  }

  // ── items ──
  get<T = unknown>(orgId: string, projectId: string, store: string, key: string, opts: RequestOptions = {}) {
    return this.transport.request<DatastoreItem<T>>({ method: "GET", path: itemPath(orgId, projectId, store, key) }, opts);
  }
  put<T = unknown>(orgId: string, projectId: string, store: string, key: string, value: T, opts: WriteOptions = {}) {
    const body = { value, ...(opts.ttlSeconds !== undefined ? { ttlSeconds: opts.ttlSeconds } : {}) };
    return this.transport.request<DatastoreWriteResult<T>>({ method: "PUT", path: itemPath(orgId, projectId, store, key), body }, requestOptions(opts));
  }
  /** JSON Merge Patch, then increment numbers at paths, then append to arrays at paths — in one write. */
  update<T = unknown>(
    orgId: string,
    projectId: string,
    store: string,
    key: string,
    change: { merge?: unknown; increment?: Record<string, number>; append?: Record<string, unknown> },
    opts: WriteOptions = {},
  ) {
    const body = { ...change, ...(opts.ttlSeconds !== undefined ? { ttlSeconds: opts.ttlSeconds } : {}) };
    return this.transport.request<DatastoreWriteResult<T>>({ method: "PATCH", path: itemPath(orgId, projectId, store, key), body }, requestOptions(opts));
  }
  delete(orgId: string, projectId: string, store: string, key: string, opts: RequestOptions & { ifVersion?: number } = {}) {
    return this.transport.request<{ deleted: boolean; version: number | null }>({ method: "DELETE", path: itemPath(orgId, projectId, store, key) }, requestOptions(opts));
  }

  /** One page of items in key order, and the cursor for the next (null at the end). */
  async listPage<T = unknown>(orgId: string, projectId: string, store: string, opts: ListOptions = {}) {
    const query: Record<string, string | number | undefined> = {
      prefix: opts.prefix,
      where: opts.where ? JSON.stringify(opts.where) : undefined,
      limit: opts.limit,
      cursor: opts.cursor,
    };
    const { data, meta } = await this.transport.requestWithEnvelope<DatastoreItem<T>[]>(
      { method: "GET", path: `${storePath(orgId, projectId, store)}/items`, query },
      requestOptions(opts),
    );
    return { items: data, cursor: meta.cursor ?? null };
  }

  /** Every matching item, following cursors. */
  async *list<T = unknown>(orgId: string, projectId: string, store: string, opts: ListOptions = {}): AsyncGenerator<DatastoreItem<T>> {
    let cursor = opts.cursor;
    do {
      const page = await this.listPage<T>(orgId, projectId, store, { ...opts, ...(cursor !== undefined ? { cursor } : {}) });
      for (const item of page.items) yield item;
      cursor = page.cursor ?? undefined;
    } while (cursor);
  }

  // ── changes and shares (DS-7) ──

  /** The store's change log: after `since` (a seq from an earlier answer) in order, or the newest when none. */
  changes(orgId: string, projectId: string, store: string, opts: RequestOptions & { since?: number; limit?: number } = {}) {
    const query: Record<string, string> = {};
    if (opts.since !== undefined) query.since = String(opts.since);
    if (opts.limit !== undefined) query.limit = String(opts.limit);
    return this.transport.request<{ changes: DatastoreChange[]; next: number }>({ method: "GET", path: `${storePath(orgId, projectId, store)}/changes`, query }, requestOptions(opts));
  }
  shares(orgId: string, projectId: string, store: string, opts: RequestOptions = {}) {
    return this.transport.request<DatastoreShare[]>({ method: "GET", path: `${storePath(orgId, projectId, store)}/shares` }, opts);
  }
  /** Share the store with another agent of the org (its prj_… id), or change the access. */
  share(orgId: string, projectId: string, store: string, agent: string, access: "read" | "write", opts: RequestOptions = {}) {
    return this.transport.request<DatastoreShare>({ method: "PUT", path: `${storePath(orgId, projectId, store)}/shares/${encodeURIComponent(agent)}`, body: { access } }, opts);
  }
  unshare(orgId: string, projectId: string, store: string, agent: string, opts: RequestOptions = {}) {
    return this.transport.request<{ store: string; agent: string; revoked: true }>({ method: "DELETE", path: `${storePath(orgId, projectId, store)}/shares/${encodeURIComponent(agent)}` }, opts);
  }

  /** The whole store as NDJSON (one item per line), parsed. */
  async *export<T = unknown>(orgId: string, projectId: string, store: string, opts: RequestOptions = {}): AsyncGenerator<DatastoreItem<T>> {
    const res = await this.transport.requestRaw({ method: "GET", path: `${storePath(orgId, projectId, store)}/export` }, opts);
    const text = await res.text();
    for (const line of text.split("\n")) {
      if (line.trim()) yield JSON.parse(line) as DatastoreItem<T>;
    }
  }
}
