import { Validator, type OutputUnit } from "@cfworker/json-schema";

import { DatastoreError } from "./rules";

// agentdesk-agent-datastore DS-9 — a store's JSON Schema (design §9): draft
// 2020-12, at most 16 KB, checked inside the DO on every put and update
// after the merge. @cfworker/json-schema runs on Workers without eval.

export const SCHEMA_MAX_BYTES = 16 * 1024;
/** A refused write names at most this many errors. */
export const SCHEMA_ERRORS_SHOWN = 3;
const DIALECTS = new Set(["https://json-schema.org/draft/2020-12/schema", "https://json-schema.org/draft/2020-12/schema#"]);
const TYPES = new Set(["null", "boolean", "object", "array", "number", "string", "integer"]);

export interface SchemaError {
  /** A JSON Pointer into the value ("" is the whole value). */
  path: string;
  message: string;
}

export type SchemaCheck = (value: unknown) => SchemaError[];

/** A schema's text after the shape checks, or why it cannot be a store's schema. */
export function checkSchemaShape(schema: unknown): { ok: true; json: string } | { ok: false; error: string } {
  if (typeof schema !== "boolean" && (typeof schema !== "object" || schema === null || Array.isArray(schema))) {
    return { ok: false, error: "A schema is a JSON object (or true / false)." };
  }
  const json = JSON.stringify(schema);
  if (new TextEncoder().encode(json).length > SCHEMA_MAX_BYTES) return { ok: false, error: `A schema is at most ${SCHEMA_MAX_BYTES} bytes.` };
  if (typeof schema === "object") {
    const dialect = (schema as Record<string, unknown>).$schema;
    if (dialect !== undefined && !(typeof dialect === "string" && DIALECTS.has(dialect))) return { ok: false, error: "Only draft 2020-12 schemas are supported." };
    const bad = badType(schema, 0);
    if (bad) return { ok: false, error: bad };
  }
  try {
    // Resolves every $ref the schema reaches from its root; an unresolved one throws.
    new Validator(schema as object, "2020-12", false).validate(null);
  } catch (e) {
    return { ok: false, error: `The schema does not compile: ${(e as Error).message.split("\n")[0]!.slice(0, 200)}` };
  }
  return { ok: true, json };
}

function badType(node: unknown, depth: number): string | null {
  if (depth > 64 || typeof node !== "object" || node === null) return null;
  if (Array.isArray(node)) {
    for (const n of node) {
      const b = badType(n, depth + 1);
      if (b) return b;
    }
    return null;
  }
  const t = (node as Record<string, unknown>).type;
  const types = Array.isArray(t) ? t : t === undefined ? [] : [t];
  for (const x of types) if (typeof x !== "string" || !TYPES.has(x)) return `"type" must be one of ${[...TYPES].join(", ")}.`;
  for (const [k, v] of Object.entries(node)) {
    // enum and const hold values, not schemas.
    if (k === "enum" || k === "const" || k === "examples" || k === "default") continue;
    const b = badType(v, depth + 1);
    if (b) return b;
  }
  return null;
}

const CONTAINERS = new Set(["properties", "patternProperties", "items", "prefixItems", "allOf", "$ref", "$dynamicRef", "dependentSchemas", "contains"]);
const pointer = (loc: string) => (loc.startsWith("#") ? loc.slice(1) : loc);

/** The errors a person can act on: the leaves, not "property x does not match". */
export function leafErrors(units: OutputUnit[]): SchemaError[] {
  const kept = units.filter((u) => {
    if (CONTAINERS.has(u.keyword)) return !units.some((o) => o !== u && o.keywordLocation.startsWith(`${u.keywordLocation}/`));
    // additionalProperties: false reports the property and a "False boolean schema" under it; keep the first.
    if (u.keyword === "false") return false;
    return true;
  });
  const seen = new Set<string>();
  const out: SchemaError[] = [];
  for (const u of kept.length ? kept : units) {
    const e = { path: pointer(u.instanceLocation), message: u.error };
    const k = `${e.path}\u0000${e.message}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(e);
  }
  return out;
}

/** A schema's check, from its JSON text (as the catalog keeps it). */
export function compileSchema(json: string): SchemaCheck {
  const v = new Validator(JSON.parse(json) as object, "2020-12", false);
  return (value) => {
    const r = v.validate(value);
    return r.valid ? [] : leafErrors(r.errors);
  };
}

/** Throws schema_invalid with the first errors when the value does not fit. */
export function enforceSchema(check: SchemaCheck, value: unknown, where: { store: string; key: string }): void {
  const errors = check(value);
  if (!errors.length) return;
  throw new DatastoreError("schema_invalid", `The value does not fit store "${where.store}"'s schema: ${errors[0]!.path || "(the value)"} ${errors[0]!.message}`, {
    store: where.store,
    key: where.key,
    errors: errors.slice(0, SCHEMA_ERRORS_SHOWN),
  });
}
