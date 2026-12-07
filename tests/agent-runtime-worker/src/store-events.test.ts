import type { DatabaseSync } from "node:sqlite";
import { storeTools } from "@saas/agent-core";
import { AgentStore } from "@agent-runtime-worker/agent-store";
import { agentStoreCall, clearRuntimeDatastoreCaches } from "@agent-runtime-worker/datastore";
import type { Env } from "@agent-runtime-worker/env";
import { createRelaysRepository, createStoreWatchesRepository, mcpWriterOf } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { d1Over, migratedDatabase } from "./sqlite-d1";
import { fakeState } from "./fake-do";

// agentdesk-agent-datastore DS-10: after a write commits, the AgentStore
// writes one `store` event per relay watching the store — the key, op,
// version and writer, never the value — and quick changes to one key
// collapse into one event the relay has not been given yet.

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const A = "a0000000-0000-4000-8000-00000000000a";
const CLIENT = "c0000000-0000-4000-8000-00000000000c";
const ALL = new Set(["storeGet", "storePut", "storeUpdate", "storeDelete", "storeList"]);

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
  const toolsAs = (by: string) => {
    const t = storeTools({ granted: ALL, call: agentStoreCall(env, sql, ORG, A), by }) as Record<string, { execute: (i: unknown, o: unknown) => Promise<any> }>;
    return (name: string, input: Record<string, unknown>) => t[name]!.execute(input, { toolCallId: "t", messages: [] });
  };
  const direct = async (req: Record<string, unknown>) => {
    const res = await doFor(`${ORG}:${A}`).fetch(new Request("https://agent-store/call", { method: "POST", body: JSON.stringify({ ...req, tenant: { orgId: ORG, projectId: A } }) }));
    return { status: res.status, body: (await res.json()) as any };
  };
  return { tool: toolsAs("run:r1"), toolsAs, direct, relays: createRelaysRepository(sql), watches: createStoreWatchesRepository(sql) };
}

async function watching(t: ReturnType<typeof setup>, prefix: string | null = null) {
  const relay = await t.relays.createRelay({ orgId: ORG, projectId: A, clientId: CLIENT, teamId: "T1", channelId: "C1", threadTs: "1700000000.000100", title: "watching" });
  await t.watches.addWatch({ orgId: ORG, clientId: CLIENT, relayId: relay.id, ownerProjectId: A, store: "drafts", prefix });
  return relay;
}

const changes = async (t: ReturnType<typeof setup>, relayId: string) => (await t.relays.eventsAfter([relayId], 0)).map((e): Record<string, unknown> => ({ kind: e.kind, ...(JSON.parse(e.text!) as Record<string, unknown>) }));

describe("store events from the AgentStore (DS-10)", () => {
  it("a watched put, update and delete each become one store event without the value", async () => {
    const t = setup();
    // The first write makes the store (and the DO's tenant); nothing watches yet.
    expect(await t.tool("storePut", { store: "drafts", key: "seed", value: { n: 0 } })).toMatchObject({ ok: true });
    const relay = await watching(t);
    await t.direct({ op: "watches_changed", store: "drafts" });

    expect(await t.tool("storePut", { store: "drafts", key: "post-1", value: { title: "SECRET-ISH TITLE" } })).toMatchObject({ ok: true, version: 1 });
    expect(await t.tool("storeUpdate", { store: "drafts", key: "post-2", merge: { title: "x" } })).toMatchObject({ ok: true });
    await t.relays.markDelivered(relay.id, (await t.relays.eventsAfter([relay.id], 0)).at(-1)!.seq);
    expect(await t.tool("storeDelete", { store: "drafts", key: "post-1" })).toMatchObject({ ok: true });

    const got = await changes(t, relay.id);
    expect(got).toEqual([
      { kind: "store", owner: A, store: "drafts", key: "post-1", op: "put", version: 1, by: "run:r1" },
      { kind: "store", owner: A, store: "drafts", key: "post-2", op: "update", version: 1, by: "run:r1" },
      { kind: "store", owner: A, store: "drafts", key: "post-1", op: "delete", version: 1, by: "run:r1" },
    ]);
    expect(JSON.stringify(await t.relays.eventsAfter([relay.id], 0))).not.toContain("SECRET-ISH");
  });

  it("five quick writes on one key give one event, at the latest version", async () => {
    const t = setup();
    await t.tool("storePut", { store: "drafts", key: "seed", value: 1 });
    const relay = await watching(t);
    await t.direct({ op: "watches_changed", store: "drafts" });
    for (let i = 1; i <= 5; i++) await t.tool("storeUpdate", { store: "drafts", key: "count", increment: { n: 1 } });
    expect(await changes(t, relay.id)).toEqual([{ kind: "store", owner: A, store: "drafts", key: "count", op: "update", version: 5, by: "run:r1" }]);
  });

  it("the watcher's own write is not reported back; a prefix filters", async () => {
    const t = setup();
    await t.tool("storePut", { store: "drafts", key: "seed", value: 1 });
    const relay = await watching(t, "acme/");
    await t.direct({ op: "watches_changed", store: "drafts" });
    const asClient = t.toolsAs(mcpWriterOf(CLIENT));
    expect(await asClient("storePut", { store: "drafts", key: "acme/mine", value: 1 })).toMatchObject({ ok: true });
    expect(await t.tool("storePut", { store: "drafts", key: "other/1", value: 1 })).toMatchObject({ ok: true });
    expect(await changes(t, relay.id)).toEqual([]);
    expect(await t.tool("storePut", { store: "drafts", key: "acme/theirs", value: 1 })).toMatchObject({ ok: true });
    expect((await changes(t, relay.id)).map((c) => c.key)).toEqual(["acme/theirs"]);
  });

  it("a refused write emits nothing, and an ended relay hears nothing", async () => {
    const t = setup();
    await t.tool("storePut", { store: "drafts", key: "k", value: 1 });
    const relay = await watching(t);
    await t.direct({ op: "watches_changed", store: "drafts" });
    expect(await t.tool("storePut", { store: "drafts", key: "k", value: 2, ifVersion: 7 })).toMatchObject({ ok: false, error: "version_conflict" });
    expect(await changes(t, relay.id)).toEqual([]);
    await t.relays.setStatus(relay.id, "ended");
    await t.tool("storePut", { store: "drafts", key: "k", value: 3 });
    expect(await changes(t, relay.id)).toEqual([]);
  });
});
