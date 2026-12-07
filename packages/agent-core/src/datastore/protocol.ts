// The wire shape of a call to the AgentStore Durable Object (design §2, §3).
// One JSON body per call; the DO answers { data } or { error }.

import type { DatastoreErrorCode, DatastoreLimits } from "./rules";
import type { WhereCondition } from "./where";

export interface StoreItem {
  store: string;
  key: string;
  value: unknown;
  version: number;
  updatedAt: string;
  updatedBy: string;
  expiresAt: string | null;
}

interface Base {
  /** The agent's limits (design §6); omitted fields fall back to the free plan's. */
  limits?: Partial<DatastoreLimits> | null;
}

export type StoreRequest =
  | (Base & { op: "get"; store: string; key: string })
  | (Base & { op: "put"; store: string; key: string; value: unknown; ifVersion?: number | null; ttlSeconds?: number | null; by: string })
  | (Base & {
      op: "update";
      store: string;
      key: string;
      merge?: unknown;
      increment?: Record<string, number>;
      append?: Record<string, unknown>;
      ifVersion?: number | null;
      ttlSeconds?: number | null;
      by: string;
    })
  | (Base & { op: "delete"; store: string; key: string; ifVersion?: number | null; by: string })
  | (Base & { op: "list"; store: string; prefix?: string | null; where?: WhereCondition[] | null; limit?: number | null; cursor?: string | null })
  | (Base & { op: "stores" })
  /** The store's change log (DS-7): after `since` (a seq) in order, or the newest `limit` when none. */
  | (Base & { op: "changes"; store: string; since?: number | null; limit?: number | null })
  | (Base & { op: "create_store"; store: string; by: string })
  | (Base & { op: "delete_store"; store: string; by: string });

export type StoreOp = StoreRequest["op"];

export interface StoreSummary {
  name: string;
  items: number;
  bytes: number;
  createdAt: string;
}

export interface WriteResult {
  item: StoreItem;
  created: boolean;
}

export interface DeleteResult {
  deleted: boolean;
  version: number | null;
}

export interface ListResult {
  items: StoreItem[];
  cursor: string | null;
}

export interface StoresResult {
  stores: StoreSummary[];
  usage: { items: number; bytes: number; stores: number };
}

export interface StoreChange {
  seq: number;
  store: string;
  key: string;
  op: string;
  version: number;
  by: string;
  at: string;
}

export interface ChangesResult {
  changes: StoreChange[];
  /** The last seq returned (or `since` when none): pass it back as `since`. */
  next: number;
}

export interface DeleteStoreResult {
  deleted: number;
  done: boolean;
}

export interface StoreErrorBody {
  error: { code: DatastoreErrorCode | "internal_error"; message: string; details?: Record<string, unknown> };
}

/** HTTP status for each datastore error code. */
export const STORE_ERROR_STATUS: Record<DatastoreErrorCode, number> = {
  invalid: 400,
  not_found: 404,
  forbidden: 403,
  version_conflict: 409,
  type_mismatch: 422,
  quota_exceeded: 403,
  rate_limited: 429,
  looks_like_secret: 422,
};
