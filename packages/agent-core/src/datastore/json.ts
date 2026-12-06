// JSON operations on item values (design §3): dotted paths, JSON Merge Patch
// (RFC 7386), increment and append at paths. Pure; they never mutate their
// inputs.

import { DatastoreError, PATH_MAX_DEPTH } from "./rules";

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type JsonObject = { [k: string]: Json };

const SEGMENT_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** "slack.ts" → ["slack", "ts"]; at most 5 segments of letters, digits, _ and -. */
export function parsePath(path: unknown): string[] {
  if (typeof path !== "string") throw new DatastoreError("invalid", "A path is a dotted string like status or slack.ts.", { field: "path" });
  const segments = path.split(".");
  if (segments.length > PATH_MAX_DEPTH || !segments.every((s) => SEGMENT_RE.test(s))) {
    throw new DatastoreError("invalid", `A path is at most ${PATH_MAX_DEPTH} dotted names of letters, digits, _ or - (got "${path.slice(0, 80)}").`, { field: "path", path });
  }
  return segments;
}

/** The SQLite JSON path for segments: $."a"."b" (each segment already validated). */
export function sqlJsonPath(segments: string[]): string {
  return "$" + segments.map((s) => `."${s}"`).join("");
}

export function isObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function clone<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

/** RFC 7386 JSON Merge Patch. */
export function mergePatch(target: unknown, patch: unknown): Json {
  if (!isObject(patch)) return clone(patch as Json);
  const out: JsonObject = isObject(target) ? clone(target) : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = mergePatch(out[k], v);
  }
  return out;
}

/**
 * Walk to the parent of the last segment, creating objects on the way.
 * A non-object on the way is a type mismatch.
 */
function parentOf(root: JsonObject, segments: string[], path: string): JsonObject {
  let node: JsonObject = root;
  for (const seg of segments.slice(0, -1)) {
    const next = node[seg];
    if (next === undefined) {
      const created: JsonObject = {};
      node[seg] = created;
      node = created;
    } else if (isObject(next)) {
      node = next;
    } else {
      throw new DatastoreError("type_mismatch", `"${path}" goes through a value that is not an object.`, { path });
    }
  }
  return node;
}

function ensureObjectRoot(value: Json, op: string): JsonObject {
  if (!isObject(value)) throw new DatastoreError("type_mismatch", `${op} needs the item's value to be an object.`, { op });
  return value;
}

/** Add numbers at paths: {"count": 1, "stats.seen": 2}. A missing path starts at 0. */
export function applyIncrement(value: Json, increment: unknown): Json {
  if (!isObject(increment) || Object.keys(increment).length === 0) {
    throw new DatastoreError("invalid", "increment is an object of path → number.", { field: "increment" });
  }
  const root = ensureObjectRoot(clone(value), "increment");
  for (const [path, by] of Object.entries(increment)) {
    if (typeof by !== "number" || !Number.isFinite(by)) throw new DatastoreError("invalid", `increment "${path}" must be a number.`, { field: "increment", path });
    const segments = parsePath(path);
    const parent = parentOf(root, segments, path);
    const leaf = segments[segments.length - 1]!;
    const current = parent[leaf];
    if (current === undefined) parent[leaf] = by;
    else if (typeof current === "number") parent[leaf] = current + by;
    else throw new DatastoreError("type_mismatch", `"${path}" is not a number.`, { path });
  }
  return root;
}

/** Push values onto arrays at paths: {"ids": "m_123"}. A missing path starts as []. */
export function applyAppend(value: Json, append: unknown): Json {
  if (!isObject(append) || Object.keys(append).length === 0) {
    throw new DatastoreError("invalid", "append is an object of path → value.", { field: "append" });
  }
  const root = ensureObjectRoot(clone(value), "append");
  for (const [path, item] of Object.entries(append)) {
    const segments = parsePath(path);
    const parent = parentOf(root, segments, path);
    const leaf = segments[segments.length - 1]!;
    const current = parent[leaf];
    if (current === undefined) parent[leaf] = [clone(item)];
    else if (Array.isArray(current)) current.push(clone(item));
    else throw new DatastoreError("type_mismatch", `"${path}" is not an array.`, { path });
  }
  return root;
}

/**
 * An update (design §3): merge, then increment, then append, on the current
 * value or `{}` when the item is missing.
 */
export function applyUpdate(current: Json | undefined, ops: { merge?: unknown; increment?: unknown; append?: unknown }): Json {
  const { merge, increment, append } = ops;
  if (merge === undefined && increment === undefined && append === undefined) {
    throw new DatastoreError("invalid", "An update needs merge, increment or append.", { field: "merge" });
  }
  let value: Json = current === undefined ? {} : current;
  if (merge !== undefined) value = mergePatch(value, merge);
  if (increment !== undefined) value = applyIncrement(value, increment);
  if (append !== undefined) value = applyAppend(value, append);
  return value;
}
