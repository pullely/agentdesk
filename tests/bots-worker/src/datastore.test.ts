import { jest } from "@jest/globals";
import type { DatabaseSync } from "node:sqlite";
import { route } from "@bots-worker/router";
import { clearDatastoreCaches, expectedVersion } from "@bots-worker/datastore";
import type { Env } from "@bots-worker/env";
import { AgentStore } from "@agent-runtime-worker/agent-store";
import type { Env as RuntimeEnv } from "@agent-runtime-worker/env";
import { d1Over, migratedDatabase } from "./sqlite-d1";
import { fakeState } from "./fake-do";

// agentdesk-agent-datastore DS-3: the datastore's REST routes on bots-worker,
// against a real SQLite D1 and the real AgentStore Durable Object behind a
// fake AGENT_RUNTIME door.

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const PRJ = "cccccccc-0000-4000-8000-000000000003";
const OTHER_ORG_PRJ = "dddddddd-0000-4000-8000-000000000004";
const hex = (u: string) => u.replace(/-/g, "");
const base = `/v1/organizations/org_${hex(ORG)}/projects/prj_${hex(PRJ)}/datastore`;
const USER = "usr_00000000000040008000000000000009";

type Entitlements = Record<string, { allowed: boolean; limitValue: number | null; reason?: string }>;

function setup(opts: { allow?: (action: string) => boolean; entitlements?: Entitlements } = {}) {
  clearDatastoreCaches();
  const db: DatabaseSync = migratedDatabase();
  db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(PRJ, ORG, "Ops bot", "ops", "ops");
  db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(OTHER_ORG_PRJ, "bbbbbbbb-0000-4000-8000-000000000002", "Other", "other", "other");
  const platformDb = d1Over(db) as unknown as D1Database;
  const decide = opts.allow ?? (() => true);
  const policy = {
    fetch: jest.fn(async (_u: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action: string };
      return Response.json({ data: { allow: decide(body.action) } });
    }),
  } as unknown as Fetcher;
  const objects = new Map<string, AgentStore>();
  const storeCalls: any[] = [];
  const runtime = {
    fetch: jest.fn(async (_url: string, init?: RequestInit) => {
      const { orgId, projectId, ...call } = JSON.parse(String(init?.body)) as Record<string, unknown>;
      storeCalls.push(call);
      const name = `${orgId}:${projectId}`;
      if (!objects.has(name)) objects.set(name, new AgentStore(fakeState().state as never, { ENVIRONMENT: "test", PLATFORM_DB: platformDb } as RuntimeEnv));
      return objects.get(name)!.fetch(new Request("https://agent-store/call", { method: "POST", body: JSON.stringify({ ...call, tenant: { orgId, projectId } }) }));
    }),
  } as unknown as Fetcher;
  const billingCalls: string[] = [];
  const billing = {
    fetch: jest.fn(async (_u: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { entitlementKey: string };
      billingCalls.push(body.entitlementKey);
      const e = opts.entitlements?.[body.entitlementKey];
      return Response.json({ data: e ?? { allowed: false, limitValue: null, reason: "not_configured" } });
    }),
  } as unknown as Fetcher;
  const env: Env = {
    ENVIRONMENT: "test",
    PLATFORM_DB: platformDb,
    MEMBERSHIP_WORKER: { fetch: jest.fn(async () => Response.json({ data: { memberships: [] } })) } as unknown as Fetcher,
    POLICY_WORKER: policy,
    AGENT_RUNTIME: runtime,
    BILLING_WORKER: billing,
  };
  return { env, db, objects, storeCalls, billingCalls };
}

async function call(env: Env, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await route(
    new Request(`https://bots.internal${path}`, {
      method,
      headers: { "x-actor-subject-id": USER, "x-actor-subject-type": "user", "content-type": "application/json", ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    env,
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text, headers: res.headers };
}

const audits = (db: DatabaseSync) =>
  (db.prepare("SELECT type, payload FROM events_event_log WHERE type LIKE 'datastore.%' ORDER BY rowid").all() as Array<{ type: string; payload: string }>).map((r) => ({
    type: r.type,
    payload: JSON.parse(r.payload),
  }));

describe("datastore stores (DS-3)", () => {
  afterEach(() => jest.restoreAllMocks());

  it("creates, lists, reads, describes and deletes stores", async () => {
    const { env, db } = setup();
    const created = await call(env, "POST", base, { name: "drafts", description: "Reply drafts" });
    expect(created.status).toBe(201);
    expect(created.json.data).toMatchObject({ name: "drafts", description: "Reply drafts", itemCount: 0 });
    expect((await call(env, "POST", base, { name: "drafts" })).status).toBe(409);
    expect((await call(env, "POST", base, { name: "Bad Name" })).status).toBe(422);

    await call(env, "POST", base, { name: "settings" });
    const listed = await call(env, "GET", base);
    expect(listed.json.data.map((s: any) => s.name)).toEqual(["drafts", "settings"]);

    expect((await call(env, "GET", `${base}/drafts`)).json.data.name).toBe("drafts");
    expect((await call(env, "GET", `${base}/nope`)).status).toBe(404);
    expect((await call(env, "PATCH", `${base}/drafts`, { description: null })).json.data.description).toBeNull();

    await call(env, "PUT", `${base}/drafts/items/a`, { value: 1 });
    const deleted = await call(env, "DELETE", `${base}/drafts`);
    expect(deleted.json.data).toEqual({ name: "drafts", deleted: true, done: true });
    expect((await call(env, "GET", base)).json.data.map((s: any) => s.name)).toEqual(["settings"]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM agent_stores WHERE name = 'drafts'").get()).toEqual({ n: 0 });
    expect((await call(env, "GET", `${base}/drafts/items/a`)).status).toBe(404);

    expect(audits(db).map((a) => a.type)).toEqual([
      "datastore.store.created",
      "datastore.store.created",
      "datastore.store.updated",
      "datastore.item.put",
      "datastore.store.deleted",
    ]);
  });

  it("a store over the plan's limit is quota_exceeded and leaves no catalog row", async () => {
    const { env, db, billingCalls } = setup({ entitlements: { "limit.datastore_stores": { allowed: true, limitValue: 1 } } });
    expect((await call(env, "POST", base, { name: "one" })).status).toBe(201);
    const two = await call(env, "POST", base, { name: "two" });
    expect(two.status).toBe(403);
    expect(two.json.error).toMatchObject({ code: "quota_exceeded", details: { limit: "limit.datastore_stores" } });
    expect(db.prepare("SELECT name FROM agent_stores").all()).toEqual([{ name: "one" }]);
    // Limits are read once and cached.
    await call(env, "POST", base, { name: "three" });
    expect(billingCalls.filter((k) => k === "limit.datastore_stores")).toHaveLength(1);
  });
});

describe("datastore items (DS-3)", () => {
  afterEach(() => jest.restoreAllMocks());

  it("puts, gets, updates, lists and deletes, honouring If-Match and If-None-Match: *", async () => {
    const { env, db, storeCalls } = setup();
    const first = await call(env, "PUT", `${base}/settings/items/release_day`, { value: "Friday" }, { "if-none-match": "*" });
    expect(first.status).toBe(201);
    expect(first.json.data).toMatchObject({ created: true, item: { version: 1, updatedBy: `user:${USER}` } });
    // The first write to a new name created the store.
    expect((await call(env, "GET", base)).json.data.map((s: any) => s.name)).toEqual(["settings"]);

    const again = await call(env, "PUT", `${base}/settings/items/release_day`, { value: "Monday" }, { "if-none-match": "*" });
    expect(again.status).toBe(409);
    expect(again.json.error).toMatchObject({ code: "version_conflict", details: { current: { version: 1, value: "Friday" } } });

    const got = await call(env, "GET", `${base}/settings/items/release_day`);
    expect(got.json.data).toMatchObject({ key: "release_day", value: "Friday", version: 1 });
    expect(got.headers.get("etag")).toBe('"1"');

    expect((await call(env, "PUT", `${base}/settings/items/release_day`, { value: "Monday" }, { "if-match": '"1"' })).json.data.item.version).toBe(2);
    expect((await call(env, "PUT", `${base}/settings/items/release_day`, { value: "Tuesday" }, { "if-match": "1" })).status).toBe(409);
    expect((await call(env, "PUT", `${base}/settings/items/release_day`, { value: "x" }, { "if-match": "abc" })).status).toBe(422);

    const key = encodeURIComponent("draft:int-229/ack 1");
    const patched = await call(env, "PATCH", `${base}/settings/items/${key}`, { merge: { status: "draft" }, increment: { tries: 1 } });
    expect(patched.json.data.item).toMatchObject({ key: "draft:int-229/ack 1", value: { status: "draft", tries: 1 } });

    const page1 = await call(env, "GET", `${base}/settings/items?limit=1`);
    expect(page1.json.data).toHaveLength(1);
    expect(page1.json.meta.cursor).toEqual(expect.any(String));
    const page2 = await call(env, "GET", `${base}/settings/items?limit=1&cursor=${page1.json.meta.cursor}`);
    expect(page2.json.data.map((i: any) => i.key)).toEqual(["release_day"]);
    const where = encodeURIComponent(JSON.stringify([{ path: "status", op: "eq", value: "draft" }]));
    expect((await call(env, "GET", `${base}/settings/items?where=${where}`)).json.data.map((i: any) => i.key)).toEqual(["draft:int-229/ack 1"]);
    expect((await call(env, "GET", `${base}/settings/items?where=nope`)).status).toBe(422);

    expect((await call(env, "DELETE", `${base}/settings/items/release_day`, undefined, { "if-match": "1" })).status).toBe(409);
    expect((await call(env, "DELETE", `${base}/settings/items/release_day`, undefined, { "if-match": "2" })).json.data).toEqual({ deleted: true, version: 2 });
    expect((await call(env, "GET", `${base}/settings/items/release_day`)).status).toBe(404);

    // Audit events name the store, key and version — never the value.
    const a = audits(db);
    expect(a.map((x) => x.type)).toEqual(["datastore.store.created", "datastore.item.put", "datastore.item.put", "datastore.item.updated", "datastore.item.deleted"]);
    expect(a[1]!.payload).toEqual({ store: "settings", key: "release_day", version: 1 });
    expect(JSON.stringify(a)).not.toMatch(/Friday|Monday|draft"/);
    // Writes carry the plan's limits to the DO.
    expect(storeCalls.find((c) => c.op === "put").limits).toEqual({ itemBytes: 65536, agentBytes: 10485760, agentItems: 10000, stores: 10 });
  });

  it("exports a store as NDJSON", async () => {
    const { env } = setup();
    for (let i = 0; i < 3; i++) await call(env, "PUT", `${base}/notes/items/k${i}`, { value: { i } });
    const res = await call(env, "GET", `${base}/notes/export`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/x-ndjson");
    const lines = res.text.trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => l.key)).toEqual(["k0", "k1", "k2"]);
    expect(lines[2].value).toEqual({ i: 2 });
  });

  it("a viewer reads and cannot write", async () => {
    const owner = setup();
    await call(owner.env, "PUT", `${base}/s/items/k`, { value: 1 });
    // Same database, now as someone with run.read only.
    owner.env.POLICY_WORKER = {
      fetch: jest.fn(async (_u: string, init?: RequestInit) => Response.json({ data: { allow: JSON.parse(String(init?.body)).action === "run.read" } })),
    } as unknown as Fetcher;
    expect((await call(owner.env, "GET", `${base}/s/items/k`)).json.data.value).toBe(1);
    expect((await call(owner.env, "GET", base)).status).toBe(200);
    expect((await call(owner.env, "PUT", `${base}/s/items/k`, { value: 2 })).status).toBe(404);
    expect((await call(owner.env, "PATCH", `${base}/s/items/k`, { merge: { a: 1 } })).status).toBe(404);
    expect((await call(owner.env, "DELETE", `${base}/s/items/k`)).status).toBe(404);
    expect((await call(owner.env, "POST", base, { name: "new" })).status).toBe(404);
    expect((await call(owner.env, "DELETE", `${base}/s`)).status).toBe(404);
    expect((await call(owner.env, "GET", `${base}/s/items/k`)).json.data.version).toBe(1);
  });

  it("another org's agent is not found", async () => {
    const { env } = setup();
    const other = `/v1/organizations/org_${hex(ORG)}/projects/prj_${hex(OTHER_ORG_PRJ)}/datastore`;
    expect((await call(env, "GET", other)).status).toBe(404);
    expect((await call(env, "PUT", `${other}/s/items/k`, { value: 1 })).status).toBe(404);
  });

  it("a write over the item limit is quota_exceeded; the monthly write quota is checked", async () => {
    const { env, db } = setup({
      entitlements: {
        "limit.datastore_item_bytes": { allowed: true, limitValue: 50 },
        "limit.datastore_writes_monthly": { allowed: true, limitValue: 3 },
      },
    });
    const big = await call(env, "PUT", `${base}/s/items/k`, { value: "x".repeat(100) });
    expect(big.status).toBe(403);
    expect(big.json.error.details.limit).toBe("limit.datastore_item_bytes");
    // A refused first write leaves no store behind.
    expect((await call(env, "GET", base)).json.data).toEqual([]);

    db.prepare(
      "INSERT INTO metering_usage_records (id, org_id, metric, quantity, idempotency_key, recorded_at) VALUES ('u1', ?, 'datastore_writes', 3, 'k1', ?)",
    ).run(ORG, new Date().toISOString());
    clearDatastoreCaches(); // the month's count is cached 60 s
    const over = await call(env, "PUT", `${base}/s/items/k`, { value: 1 });
    expect(over.status).toBe(403);
    expect(over.json.error).toMatchObject({ code: "quota_exceeded", details: { limit: "limit.datastore_writes_monthly", value: 3 } });
    // Reads still work over the write quota.
    expect((await call(env, "GET", base)).status).toBe(200);
  });

  it("the store listing tells the console whether the caller may change them, and the plan's limits (DS-8)", async () => {
    const owner = setup({ entitlements: { "limit.datastore_stores": { allowed: true, limitValue: 10 }, "limit.datastore_agent_items": { allowed: true, limitValue: null } } });
    const listed = await call(owner.env, "GET", base);
    expect(listed.json.meta.canWrite).toBe(true);
    expect(listed.json.meta.limits.stores).toBe(10);
    expect(listed.json.meta.limits.agentItems).toBeNull();
    expect(Object.keys(listed.json.meta.limits).sort()).toEqual(["agentBytes", "agentItems", "itemBytes", "stores", "writesMonthly"]);
    owner.env.POLICY_WORKER = {
      fetch: jest.fn(async (_u: string, init?: RequestInit) => Response.json({ data: { allow: JSON.parse(String(init?.body)).action === "run.read" } })),
    } as unknown as Fetcher;
    expect((await call(owner.env, "GET", base)).json.meta.canWrite).toBe(false);
  });

  it("enterprise (null) limits reach the DO as no limit", async () => {
    const { env, storeCalls } = setup({ entitlements: { "limit.datastore_agent_items": { allowed: true, limitValue: null } } });
    await call(env, "PUT", `${base}/s/items/k`, { value: 1 });
    expect(storeCalls.find((c) => c.op === "put").limits.agentItems).toBeNull();
  });
});

describe("usage and metering (DS-3)", () => {
  afterEach(() => jest.restoreAllMocks());

  it("the DO's alarm writes usage back to agent_stores and meters reads and writes once per flush", async () => {
    const { env, db, objects } = setup();
    const t0 = Date.parse("2026-12-06T10:00:00Z");
    const now = jest.spyOn(Date, "now").mockReturnValue(t0);
    await call(env, "PUT", `${base}/drafts/items/a`, { value: { text: "hello" } });
    await call(env, "PUT", `${base}/drafts/items/b`, { value: 2 });
    await call(env, "GET", `${base}/drafts/items/a`);
    const store = [...objects.values()][0]!;

    now.mockReturnValue(t0 + 61_000);
    await store.alarm();
    const row = db.prepare("SELECT item_count, bytes, usage_synced_at FROM agent_stores WHERE name = 'drafts'").get() as any;
    expect(row.item_count).toBe(2);
    expect(row.bytes).toBe(1 + JSON.stringify({ text: "hello" }).length + 1 + 1);
    expect(row.usage_synced_at).not.toBeNull();
    const metered = () =>
      db.prepare("SELECT metric, SUM(quantity) AS q, COUNT(*) AS n FROM metering_usage_records WHERE org_id = ? GROUP BY metric ORDER BY metric").all(ORG);
    expect(metered()).toEqual([
      { metric: "datastore_reads", q: 1, n: 1 },
      { metric: "datastore_writes", q: 2, n: 1 },
    ]);

    // Nothing new: another alarm records nothing.
    now.mockReturnValue(t0 + 200_000);
    await store.alarm();
    expect(metered()).toEqual([
      { metric: "datastore_reads", q: 1, n: 1 },
      { metric: "datastore_writes", q: 2, n: 1 },
    ]);

    // A flush that is retried (the counters were not cleared) records nothing twice.
    await call(env, "PUT", `${base}/drafts/items/c`, { value: 3 });
    const fake = store as unknown as { sql: { exec: (q: string, ...b: unknown[]) => unknown } };
    const seqBefore = (fake.sql.exec("SELECT v FROM meta WHERE k = 'flush_seq'") as any).toArray()[0].v;
    now.mockReturnValue(t0 + 400_000);
    await store.alarm();
    // Roll the DO back to before that flush and flush again.
    fake.sql.exec("UPDATE meta SET v = ? WHERE k = 'flush_seq'", seqBefore);
    fake.sql.exec("UPDATE meta SET v = '1' WHERE k = 'unflushed_writes'");
    now.mockReturnValue(t0 + 600_000);
    await store.alarm();
    expect(metered()).toEqual([
      { metric: "datastore_reads", q: 1, n: 1 },
      { metric: "datastore_writes", q: 3, n: 2 },
    ]);
    expect((db.prepare("SELECT item_count FROM agent_stores WHERE name = 'drafts'").get() as any).item_count).toBe(3);
  });
});

describe("If-Match parsing", () => {
  it("reads a version, * as only-if-absent, and refuses junk", () => {
    const req = (h: Record<string, string>) => new Request("https://x", { headers: h });
    expect(expectedVersion(req({}))).toBeNull();
    expect(expectedVersion(req({ "if-match": "3" }))).toBe(3);
    expect(expectedVersion(req({ "if-match": 'W/"12"' }))).toBe(12);
    expect(expectedVersion(req({ "if-none-match": "*" }))).toBe(0);
    expect(expectedVersion(req({ "if-none-match": '"3"' }))).toBe("bad");
    expect(expectedVersion(req({ "if-match": "0" }))).toBe("bad");
  });
});

describe("sharing a store and its change log (DS-7)", () => {
  afterEach(() => jest.restoreAllMocks());
  const B = "b0000000-0000-4000-8000-00000000000b";
  const pubB = `prj_${hex(B)}`;
  const baseB = `/v1/organizations/org_${hex(ORG)}/projects/${pubB}/datastore`;

  it("shares with another agent of the org, audited; never across orgs; the grantee lists it; revoking and deleting the store remove it", async () => {
    const { env, db } = setup();
    db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(B, ORG, "Agent B", "b", "b");
    await call(env, "POST", base, { name: "drafts" });

    expect((await call(env, "PUT", `${base}/drafts/shares/${pubB}`, { access: "admin" })).status).toBe(422);
    expect((await call(env, "PUT", `${base}/drafts/shares/prj_${hex(PRJ)}`, { access: "read" })).status).toBe(422);
    expect((await call(env, "PUT", `${base}/drafts/shares/prj_${hex(OTHER_ORG_PRJ)}`, { access: "read" })).status).toBe(404);
    expect((await call(env, "PUT", `${base}/nope/shares/${pubB}`, { access: "read" })).status).toBe(404);

    const shared = await call(env, "PUT", `${base}/drafts/shares/${pubB}`, { access: "read" });
    expect(shared.status).toBe(201);
    expect(shared.json.data).toMatchObject({ store: "drafts", agent: pubB, access: "read" });
    expect((await call(env, "PUT", `${base}/drafts/shares/${pubB}`, { access: "read" })).status).toBe(200);
    expect((await call(env, "PUT", `${base}/drafts/shares/${pubB}`, { access: "write" })).json.data.access).toBe("write");
    expect((await call(env, "GET", `${base}/drafts/shares`)).json.data).toEqual([expect.objectContaining({ agent: pubB, access: "write" })]);

    const theirs = await call(env, "GET", baseB);
    expect(theirs.json.data).toEqual([
      { name: "drafts", description: null, itemCount: 0, bytes: 0, access: "write", owner: { id: `prj_${hex(PRJ)}`, name: "Ops bot" } },
    ]);
    // The owner's own listing marks its stores as its own.
    expect((await call(env, "GET", base)).json.data[0]).toMatchObject({ name: "drafts", access: "own" });

    expect((await call(env, "DELETE", `${base}/drafts/shares/${pubB}`)).json.data).toEqual({ store: "drafts", agent: pubB, revoked: true });
    expect((await call(env, "DELETE", `${base}/drafts/shares/${pubB}`)).status).toBe(404);
    expect((await call(env, "GET", baseB)).json.data).toEqual([]);

    await call(env, "PUT", `${base}/drafts/shares/${pubB}`, { access: "read" });
    await call(env, "DELETE", `${base}/drafts`);
    expect(db.prepare("SELECT COUNT(*) AS n FROM agent_store_shares").get()).toEqual({ n: 0 });

    // Granted (twice: read, then write), revoked, granted again; an unchanged PUT is not audited.
    expect(audits(db).filter((a) => a.type.startsWith("datastore.share.")).map((a) => [a.type, a.payload.access ?? null])).toEqual([
      ["datastore.share.granted", "read"],
      ["datastore.share.granted", "write"],
      ["datastore.share.revoked", null],
      ["datastore.share.granted", "read"],
    ]);
  });

  it("shares need bot.config.write; the change log needs run.read", async () => {
    const { env, db } = setup({ allow: (a) => a === "run.read" });
    db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(B, ORG, "Agent B", "b", "b");
    db.prepare("INSERT INTO agent_stores (org_id, project_id, name, created_at, updated_at) VALUES (?, ?, 'drafts', 'x', 'x')").run(ORG, PRJ);
    expect((await call(env, "PUT", `${base}/drafts/shares/${pubB}`, { access: "read" })).status).toBe(404);
    expect((await call(env, "GET", `${base}/drafts/shares`)).status).toBe(404);
    expect((await call(env, "GET", `${base}/drafts/changes`)).status).toBe(200);
  });

  it("reads the store's change log after a seq", async () => {
    const { env } = setup();
    await call(env, "PUT", `${base}/notes/items/a`, { value: 1 });
    await call(env, "PUT", `${base}/notes/items/b`, { value: 2 });
    const all = await call(env, "GET", `${base}/notes/changes`);
    expect(all.json.data.changes.map((c: any) => [c.key, c.op, c.by])).toEqual([
      ["a", "put", `user:${USER}`],
      ["b", "put", `user:${USER}`],
    ]);
    const after = await call(env, "GET", `${base}/notes/changes?since=${all.json.data.changes[0].seq}&limit=5`);
    expect(after.json.data.changes.map((c: any) => c.key)).toEqual(["b"]);
    expect((await call(env, "GET", `${base}/notes/changes?since=abc`)).status).toBe(422);
    expect((await call(env, "GET", `${base}/nope/changes`)).status).toBe(404);
  });
});

describe("a store's JSON Schema from the console (DS-9)", () => {
  afterEach(() => jest.restoreAllMocks());
  const SCHEMA = { type: "object", required: ["day"], properties: { day: { enum: ["Mon", "Fri"] } } };

  it("setting a schema reports failing items and is audited; a bad value is refused with schema_invalid; clearing it lets any value in", async () => {
    const { env, db } = setup();
    await call(env, "PUT", `${base}/settings/items/ok`, { value: { day: "Fri" } });
    await call(env, "PUT", `${base}/settings/items/old`, { value: { day: "Sun" } });

    const set = await call(env, "PATCH", `${base}/settings`, { schema: SCHEMA });
    expect(set.status).toBe(200);
    expect(set.json.data).toMatchObject({ name: "settings", schema: SCHEMA, schemaVersion: 1, schemaCheck: { checked: 2, failing: 1, examples: [{ key: "old", path: "/day" }] } });
    expect(audits(db).at(-1)).toEqual({ type: "datastore.store.updated", payload: expect.objectContaining({ store: "settings", fields: ["schema"], schemaVersion: 1, failing: 1 }) });
    expect((await call(env, "GET", `${base}/settings`)).json.data).toMatchObject({ schema: SCHEMA, schemaVersion: 1 });
    // The old item stays as it was.
    expect((await call(env, "GET", `${base}/settings/items/old`)).json.data.value).toEqual({ day: "Sun" });

    const bad = await call(env, "PUT", `${base}/settings/items/ok`, { value: { day: "Sat" } }, { "if-match": "1" });
    expect(bad.status).toBe(422);
    expect(bad.json.error).toMatchObject({ code: "schema_invalid", details: { store: "settings", key: "ok", errors: [{ path: "/day", message: expect.any(String) }] } });
    const merged = await call(env, "PATCH", `${base}/settings/items/ok`, { merge: { day: 5 } });
    expect(merged.status).toBe(422);
    expect((await call(env, "PUT", `${base}/settings/items/ok`, { value: { day: "Mon" } })).status).toBe(200);

    const cleared = await call(env, "PATCH", `${base}/settings`, { schema: null });
    expect(cleared.json.data).toMatchObject({ schema: null, schemaVersion: 2, schemaCheck: null });
    expect((await call(env, "PUT", `${base}/settings/items/ok`, { value: "anything" })).status).toBe(200);
    // A description alone leaves the schema be.
    await call(env, "PATCH", `${base}/settings`, { schema: SCHEMA });
    const described = await call(env, "PATCH", `${base}/settings`, { description: "Release settings" });
    expect(described.json.data).toMatchObject({ description: "Release settings", schema: SCHEMA, schemaVersion: 3 });
    expect(described.json.data.schemaCheck).toBeUndefined();
  });

  it("refuses a schema over 16 KB or one that does not compile, and a viewer cannot set one", async () => {
    const { env } = setup();
    await call(env, "PUT", `${base}/settings/items/ok`, { value: { day: "Fri" } });
    const huge = await call(env, "PATCH", `${base}/settings`, { schema: { type: "object", description: "x".repeat(17 * 1024) } });
    expect(huge.status).toBe(400);
    expect(huge.json.error.message).toMatch(/16384 bytes/);
    expect((await call(env, "PATCH", `${base}/settings`, { schema: { $ref: "#/nope" } })).status).toBe(400);
    expect((await call(env, "GET", `${base}/settings`)).json.data).toMatchObject({ schema: null, schemaVersion: 0 });
    expect((await call(env, "PATCH", `${base}/missing`, { schema: SCHEMA })).status).toBe(404);

    env.POLICY_WORKER = {
      fetch: jest.fn(async (_u: string, init?: RequestInit) => Response.json({ data: { allow: JSON.parse(String(init?.body)).action === "run.read" } })),
    } as unknown as Fetcher;
    expect((await call(env, "PATCH", `${base}/settings`, { schema: SCHEMA })).status).toBe(404);
  });
});
