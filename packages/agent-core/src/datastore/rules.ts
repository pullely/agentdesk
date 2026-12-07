// The agent datastore's rules (agentdesk-agent-datastore design §1, §3, §6,
// §12): store names, keys, sizes, limits, the error shape and the cursor.
// Pure: the AgentStore Durable Object, the services that call it and the
// tests share them.

export const STORE_NAME_RE = /^[a-z][a-z0-9_-]{0,39}$/;
export const KEY_MAX_LENGTH = 256;
/** At most this many items in one list page. */
export const LIST_MAX_LIMIT = 100;
export const LIST_DEFAULT_LIMIT = 50;
/** A list reads at most this many rows before it returns what it found and a cursor. */
export const LIST_SCAN_ROWS = 1000;
/** Dotted paths in increment, append and where: at most this deep. */
export const PATH_MAX_DEPTH = 5;
export const WHERE_MAX_CONDITIONS = 5;
export const WHERE_IN_MAX_VALUES = 50;
/** No item is larger than this, whatever the plan says (a DO row tops out at 2 MB). */
export const ITEM_BYTES_HARD_CAP = 1024 * 1024;
/** The longest TTL a write may ask for: one year. */
export const TTL_MAX_SECONDS = 366 * 24 * 3600;

export type DatastoreErrorCode =
  | "invalid"
  | "not_found"
  /** A shared store the caller may not change (read-only share, or the owner's alone). */
  | "forbidden"
  | "version_conflict"
  | "type_mismatch"
  | "quota_exceeded"
  | "rate_limited"
  | "looks_like_secret"
  /** The value does not fit the store's JSON Schema (DS-9). */
  | "schema_invalid";

export class DatastoreError extends Error {
  readonly code: DatastoreErrorCode;
  readonly details: Record<string, unknown> | undefined;
  constructor(code: DatastoreErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "DatastoreError";
    this.code = code;
    this.details = details;
  }
}

/**
 * The agent's limits, passed by the caller with every call (design §6).
 * `null` means no limit (enterprise); the DO still caps an item at 1 MB.
 */
export interface DatastoreLimits {
  itemBytes: number | null;
  agentBytes: number | null;
  agentItems: number | null;
  stores: number | null;
}

/** The free plan's limits: what the DO applies when a caller sends none. */
export const DEFAULT_DATASTORE_LIMITS: DatastoreLimits = {
  itemBytes: 64 * 1024,
  agentBytes: 10 * 1024 * 1024,
  agentItems: 10_000,
  stores: 10,
};

/** Fill a caller's partial limits from the defaults; a null stays "no limit". */
export function resolveLimits(given?: Partial<DatastoreLimits> | null): DatastoreLimits {
  const pick = (k: keyof DatastoreLimits): number | null => {
    const v = given?.[k];
    if (v === null) return null;
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : DEFAULT_DATASTORE_LIMITS[k];
  };
  return { itemBytes: pick("itemBytes"), agentBytes: pick("agentBytes"), agentItems: pick("agentItems"), stores: pick("stores") };
}

export function checkStoreName(name: unknown): string {
  if (typeof name !== "string" || !STORE_NAME_RE.test(name)) {
    throw new DatastoreError("invalid", "A store name is 1–40 characters: a lowercase letter, then lowercase letters, digits, _ or -.", { field: "store" });
  }
  return name;
}

// Control characters (C0, DEL, C1) and unpaired surrogates are refused.
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

export function checkKey(key: unknown): string {
  if (typeof key !== "string" || key.length === 0 || key.length > KEY_MAX_LENGTH || CONTROL_RE.test(key) || LONE_SURROGATE_RE.test(key)) {
    throw new DatastoreError("invalid", "A key is 1–256 printable characters.", { field: "key" });
  }
  return key;
}

export function checkTtl(ttl: unknown): number | null {
  if (ttl === undefined || ttl === null) return null;
  if (typeof ttl !== "number" || !Number.isInteger(ttl) || ttl < 1 || ttl > TTL_MAX_SECONDS) {
    throw new DatastoreError("invalid", `ttl_seconds is a whole number from 1 to ${TTL_MAX_SECONDS}.`, { field: "ttl_seconds" });
  }
  return ttl;
}

export function checkIfVersion(v: unknown): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
    throw new DatastoreError("invalid", "if_version is a whole number (0 means only if absent).", { field: "if_version" });
  }
  return v;
}

/** Who wrote: run:<id>, mcp:<client id> or user:<user id> (design §1). */
const BY_RE = /^(run|mcp|user):[A-Za-z0-9_.:-]{1,128}$/;
export function checkBy(by: unknown): string {
  if (typeof by !== "string" || !BY_RE.test(by)) {
    throw new DatastoreError("invalid", "by is run:<id>, mcp:<client> or user:<id>.", { field: "by" });
  }
  return by;
}

const encoder = new TextEncoder();
export function utf8Length(s: string): number {
  return encoder.encode(s).length;
}

/** An item's size: the UTF-8 length of its key plus its serialized value (design §6). */
export function itemBytes(key: string, valueJson: string): number {
  return utf8Length(key) + utf8Length(valueJson);
}

/** Serialize a value, refusing what JSON cannot hold. */
export function serializeValue(value: unknown): string {
  if (value === undefined) throw new DatastoreError("invalid", "value is required (null is a value).", { field: "value" });
  const json = JSON.stringify(value);
  if (typeof json !== "string") throw new DatastoreError("invalid", "value must be JSON.", { field: "value" });
  return json;
}

// ── Cursor: an opaque base64 of the last key returned ──────────────

export function encodeCursor(lastKey: string): string {
  const bytes = encoder.encode(lastKey);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeCursor(cursor: unknown): string | null {
  if (cursor === undefined || cursor === null || cursor === "") return null;
  if (typeof cursor !== "string" || cursor.length > 400 || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw new DatastoreError("invalid", "The cursor is not one this store gave out.", { field: "cursor" });
  }
  try {
    const bin = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return checkKey(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    throw new DatastoreError("invalid", "The cursor is not one this store gave out.", { field: "cursor" });
  }
}
