// The `where` compiler (design §3): at most 5 conditions, all of which must
// hold, compiled to json_extract over the item's value with bound
// parameters only. Paths are validated to letters, digits, _ and -, and
// even they travel as parameters, never inside the SQL text.

import { parsePath, sqlJsonPath } from "./json";
import { DatastoreError, WHERE_IN_MAX_VALUES, WHERE_MAX_CONDITIONS } from "./rules";

export type WhereOp = "eq" | "ne" | "lt" | "lte" | "gt" | "gte" | "exists" | "in";
export interface WhereCondition {
  path: string;
  op: WhereOp;
  value?: unknown;
}

const OPS: ReadonlySet<string> = new Set(["eq", "ne", "lt", "lte", "gt", "gte", "exists", "in"]);
const COMPARE: Record<string, string> = { lt: "<", lte: "<=", gt: ">", gte: ">=" };

type Scalar = string | number | boolean | null;
type SqlParam = string | number | null;

function isScalar(v: unknown): v is Scalar {
  return v === null || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));
}

/** json_extract gives JSON true/false as 1/0. */
function bindable(v: Scalar): SqlParam {
  return typeof v === "boolean" ? (v ? 1 : 0) : v;
}

export interface CompiledWhere {
  /** A boolean SQL expression over a column named `value`, "1" when there are no conditions. */
  sql: string;
  params: SqlParam[];
}

export function compileWhere(where: unknown): CompiledWhere {
  if (where === undefined || where === null) return { sql: "1", params: [] };
  if (!Array.isArray(where)) throw new DatastoreError("invalid", "where is a list of {path, op, value}.", { field: "where" });
  if (where.length > WHERE_MAX_CONDITIONS) {
    throw new DatastoreError("invalid", `where takes at most ${WHERE_MAX_CONDITIONS} conditions.`, { field: "where" });
  }
  if (where.length === 0) return { sql: "1", params: [] };
  const parts: string[] = [];
  const params: SqlParam[] = [];
  for (const raw of where as unknown[]) {
    if (typeof raw !== "object" || raw === null) throw new DatastoreError("invalid", "Each where condition is {path, op, value}.", { field: "where" });
    const c = raw as Record<string, unknown>;
    const path = sqlJsonPath(parsePath(c.path));
    const op = c.op;
    if (typeof op !== "string" || !OPS.has(op)) {
      throw new DatastoreError("invalid", "where op is one of eq, ne, lt, lte, gt, gte, exists, in.", { field: "where" });
    }
    if (op === "exists") {
      parts.push("json_type(value, ?) IS NOT NULL");
      params.push(path);
      continue;
    }
    if (op === "in") {
      const list = c.value;
      if (!Array.isArray(list) || list.length === 0 || list.length > WHERE_IN_MAX_VALUES || !list.every(isScalar) || list.some((v) => v === null)) {
        throw new DatastoreError("invalid", `in takes a list of 1–${WHERE_IN_MAX_VALUES} strings, numbers or booleans.`, { field: "where" });
      }
      parts.push(`json_extract(value, ?) IN (${list.map(() => "?").join(", ")})`);
      params.push(path, ...list.map((v) => bindable(v as Scalar)));
      continue;
    }
    const v = c.value;
    if (!isScalar(v)) throw new DatastoreError("invalid", `${op} compares with a string, number, boolean or null.`, { field: "where" });
    if (op === "eq") {
      parts.push(v === null ? "json_type(value, ?) = 'null'" : "json_extract(value, ?) = ?");
      params.push(path);
      if (v !== null) params.push(bindable(v));
    } else if (op === "ne") {
      parts.push(v === null ? "COALESCE(json_type(value, ?), 'null') <> 'null'" : "json_extract(value, ?) IS NOT ?");
      params.push(path);
      if (v !== null) params.push(bindable(v));
    } else {
      if (v === null || typeof v === "boolean") throw new DatastoreError("invalid", `${op} compares with a string or a number.`, { field: "where" });
      parts.push(`json_extract(value, ?) ${COMPARE[op]} ?`);
      params.push(path, bindable(v));
    }
  }
  return { sql: parts.map((p) => `(${p})`).join(" AND "), params };
}
