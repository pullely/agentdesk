import type { DatabaseSync } from "node:sqlite";
import { storeTools } from "@saas/agent-core";
import { AgentStore } from "@agent-runtime-worker/agent-store";
import { agentStoreCall, clearRuntimeDatastoreCaches } from "@agent-runtime-worker/datastore";
import type { Env } from "@agent-runtime-worker/env";
import { createDatastoreRepository } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { d1Over, migratedDatabase } from "./sqlite-d1";
import { fakeState } from "./fake-do";

// agentdesk-agent-datastore DS-9: a store's JSON Schema (design §9). The
// catalog holds it with schema_version; every write carries the version and
// the DO reloads the schema from D1 when its copy is older, then checks the
// value after the merge. A refusal is schema_invalid with the first errors.

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const A = "a0000000-0000-4000-8000-00000000000a";
const ALL = new Set(["storeGet", "storePut", "storeUpdate", "storeDelete", "storeList"]);

const RELEASE = {
  type: "object",
  required: ["day"],
  properties: { day: { enum: ["Mon", "Tue", "Wed", "Thu", "Fri"] }, attempts: { type: "integer", minimum: 0 } },
  additionalProperties: false,
};

function setup() {
  clearRuntimeDatastoreCaches();
  const db: DatabaseSync = migratedDatabase();
  db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(A, ORG, "Agent A", "a", "a");
  const platformDb = d1Over(db) as unknown as D1Database;
  const objects = new Map<string, AgentStore>();
  const doFor = (name: string) => {
    if (!objects.has(name)) objects.set(name, new AgentStore(fakeState().state as never, { ENVIRONMENT: "test", PLATFORM_DB: platformDb } as Env));
    return objects.get(name)!;
  };
  const env: Env = {
    ENVIRONMENT: "stage",
    PLATFORM_DB: platformDb,
    AGENT_STORE: {
      idFromName: (name: string) => name,
      get: (name: string) => ({ fetch: (url: string, init: RequestInit) => doFor(name).fetch(new Request(url, init)) }),
    } as unknown as DurableObjectNamespace,
  };
  const sql = createSqlExecutor(platformDb as never);
  const t = storeTools({ granted: ALL, call: agentStoreCall(env, sql, ORG, A), by: "run:r1" }) as Record<string, { execute: (i: unknown, o: unknown) => Promise<any> }>;
  const tool = (name: string, input: Record<string, unknown>) => t[name]!.execute(input, { toolCallId: "t", messages: [] });
  const direct = async (req: Record<string, unknown>) => {
    const res = await doFor(`${ORG}:${A}`).fetch(new Request("https://agent-store/call", { method: "POST", body: JSON.stringify({ ...req, tenant: { orgId: ORG, projectId: A } }) }));
    return { status: res.status, body: (await res.json()) as any };
  };
  return { db, tool, direct, repo: createDatastoreRepository(sql) };
}

describe("a store's JSON Schema (DS-9)", () => {
  it("a valid write passes; an invalid put and an update invalid after the merge are refused with schema_invalid and the errors", async () => {
    const t = setup();
    expect(await t.tool("storePut", { store: "settings", key: "release", value: { day: "Fri" } })).toMatchObject({ ok: true });
    const set = await t.repo.setSchema(ORG, A, "settings", JSON.stringify(RELEASE));
    expect(set!.schemaVersion).toBe(1);

    expect(await t.tool("storePut", { store: "settings", key: "release", value: { day: "Thu", attempts: 1 } })).toMatchObject({ ok: true, version: 2 });

    const bad = await t.tool("storePut", { store: "settings", key: "release", value: { day: "Sunday", attempts: -1, extra: true, more: 1 } });
    expect(bad).toMatchObject({ ok: false, error: "schema_invalid", store: "settings", key: "release" });
    // The first three, as leaves a person (or the model) can act on.
    expect(bad.errors).toHaveLength(3);
    expect(bad.errors[0]).toEqual({ path: "/day", message: expect.stringContaining("does not match any of") });
    expect(bad.errors[1]).toEqual({ path: "/attempts", message: "-1 is less than 0." });
    expect(bad.errors.map((e: { message: string }) => e.message).join(" ")).not.toMatch(/False boolean schema/);

    // The merge is valid JSON on its own; the merged value is not.
    const merged = await t.tool("storeUpdate", { store: "settings", key: "release", merge: { attempts: "three" } });
    expect(merged).toMatchObject({ ok: false, error: "schema_invalid" });
    expect(merged.errors[0]).toMatchObject({ path: "/attempts" });
    const inc = await t.tool("storeUpdate", { store: "settings", key: "release", increment: { attempts: 1 } });
    expect(inc).toMatchObject({ ok: true, version: 3 });
    expect((await t.direct({ op: "get", store: "settings", key: "release" })).body.data).toMatchObject({ version: 3, value: { day: "Thu", attempts: 2 } });

    // A refused write changed nothing.
    expect(await t.tool("storeGet", { store: "settings", key: "release" })).toMatchObject({ found: true, version: 3 });
    // Another store has no schema.
    expect(await t.tool("storePut", { store: "notes", key: "x", value: "anything" })).toMatchObject({ ok: true });
  });

  it("a changed schema applies on the next write, and clearing it accepts any value again", async () => {
    const t = setup();
    await t.tool("storePut", { store: "settings", key: "release", value: { day: "Fri" } });
    await t.repo.setSchema(ORG, A, "settings", JSON.stringify(RELEASE));
    expect(await t.tool("storePut", { store: "settings", key: "release", value: { day: "Mon" } })).toMatchObject({ ok: true });

    // Tighter: Fridays only. The DO's copy is version 1; the call says 2.
    await t.repo.setSchema(ORG, A, "settings", JSON.stringify({ ...RELEASE, properties: { ...RELEASE.properties, day: { const: "Fri" } } }));
    expect(await t.tool("storePut", { store: "settings", key: "release", value: { day: "Mon" } })).toMatchObject({ ok: false, error: "schema_invalid" });
    expect(await t.tool("storePut", { store: "settings", key: "release", value: { day: "Fri" } })).toMatchObject({ ok: true });

    await t.repo.setSchema(ORG, A, "settings", null);
    expect(await t.tool("storePut", { store: "settings", key: "release", value: "any value" })).toMatchObject({ ok: true });
  });

  it("check_schema reports the live items a schema would refuse; a schema over 16 KB or that does not compile is refused", async () => {
    const t = setup();
    await t.tool("storePut", { store: "settings", key: "a", value: { day: "Fri" } });
    await t.tool("storePut", { store: "settings", key: "b", value: { day: "Sun" } });
    await t.tool("storePut", { store: "settings", key: "c", value: "not an object" });
    const r = await t.direct({ op: "check_schema", store: "settings", schema: RELEASE });
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({
      checked: 3,
      failing: 2,
      examples: [
        { key: "b", path: "/day", message: expect.any(String) },
        { key: "c", path: "", message: expect.stringContaining("Expected \"object\"") },
      ],
    });
    // It only checks: the items are untouched and writes are not yet checked.
    expect(await t.tool("storePut", { store: "settings", key: "d", value: 42 })).toMatchObject({ ok: true });

    const huge = { type: "object", description: "x".repeat(17 * 1024) };
    expect(await t.direct({ op: "check_schema", store: "settings", schema: huge })).toMatchObject({ status: 400, body: { error: { code: "invalid", message: expect.stringMatching(/16384 bytes/) } } });
    expect(await t.direct({ op: "check_schema", store: "settings", schema: { $ref: "#/$defs/missing" } })).toMatchObject({ status: 400, body: { error: { code: "invalid" } } });
    expect(await t.direct({ op: "check_schema", store: "settings", schema: { type: "text" } })).toMatchObject({ status: 400 });
    expect(await t.direct({ op: "check_schema", store: "settings", schema: [1] })).toMatchObject({ status: 400 });
    expect(await t.direct({ op: "check_schema", store: "settings", schema: { $schema: "http://json-schema.org/draft-07/schema#" } })).toMatchObject({ status: 400 });
  });
});
