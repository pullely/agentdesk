// agentdesk-agent-datastore DS-8 — the Data tab's model: what the agent
// builder shows of an agent's datastore (design §8), kept apart from React
// so it is unit-tested. Stores with their usage against the plan, items with
// a value preview, the JSON editor's parse and save (If-Match), a conflict,
// NDJSON export, shares and recent changes. A viewer gets no controls.

import type { DatastoreChange, DatastoreListedStore, DatastorePlanLimits } from "@saas/sdk";

export interface ItemRow {
  store: string;
  key: string;
  value: unknown;
  version: number;
  updatedAt: string;
  updatedBy: string;
  expiresAt: string | null;
}

/** What a person may do here: a viewer, or anyone on a store another agent shared, only reads. */
export interface DataControls {
  createStore: boolean;
  deleteStore: boolean;
  editItems: boolean;
  share: boolean;
  export: boolean;
}

export function dataControls(canWrite: boolean, store: Pick<DatastoreListedStore, "access"> | null): DataControls {
  const own = store === null || store.access === "own";
  return {
    createStore: canWrite,
    deleteStore: canWrite && store !== null && own,
    editItems: canWrite && store !== null && own,
    share: canWrite && store !== null && own,
    // Export reads; a shared store is exported from its owner's page.
    export: store !== null && own,
  };
}

const UNITS = ["B", "KB", "MB", "GB"] as const;

/** 1536 → "1.5 KB". */
export function formatBytes(n: number): string {
  let v = Math.max(0, n);
  let u = 0;
  while (v >= 1024 && u < UNITS.length - 1) {
    v /= 1024;
    u++;
  }
  return `${u === 0 ? String(Math.round(v)) : v.toFixed(v >= 10 ? 0 : 1)} ${UNITS[u]}`;
}

/** "3 of 10 stores · 1.5 KB of 10 MB · 42 of 10,000 items"; a null limit is "no limit". */
export function usageLine(stores: DatastoreListedStore[], limits: DatastorePlanLimits | null): string {
  const own = stores.filter((s) => s.access === "own");
  const bytes = own.reduce((a, s) => a + s.bytes, 0);
  const items = own.reduce((a, s) => a + s.itemCount, 0);
  const of = (used: string, limit: number | null | undefined, fmt: (n: number) => string) => (limit === null || limit === undefined ? used : `${used} of ${fmt(limit)}`);
  const n = (x: number) => x.toLocaleString("en-US");
  return [
    `${of(n(own.length), limits?.stores, n)} ${own.length === 1 && (limits?.stores ?? null) === null ? "store" : "stores"}`,
    of(formatBytes(bytes), limits?.agentBytes, formatBytes),
    `${of(n(items), limits?.agentItems, n)} ${items === 1 && (limits?.agentItems ?? null) === null ? "item" : "items"}`,
  ].join(" · ");
}

/** Usage as a share of the tightest limit, 0–1, or null when nothing is limited. */
export function usageFraction(stores: DatastoreListedStore[], limits: DatastorePlanLimits | null): number | null {
  if (!limits) return null;
  const own = stores.filter((s) => s.access === "own");
  const parts: number[] = [];
  if (limits.stores) parts.push(own.length / limits.stores);
  if (limits.agentBytes) parts.push(own.reduce((a, s) => a + s.bytes, 0) / limits.agentBytes);
  if (limits.agentItems) parts.push(own.reduce((a, s) => a + s.itemCount, 0) / limits.agentItems);
  return parts.length ? Math.min(1, Math.max(...parts)) : null;
}

/** A one-line preview of a value for the items table. */
export function valuePreview(value: unknown, max = 80): string {
  const s = typeof value === "string" ? JSON.stringify(value) : JSON.stringify(value ?? null);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** The editor's text for a value: pretty JSON. */
export const editorText = (value: unknown) => JSON.stringify(value ?? null, null, 2);

/** The editor's text as a value, or why it is not JSON. */
export function parseEditor(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  if (!text.trim()) return { ok: false, error: "Enter a JSON value (null is one)." };
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (e) {
    return { ok: false, error: `Not JSON: ${(e as Error).message}` };
  }
}

/**
 * The version a save must find (sent as If-Match, or If-None-Match: * for
 * 0): the version the editor opened, or 0 for a new item, so a save never
 * overwrites a change made since.
 */
export const saveVersion = (opened: Pick<ItemRow, "version"> | null) => (opened ? opened.version : 0);

/** A 409 from a save: what the item is now, to show beside the person's edit. */
export function conflictOf(error: { code: string; details?: Record<string, unknown> | undefined } | null | undefined): { version: number; value: unknown } | null {
  if (!error || error.code !== "version_conflict") return null;
  const cur = (error.details?.current ?? null) as { version?: unknown; value?: unknown } | null;
  if (cur && typeof cur.version === "number") return { version: cur.version, value: cur.value };
  // Created meanwhile, or deleted: no current value to show.
  return { version: typeof error.details?.version === "number" ? (error.details.version as number) : 0, value: undefined };
}

/** Item keys are 1–256 characters (design §3). */
export function checkKey(key: string): string | null {
  if (!key) return "Enter a key.";
  if (key.length > 256) return "Keys are at most 256 characters.";
  return null;
}

/** A store name: a lowercase letter, then lowercase letters, digits, _ or - (1–40). */
export const STORE_NAME = /^[a-z][a-z0-9_-]{0,39}$/;

/** Items as NDJSON, one JSON object per line, as the export route writes them. */
export const toNdjson = (items: ItemRow[]) => items.map((i) => JSON.stringify(i)).join("\n") + (items.length ? "\n" : "");
export const exportFileName = (agentName: string, store: string) => `${agentName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "agent"}-${store}.ndjson`;

/** Who wrote it, for people: run:<id> → "a run", mcp:<client> → "an MCP client", user:<id> → "a person". */
export function writerLabel(by: string, names: Record<string, string> = {}): string {
  if (names[by]) return names[by]!;
  if (by.startsWith("run:")) return "the agent (a run)";
  if (by.startsWith("mcp:")) return "an MCP client";
  if (by.startsWith("user:")) return "a person";
  return by;
}

/** One line of recent changes: "put release_day v2 by a person". */
export function changeLine(c: DatastoreChange, names: Record<string, string> = {}): string {
  const verb = c.op === "put" ? "set" : c.op === "update" ? "updated" : c.op === "delete" ? "deleted" : c.op === "expire" ? "expired" : c.op;
  return `${c.key} ${verb}${c.op === "delete" || c.op === "expire" ? "" : ` (v${c.version})`} by ${writerLabel(c.by, names)}`;
}

/** Agents a store can be shared with: the org's others, not already shared. */
export function shareCandidates<T extends { id: string; name: string }>(agents: T[], self: string, shared: Array<{ agent: string }>): T[] {
  const taken = new Set(shared.map((s) => s.agent));
  return agents.filter((a) => a.id !== self && !taken.has(a.id)).sort((a, b) => a.name.localeCompare(b.name));
}

// ── DS-9: the store's JSON Schema (design §9) ──

export const SCHEMA_MAX_BYTES = 16 * 1024;

/** The schema editor's text: pretty JSON, or empty for no schema. */
export const schemaText = (schema: unknown) => (schema === null || schema === undefined ? "" : JSON.stringify(schema, null, 2));

/** The schema editor's text as a schema: empty clears it (null). */
export function parseSchemaEditor(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  if (!text.trim()) return { ok: true, value: null };
  const p = parseEditor(text);
  if (!p.ok) return p;
  if (typeof p.value !== "boolean" && (typeof p.value !== "object" || p.value === null || Array.isArray(p.value))) {
    return { ok: false, error: "A schema is a JSON object (or true / false)." };
  }
  if (new TextEncoder().encode(JSON.stringify(p.value)).length > SCHEMA_MAX_BYTES) return { ok: false, error: "A schema is at most 16 KB." };
  return { ok: true, value: p.value };
}

/** What setting a schema found: "All 12 items fit." or how many do not. */
export function schemaCheckLine(check: { checked: number; failing: number } | null | undefined): string | null {
  if (!check) return null;
  if (!check.failing) return check.checked === 1 ? "The 1 item fits." : `All ${check.checked.toLocaleString("en-US")} items fit.`;
  return `${check.failing.toLocaleString("en-US")} of ${check.checked.toLocaleString("en-US")} items do not fit. They stay as they are; only new writes are checked.`;
}

/** A 422 schema_invalid as lines a person can act on: "/day: Instance does not match …". */
export function schemaErrorsOf(error: { code: string; details?: Record<string, unknown> | undefined } | null | undefined): string[] | null {
  if (!error || error.code !== "schema_invalid") return null;
  const errors = Array.isArray(error.details?.errors) ? (error.details.errors as Array<{ path?: unknown; message?: unknown }>) : [];
  const lines = errors.map((e) => `${typeof e.path === "string" && e.path ? e.path : "(the value)"}: ${String(e.message ?? "does not fit")}`);
  return lines.length ? lines : ["The value does not fit the store's schema."];
}
