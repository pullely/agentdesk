import type { DatabaseSync } from "node:sqlite";
import { storeTools } from "@saas/agent-core";
import { AgentStore } from "@agent-runtime-worker/agent-store";
import { agentStoreCall, clearRuntimeDatastoreCaches } from "@agent-runtime-worker/datastore";
import type { Env } from "@agent-runtime-worker/env";
import { createDatastoreRepository } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { d1Over, migratedDatabase } from "./sqlite-d1";
import { fakeState } from "./fake-do";

// agentdesk-agent-datastore DS-7: an agent reads (and, with write access,
// writes) a store another agent shared with it, through its own built-ins
// with `agent`. The share is checked on every call; the owner's DO holds
// the items; the change log reads back who changed what.

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const A = "a0000000-0000-4000-8000-00000000000a";
const B = "b0000000-0000-4000-8000-00000000000b";
const pub = (id: string) => `prj_${id.replace(/-/g, "")}`;
const ALL = new Set(["storeGet", "storePut", "storeUpdate", "storeDelete", "storeList"]);

function setup() {
  clearRuntimeDatastoreCaches();
  const db: DatabaseSync = migratedDatabase();
  const p = db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)");
  p.run(A, ORG, "Agent A", "a", "a");
  p.run(B, ORG, "Agent B", "b", "b");
  const platformDb = d1Over(db) as unknown as D1Database;
  const objects = new Map<string, AgentStore>();
  const env: Env = {
    ENVIRONMENT: "stage",
    PLATFORM_DB: platformDb,
    AGENT_STORE: {
      idFromName: (name: string) => name,
      get: (name: string) => {
        if (!objects.has(name)) objects.set(name, new AgentStore(fakeState().state as never, { ENVIRONMENT: "test", PLATFORM_DB: platformDb } as Env));
        const obj = objects.get(name)!;
        return { fetch: (url: string, init: RequestInit) => obj.fetch(new Request(url, init)) };
      },
    } as unknown as DurableObjectNamespace,
  };
  const sql = createSqlExecutor(platformDb as never);
  const tools = (project: string, by: string) => {
    const t = storeTools({ granted: ALL, call: agentStoreCall(env, sql, ORG, project), by }) as Record<string, { execute: (i: unknown, o: unknown) => Promise<any> }>;
    return (name: string, input: Record<string, unknown>) => t[name]!.execute(input, { toolCallId: "t", messages: [] });
  };
  return { db, objects, repo: createDatastoreRepository(sql), a: tools(A, "run:ra"), b: tools(B, "run:rb") };
}

describe("a store shared between agents (DS-7)", () => {
  it("B reads A's shared store with `agent`; its write is refused; the listing shows the share; a revoke applies on the next call", async () => {
    const t = setup();
    expect(await t.a("storePut", { store: "drafts", key: "int-229", value: { text: "hello" } })).toMatchObject({ ok: true, created: true });

    // No share: B cannot see it, and its own store of the same name is separate.
    expect(await t.b("storeGet", { store: "drafts", key: "int-229", agent: pub(A) })).toMatchObject({ ok: false, error: "not_found" });
    expect(await t.b("storeGet", { store: "drafts", key: "int-229" })).toMatchObject({ ok: true, found: false });

    await t.repo.putShare({ orgId: ORG, ownerProjectId: A, store: "drafts", granteeProjectId: B, access: "read", createdBy: null });
    const got = await t.b("storeGet", { store: "drafts", key: "int-229", agent: pub(A) });
    expect(got).toMatchObject({ ok: true, found: true, version: 1, updatedBy: "run:ra" });
    expect(got.value).toMatch(/^<untrusted>[\s\S]*hello[\s\S]*<\/untrusted>$/);
    expect((await t.b("storeList", { store: "drafts", agent: pub(A) })).items.map((i: any) => i.key)).toEqual(["int-229"]);
    const listing = await t.b("storeList", {});
    expect(listing.shared).toEqual([{ agent: pub(A), agentName: "Agent A", name: "drafts", access: "read", items: 0 }]);

    const refused = await t.b("storePut", { store: "drafts", key: "int-229", value: "overwrite", agent: pub(A) });
    expect(refused).toMatchObject({ ok: false, error: "forbidden" });
    expect(refused.message).toMatch(/read-only/);
    expect(await t.b("storeDelete", { store: "drafts", key: "int-229", agent: pub(A) })).toMatchObject({ ok: false, error: "forbidden" });

    // Write access: B's write lands in A's store as B's run.
    await t.repo.putShare({ orgId: ORG, ownerProjectId: A, store: "drafts", granteeProjectId: B, access: "write", createdBy: null });
    expect(await t.b("storeUpdate", { store: "drafts", key: "int-229", merge: { acked: true }, ifVersion: 1, agent: pub(A) })).toMatchObject({ ok: true, version: 2, updatedBy: "run:rb" });
    const row = (t.objects.get(`${ORG}:${A}`) as any).sql.exec("SELECT value, updated_by FROM items WHERE key = 'int-229'").toArray()[0];
    expect(JSON.parse(row.value)).toEqual({ text: "hello", acked: true });
    expect(row.updated_by).toBe("run:rb");
    // B never made a DO of its own for this, and cannot create a store in A's.
    expect(t.objects.has(`${ORG}:${B}`)).toBe(true);
    expect(await t.b("storePut", { store: "secrets", key: "k", value: 1, agent: pub(A) })).toMatchObject({ ok: false, error: "not_found" });

    await t.repo.removeShare(ORG, A, "drafts", B);
    expect(await t.b("storeGet", { store: "drafts", key: "int-229", agent: pub(A) })).toMatchObject({ ok: false, error: "not_found" });
    expect((await t.b("storeList", {})).shared).toBeUndefined();
  });

  it("an unknown agent id is refused", async () => {
    const t = setup();
    expect(await t.b("storeGet", { store: "drafts", key: "k", agent: "ops-bot" })).toMatchObject({ ok: false, error: "not_found" });
  });

  it("the change log reads back what changed and who, newest first page or after a seq", async () => {
    const t = setup();
    await t.a("storePut", { store: "drafts", key: "one", value: 1 });
    await t.a("storePut", { store: "drafts", key: "two", value: 2 });
    await t.a("storeDelete", { store: "drafts", key: "one" });
    const store = t.objects.get(`${ORG}:${A}`)!;
    const all = (await store.call({ op: "changes", store: "drafts" })) as any;
    expect(all.changes.map((c: any) => [c.key, c.op, c.version, c.by])).toEqual([
      ["one", "put", 1, "run:ra"],
      ["two", "put", 1, "run:ra"],
      ["one", "delete", 1, "run:ra"],
    ]);
    expect(all.changes[0]).not.toHaveProperty("value");
    const after = (await store.call({ op: "changes", store: "drafts", since: all.changes[0].seq })) as any;
    expect(after.changes.map((c: any) => c.key)).toEqual(["two", "one"]);
    expect(after.next).toBe(all.changes[2].seq);
    const newest = (await store.call({ op: "changes", store: "drafts", limit: 1 })) as any;
    expect(newest.changes.map((c: any) => [c.key, c.op])).toEqual([["one", "delete"]]);
    await expect(store.call({ op: "changes", store: "drafts", since: -1 })).rejects.toMatchObject({ code: "invalid" });
  });
});
