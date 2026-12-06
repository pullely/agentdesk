import { jest } from "@jest/globals";
import worker from "@agent-runtime-worker/index";
import { AgentStore } from "@agent-runtime-worker/agent-store";
import type { Env } from "@agent-runtime-worker/env";
import type { StoreRequest } from "@saas/agent-core/datastore";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeState } from "./fake-do";

// agentdesk-agent-datastore DS-2: the AgentStore Durable Object on a
// node:sqlite-backed state — the real SQL, compare-and-set, increment and
// append, filters and cursors, expiry by alarm, limits and the secret check.

const BY = "run:run_1";
type Res = { status: number; body: any };

async function newStore() {
  const fake = fakeState();
  const store = new AgentStore(fake.state as never, { ENVIRONMENT: "test" } as Env);
  await new Promise((r) => setTimeout(r, 0));
  const call = async (req: Record<string, unknown>): Promise<Res> => {
    const res = await store.fetch(new Request("https://agent-store/call", { method: "POST", body: JSON.stringify(req) }));
    return { status: res.status, body: await res.json() };
  };
  return { store, call, ...fake };
}

const put = (store: string, key: string, value: unknown, extra: Record<string, unknown> = {}) => ({ op: "put", store, key, value, by: BY, ...extra });

describe("AgentStore: items", () => {
  it("puts, gets, updates, deletes and lists", async () => {
    const { call } = await newStore();
    const created = await call(put("drafts", "draft:int-229:ack-1", { status: "draft", slack: { ts: "1.0" } }));
    expect(created.status).toBe(200);
    expect(created.body.data).toMatchObject({ created: true, item: { version: 1, updatedBy: BY, expiresAt: null } });

    const got = await call({ op: "get", store: "drafts", key: "draft:int-229:ack-1" });
    expect(got.body.data).toMatchObject({ store: "drafts", key: "draft:int-229:ack-1", value: { status: "draft", slack: { ts: "1.0" } }, version: 1 });

    const updated = await call({ op: "update", store: "drafts", key: "draft:int-229:ack-1", merge: { status: "sent", slack: null }, by: "mcp:mcc_1" });
    expect(updated.body.data).toMatchObject({ created: false, item: { value: { status: "sent" }, version: 2, updatedBy: "mcp:mcc_1" } });

    await call(put("drafts", "draft:int-230:ack-1", { status: "draft" }));
    const listed = await call({ op: "list", store: "drafts" });
    expect(listed.body.data.items.map((i: any) => i.key)).toEqual(["draft:int-229:ack-1", "draft:int-230:ack-1"]);
    expect(listed.body.data.cursor).toBeNull();

    const deleted = await call({ op: "delete", store: "drafts", key: "draft:int-229:ack-1", by: BY });
    expect(deleted.body.data).toEqual({ deleted: true, version: 2 });
    expect((await call({ op: "get", store: "drafts", key: "draft:int-229:ack-1" })).status).toBe(404);
    expect((await call({ op: "delete", store: "drafts", key: "draft:int-229:ack-1", by: BY })).status).toBe(404);

    const stores = await call({ op: "stores" });
    expect(stores.body.data.stores).toEqual([expect.objectContaining({ name: "drafts", items: 1 })]);
    expect(stores.body.data.usage.items).toBe(1);
    expect(stores.body.data.usage.bytes).toBe("draft:int-230:ack-1".length + JSON.stringify({ status: "draft" }).length);
  });

  it("compare-and-set: a stale if_version conflicts with the current version; 0 only creates", async () => {
    const { call } = await newStore();
    expect((await call(put("settings", "release", "Friday", { ifVersion: 0 }))).status).toBe(200);
    const again = await call(put("settings", "release", "Monday", { ifVersion: 0 }));
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({ code: "version_conflict", details: { current: { version: 1, value: "Friday" } } });

    expect((await call(put("settings", "release", "Monday", { ifVersion: 1 }))).body.data.item.version).toBe(2);
    const stale = await call(put("settings", "release", "Tuesday", { ifVersion: 1 }));
    expect(stale.body.error.details.current).toEqual({ version: 2, value: "Monday" });
    const staleUpdate = await call({ op: "update", store: "settings", key: "release", merge: { a: 1 }, ifVersion: 1, by: BY });
    expect(staleUpdate.status).toBe(409);
    const staleDelete = await call({ op: "delete", store: "settings", key: "release", ifVersion: 1, by: BY });
    expect(staleDelete.status).toBe(409);
    const missing = await call(put("settings", "other", 1, { ifVersion: 3 }));
    expect(missing.body.error).toMatchObject({ code: "version_conflict", details: { current: null } });
    expect((await call({ op: "get", store: "settings", key: "release" })).body.data.value).toBe("Monday");
  });

  it("increment and append are atomic, start a missing item as {}, and refuse wrong types", async () => {
    const { call } = await newStore();
    const first = await call({ op: "update", store: "stats", key: "mail", increment: { count: 1, "by.day": 2 }, append: { ids: "m_1" }, by: BY });
    expect(first.body.data).toMatchObject({ created: true, item: { version: 1, value: { count: 1, by: { day: 2 }, ids: ["m_1"] } } });
    // Twenty writers, one after another on the same object: no lost update.
    await Promise.all(Array.from({ length: 20 }, (_, i) => call({ op: "update", store: "stats", key: "mail", increment: { count: 1 }, append: { ids: `m_${i + 2}` }, by: BY })));
    const got = (await call({ op: "get", store: "stats", key: "mail" })).body.data;
    expect(got.value.count).toBe(21);
    expect(got.value.ids).toHaveLength(21);
    expect(got.version).toBe(21);

    const notNumber = await call({ op: "update", store: "stats", key: "mail", increment: { ids: 1 }, by: BY });
    expect(notNumber.status).toBe(422);
    expect(notNumber.body.error.code).toBe("type_mismatch");
    const notArray = await call({ op: "update", store: "stats", key: "mail", append: { count: "x" }, by: BY });
    expect(notArray.body.error.code).toBe("type_mismatch");
    // A failed update changes nothing, not even part of it.
    const partial = await call({ op: "update", store: "stats", key: "mail", merge: { flag: true }, increment: { ids: 1 }, by: BY });
    expect(partial.status).toBe(422);
    expect((await call({ op: "get", store: "stats", key: "mail" })).body.data).toMatchObject({ version: 21, value: expect.not.objectContaining({ flag: true }) });

    await call(put("stats", "scalar", 5));
    expect((await call({ op: "update", store: "stats", key: "scalar", increment: { n: 1 }, by: BY })).body.error.code).toBe("type_mismatch");
    expect((await call({ op: "update", store: "stats", key: "x", by: BY })).body.error.code).toBe("invalid");
  });

  it("filters with where and prefix, and pages with a cursor", async () => {
    const { call } = await newStore();
    for (let i = 1; i <= 12; i++) {
      await call(put("drafts", `draft:${i % 2 ? "a" : "b"}:${String(i).padStart(2, "0")}`, { n: i, status: i % 3 ? "draft" : "sent", ok: i % 4 === 0 }));
    }
    const sent = await call({ op: "list", store: "drafts", where: [{ path: "status", op: "eq", value: "sent" }] });
    expect(sent.body.data.items.map((i: any) => i.value.n)).toEqual([3, 9, 6, 12]);

    const big = await call({ op: "list", store: "drafts", prefix: "draft:a:", where: [{ path: "n", op: "gte", value: 5 }, { path: "status", op: "ne", value: "sent" }] });
    expect(big.body.data.items.map((i: any) => i.value.n)).toEqual([5, 7, 11]);
    const bools = await call({ op: "list", store: "drafts", where: [{ path: "ok", op: "eq", value: true }] });
    expect(bools.body.data.items.map((i: any) => i.value.n)).toEqual([4, 8, 12]);
    const among = await call({ op: "list", store: "drafts", where: [{ path: "n", op: "in", value: [1, 2, 99] }] });
    expect(among.body.data.items).toHaveLength(2);
    const has = await call({ op: "list", store: "drafts", where: [{ path: "missing", op: "exists" }] });
    expect(has.body.data.items).toHaveLength(0);

    const keys: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: Res = await call({ op: "list", store: "drafts", limit: 5, cursor });
      keys.push(...page.body.data.items.map((i: any) => i.key));
      cursor = page.body.data.cursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(keys).toHaveLength(12);
    expect([...keys].sort()).toEqual(keys);

    // An exact last page gives no cursor.
    const exact = await call({ op: "list", store: "drafts", prefix: "draft:a:", limit: 6 });
    expect(exact.body.data).toMatchObject({ cursor: null });
    expect(exact.body.data.items).toHaveLength(6);

    for (const bad of [
      { where: [{ path: "a'); DROP TABLE items; --", op: "eq", value: 1 }] },
      { where: [{ path: "a.b.c.d.e.f", op: "eq", value: 1 }] },
      { where: [{ path: "a", op: "like", value: "x" }] },
      { where: Array.from({ length: 6 }, () => ({ path: "a", op: "exists" })) },
      { limit: 101 },
      { cursor: "not a cursor!" },
    ]) {
      const res = await call({ op: "list", store: "drafts", ...bad });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("invalid");
    }
  });

  it("a filtered scan stops at 1,000 rows and returns a cursor", async () => {
    const { call, db } = await newStore();
    await call(put("big", "seed", {}));
    const insert = db.prepare(`INSERT INTO items (store, key, value, bytes, version, updated_at, updated_by) VALUES ('big', ?, ?, 10, 1, '2026-12-06T00:00:00.000Z', 'run:x')`);
    for (let i = 0; i < 1500; i++) insert.run(`k${String(i).padStart(5, "0")}`, JSON.stringify({ hit: i === 1200 }));
    const first = await call({ op: "list", store: "big", where: [{ path: "hit", op: "eq", value: true }] });
    expect(first.body.data.items).toEqual([]);
    expect(first.body.data.cursor).toEqual(expect.any(String));
    const second = await call({ op: "list", store: "big", where: [{ path: "hit", op: "eq", value: true }], cursor: first.body.data.cursor });
    expect(second.body.data.items.map((i: any) => i.key)).toEqual(["k01200"]);
    expect(second.body.data.cursor).toBeNull();
  });
});

describe("AgentStore: expiry", () => {
  afterEach(() => jest.restoreAllMocks());

  it("an expired item reads as absent and the alarm deletes it", async () => {
    const { call, store, alarm, db } = await newStore();
    const t0 = Date.parse("2026-12-06T10:00:00Z");
    const now = jest.spyOn(Date, "now").mockReturnValue(t0);
    const res = await call(put("processed_mail", "m_1", true, { ttlSeconds: 60 }));
    expect(res.body.data.item.expiresAt).toBe("2026-12-06T10:01:00.000Z");
    await call(put("processed_mail", "m_2", true));
    expect(alarm()).toBe(t0 + 60_000);

    now.mockReturnValue(t0 + 61_000);
    expect((await call({ op: "get", store: "processed_mail", key: "m_1" })).status).toBe(404);
    expect((await call({ op: "list", store: "processed_mail" })).body.data.items.map((i: any) => i.key)).toEqual(["m_2"]);
    // A put over an expired item starts again at version 1.
    expect((await call(put("processed_mail", "m_3", 1, { ttlSeconds: 1 }))).body.data.item.version).toBe(1);

    now.mockReturnValue(t0 + 70_000);
    await store.alarm();
    expect(db.prepare(`SELECT key FROM items ORDER BY key`).all().map((r: any) => r.key)).toEqual(["m_2"]);
    expect(db.prepare(`SELECT key, op FROM changes WHERE op = 'expire' ORDER BY key`).all()).toEqual([
      { key: "m_1", op: "expire" },
      { key: "m_3", op: "expire" },
    ]);
    expect((await call({ op: "stores" })).body.data.usage.items).toBe(1);
  });

  it("the change log keeps 7 days", async () => {
    const { call, store, db } = await newStore();
    const t0 = Date.parse("2026-12-01T00:00:00Z");
    const now = jest.spyOn(Date, "now").mockReturnValue(t0);
    await call(put("s", "a", 1));
    now.mockReturnValue(t0 + 8 * 24 * 3600 * 1000);
    await call(put("s", "b", 1));
    await store.alarm();
    expect(db.prepare(`SELECT key FROM changes`).all().map((r: any) => r.key)).toEqual(["b"]);
  });
});

describe("AgentStore: limits and guardrails", () => {
  it("refuses an over-size value, a count over the limit and a store over the limit", async () => {
    const { call } = await newStore();
    const limits = { itemBytes: 100, agentItems: 3, agentBytes: 1000, stores: 2 };
    const tooBig = await call(put("s", "k", "x".repeat(200), { limits }));
    expect(tooBig.status).toBe(403);
    expect(tooBig.body.error).toMatchObject({ code: "quota_exceeded", details: { limit: "limit.datastore_item_bytes" } });

    for (const k of ["a", "b", "c"]) expect((await call(put("s", k, 1, { limits }))).status).toBe(200);
    const fourth = await call(put("s", "d", 1, { limits }));
    expect(fourth.body.error.details.limit).toBe("limit.datastore_agent_items");
    // Overwriting an existing item does not count as a new one.
    expect((await call(put("s", "a", 2, { limits }))).status).toBe(200);

    await call({ op: "delete", store: "s", key: "c", by: BY });
    expect((await call(put("t", "a", 1, { limits }))).status).toBe(200);
    const third = await call(put("u", "a", 1, { limits }));
    expect(third.body.error.details.limit).toBe("limit.datastore_stores");
    expect((await call({ op: "create_store", store: "u", by: BY, limits })).body.error.details.limit).toBe("limit.datastore_stores");

    const bytes = await call(put("s", "a", "y".repeat(90), { limits: { ...limits, itemBytes: 1000, agentBytes: 50 } }));
    expect(bytes.body.error.details.limit).toBe("limit.datastore_agent_bytes");

    // No limits sent: the free plan's apply (64 KB an item).
    expect((await call(put("s", "a", "z".repeat(70 * 1024)))).body.error.details.limit).toBe("limit.datastore_item_bytes");
  });

  it("refuses secret-looking values", async () => {
    const { call } = await newStore();
    for (const value of [
      { token: "xoxb-12345678901-abcdefghijkl" },
      "sk-ant-api03-abcdefghijklmnopqrstuvwxyz",
      ["-----BEGIN RSA PRIVATE KEY-----\nMIIE..."],
      { gh: "ghp_" + "a".repeat(36) },
      { aws: "AKIAABCDEFGHIJKLMNOP" },
      { jwt: "eyJhbGciOiJIUzI1NiJ9." + "a".repeat(80) + "." + "b".repeat(40) },
    ]) {
      const res = await call(put("s", "k", value));
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe("looks_like_secret");
      expect(res.body.error.message).toContain("vault");
    }
    expect((await call(put("s", "k", { note: "ask-for-the-sk-key-later", jwt: "eyJ.short.x" }))).status).toBe(200);
  });

  it("validates names, keys and who wrote", async () => {
    const { call } = await newStore();
    expect((await call(put("Bad Name", "k", 1))).body.error.code).toBe("invalid");
    expect((await call(put("s", "", 1))).body.error.code).toBe("invalid");
    expect((await call(put("s", "a\nb", 1))).body.error.code).toBe("invalid");
    expect((await call(put("s", "k".repeat(257), 1))).body.error.code).toBe("invalid");
    expect((await call({ op: "put", store: "s", key: "k", value: 1, by: "someone" })).body.error.code).toBe("invalid");
    expect((await call({ op: "put", store: "s", key: "k", by: BY })).body.error.code).toBe("invalid");
    expect((await call(put("s", "k", 1, { ttlSeconds: 0 }))).body.error.code).toBe("invalid");
    expect((await call({ op: "nope" })).body.error.code).toBe("invalid");
  });

  it("limits the write rate per agent: a burst of 100, then rate_limited", async () => {
    const t0 = Date.parse("2026-12-06T12:00:00Z");
    const now = jest.spyOn(Date, "now").mockReturnValue(t0);
    try {
      const { store } = await newStore();
      const write = (i: number) => store.call({ op: "put", store: "s", key: `k${i}`, value: i, by: BY } as StoreRequest);
      for (let i = 0; i < 100; i++) await write(i);
      await expect(write(100)).rejects.toMatchObject({ code: "rate_limited", details: { retryAfterMs: 50 } });
      now.mockReturnValue(t0 + 1000);
      for (let i = 0; i < 20; i++) await write(200 + i);
      await expect(write(300)).rejects.toMatchObject({ code: "rate_limited" });
      // Reads are not rate limited.
      expect(await store.call({ op: "get", store: "s", key: "k1" })).toMatchObject({ value: 1 });
    } finally {
      now.mockRestore();
    }
  });

  it("deletes a store and its items", async () => {
    const { call, db } = await newStore();
    for (let i = 0; i < 5; i++) await call(put("old", `k${i}`, i));
    await call(put("keep", "k", 1));
    const res = await call({ op: "delete_store", store: "old", by: "user:usr_1" });
    expect(res.body.data).toEqual({ deleted: 5, done: true });
    expect((await call({ op: "stores" })).body.data.stores.map((s: any) => s.name)).toEqual(["keep"]);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM items WHERE store = 'old'`).get()).toEqual({ n: 0 });
    expect((await call({ op: "delete_store", store: "old", by: "user:usr_1" })).body.data).toEqual({ deleted: 0, done: true });
  });
});

describe("agent-runtime-worker: the store door", () => {
  function envWithStore(): Env {
    const objects = new Map<string, AgentStore>();
    const ns = {
      idFromName: (name: string) => name,
      get: (id: string) => {
        if (!objects.has(id)) objects.set(id, new AgentStore(fakeState().state as never, { ENVIRONMENT: "test" } as Env));
        const obj = objects.get(id)!;
        return { fetch: (url: string, init: RequestInit) => obj.fetch(new Request(url, init)) };
      },
    };
    return { ENVIRONMENT: "stage", AGENT_STORE: ns } as unknown as Env;
  }
  const post = (env: Env, body: unknown) =>
    worker.fetch(new Request("https://x/internal/store", { method: "POST", body: JSON.stringify(body) }), env);

  it("routes POST /internal/store to the agent's own AgentStore", async () => {
    const env = envWithStore();
    await new Promise((r) => setTimeout(r, 0));
    const a = { orgId: "org_1", projectId: "prj_a" };
    expect((await post(env, { ...a, op: "put", store: "s", key: "k", value: "A", by: BY })).status).toBe(200);
    expect((await post(env, { orgId: "org_1", projectId: "prj_b", op: "get", store: "s", key: "k" })).status).toBe(404);
    const got = await post(env, { ...a, op: "get", store: "s", key: "k" });
    expect(((await got.json()) as any).data.value).toBe("A");
    expect((await post(env, { op: "get", store: "s", key: "k" })).status).toBe(422);
    expect((await post(env, { orgId: "org:1", projectId: "prj_a", op: "stores" })).status).toBe(422);
  });

  it("health reports the store bound, and 503 without it", async () => {
    const h = await worker.fetch(new Request("https://x/health"), envWithStore());
    expect(((await h.json()) as any).data).toMatchObject({ status: "ok", store: true });
    const bare = { ENVIRONMENT: "stage" } as Env;
    expect(((await (await worker.fetch(new Request("https://x/health"), bare)).json()) as any).data.store).toBe(false);
    expect((await post(bare, { orgId: "o", projectId: "p", op: "stores" })).status).toBe(503);
  });
});

describe("wrangler: the AGENT_STORE binding", () => {
  it("renders the binding and the v2 migration for dev, stage and prod", () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
    const app = join(root, "apps/agent-runtime-worker");
    const out = join(mkdtempSync(join(tmpdir(), "wire-")), "wrangler.jsonc");
    const r = spawnSync(process.execPath, [join(root, "tooling/wire/render.mjs"), "--template", join(app, "wrangler.template.jsonc"), "--out", out, "--map", join(app, "wiring.fixture.json")], { encoding: "utf-8" });
    expect(r.status).toBe(0);
    const config = JSON.parse(readFileSync(out, "utf-8").replace(/^\s*\/\/.*$/gm, ""));
    for (const env of ["dev", "stage", "prod"]) {
      const e = config.env[env];
      expect(e.durable_objects.bindings).toContainEqual({ name: "AGENT_STORE", class_name: "AgentStore" });
      expect(e.migrations).toEqual([
        { tag: "v1", new_sqlite_classes: ["ThreadAgent"] },
        { tag: "v2", new_sqlite_classes: ["AgentStore"] },
      ]);
    }
  });
});
