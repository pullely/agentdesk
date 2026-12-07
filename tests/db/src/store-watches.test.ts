import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSqlExecutor, type D1Binding } from "@saas/db/d1";
import { createRelaysRepository, createStoreWatchesRepository, mcpWriterOf, WATCHES_PER_RELAY, WatchRefusal } from "@saas/db/agents";
import { D1ApiAdapter } from "@saas/db/runner";

// agentdesk-agent-datastore DS-10 — 430_agent_store_watches and the watches
// repository, against a real SQLite engine through the production executor.
const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_ROOT = resolve(__dirname, "../../..", "packages/db/src/migrations");
const splitStatements = D1ApiAdapter.splitStatements;

const dirs = () => readdirSync(MIGRATIONS_ROOT).filter((d) => existsSync(join(MIGRATIONS_ROOT, d, "up.sql"))).sort();

function d1Over(db: DatabaseSync): D1Binding {
  return {
    prepare(query: string) {
      let bound: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bound = values;
          return statement;
        },
        all<T>() {
          return Promise.resolve({ results: db.prepare(query).all(...(bound as never[])) as T[], success: true });
        },
      };
      return statement;
    },
  } as unknown as D1Binding;
}

function apply(db: DatabaseSync, filter: (dir: string) => boolean) {
  for (const dir of dirs().filter(filter)) {
    for (const statement of splitStatements(readFileSync(join(MIGRATIONS_ROOT, dir, "up.sql"), "utf8"))) db.exec(statement);
  }
}

function migrated() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  apply(db, () => true);
  const sql = createSqlExecutor(d1Over(db));
  return { db, sql, relays: createRelaysRepository(sql), watches: createStoreWatchesRepository(sql) };
}

const ORG = "11111111-1111-4111-8111-111111111111";
const OWNER = "22222222-2222-4222-8222-222222222222";
const CLIENT_A = "33333333-3333-4333-8333-333333333333";
const CLIENT_B = "44444444-4444-4444-8444-444444444444";

let thread = 0;
async function relay(relays: ReturnType<typeof createRelaysRepository>, clientId: string) {
  thread += 1;
  return relays.createRelay({ orgId: ORG, projectId: OWNER, clientId, teamId: "T1", channelId: "C1", threadTs: `1700000000.${String(thread).padStart(6, "0")}`, title: "watching" });
}

describe("430_agent_store_watches (rebuild of agent_relay_events)", () => {
  it("keeps every relay event with its seq, and the next seq continues", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    apply(db, (d) => d < "430");
    db.exec(
      `INSERT INTO agent_relays (id, org_id, project_id, client_id, team_id, channel_id, thread_ts, title) VALUES ('r1', 'o', 'p', 'c', 'T', 'C', '1.1', 't')`,
    );
    for (const [kind, ts] of [["reply", "1.2"], ["answer", "1.3"], ["control", "1.4"], ["reminder", "1.5"], ["expired", "1.6"]]) {
      db.prepare(`INSERT INTO agent_relay_events (relay_id, kind, text, ts) VALUES ('r1', ?, 'x', ?)`).run(kind!, ts!);
    }
    const before = db.prepare(`SELECT seq, relay_id, kind, slack_user, text, prompt_id, ts, created_at FROM agent_relay_events ORDER BY seq`).all();
    expect(before).toHaveLength(5);
    // 'store' is refused before 430.
    expect(() => db.exec(`INSERT INTO agent_relay_events (relay_id, kind, ts) VALUES ('r1', 'store', 's1')`)).toThrow();

    apply(db, (d) => d.startsWith("430"));
    const after = db.prepare(`SELECT seq, relay_id, kind, slack_user, text, prompt_id, ts, created_at FROM agent_relay_events ORDER BY seq`).all();
    expect(after).toEqual(before);
    const next = db.prepare(`INSERT INTO agent_relay_events (relay_id, kind, text, ts, collapse_key) VALUES ('r1', 'store', '{}', 's1', 'k') RETURNING seq`).get() as { seq: number };
    expect(next.seq).toBe(Number((before[4] as { seq: number }).seq) + 1);
    // A reply that is also a mention is still kept once.
    expect(() => db.exec(`INSERT INTO agent_relay_events (relay_id, kind, ts) VALUES ('r1', 'reply', '1.2')`)).toThrow();
  });
});

describe("store watches repository (DS-10)", () => {
  it("emits one store event per watching relay, never the value, never to the writer's own relay", async () => {
    const { relays, watches } = migrated();
    const a = await relay(relays, CLIENT_A);
    const b = await relay(relays, CLIENT_B);
    await watches.addWatch({ orgId: ORG, clientId: CLIENT_A, relayId: a.id, ownerProjectId: OWNER, store: "drafts", prefix: null });
    await watches.addWatch({ orgId: ORG, clientId: CLIENT_B, relayId: b.id, ownerProjectId: OWNER, store: "drafts", prefix: null });
    expect(await watches.isWatched(OWNER, "drafts")).toBe(true);
    expect(await watches.isWatched(OWNER, "other")).toBe(false);

    const told = await watches.emitStoreEvents({ orgId: ORG, ownerProjectId: OWNER, store: "drafts" }, { key: "d1", op: "put", version: 1, by: mcpWriterOf(CLIENT_A) });
    expect(told).toEqual([b.id]);
    const events = await relays.eventsAfter([a.id, b.id], 0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ relayId: b.id, kind: "store" });
    expect(JSON.parse(events[0]!.text!)).toEqual({ owner: OWNER, store: "drafts", key: "d1", op: "put", version: 1, by: mcpWriterOf(CLIENT_A) });
    // The event ended b's wait.
    expect((await relays.getRelayById(b.id))!.lastEventAt).not.toBeNull();
  });

  it("filters by prefix", async () => {
    const { relays, watches } = migrated();
    const a = await relay(relays, CLIENT_A);
    await watches.addWatch({ orgId: ORG, clientId: CLIENT_A, relayId: a.id, ownerProjectId: OWNER, store: "drafts", prefix: "acme/" });
    const q = { orgId: ORG, ownerProjectId: OWNER, store: "drafts" };
    expect(await watches.emitStoreEvents(q, { key: "other/1", op: "put", version: 1, by: "user:u1" })).toEqual([]);
    expect(await watches.emitStoreEvents(q, { key: "acme/1", op: "put", version: 1, by: "user:u1" })).toEqual([a.id]);
    expect(await relays.eventsAfter([a.id], 0)).toHaveLength(1);
  });

  it("collapses quick changes to one key into the latest event not yet handed out", async () => {
    const { relays, watches } = migrated();
    const a = await relay(relays, CLIENT_A);
    await watches.addWatch({ orgId: ORG, clientId: CLIENT_A, relayId: a.id, ownerProjectId: OWNER, store: "drafts", prefix: null });
    const q = { orgId: ORG, ownerProjectId: OWNER, store: "drafts" };
    for (let v = 1; v <= 5; v++) await watches.emitStoreEvents(q, { key: "d1", op: "update", version: v, by: "run:r1" });
    await watches.emitStoreEvents(q, { key: "d2", op: "put", version: 1, by: "run:r1" });
    let events = await relays.eventsAfter([a.id], 0);
    expect(events.map((e) => JSON.parse(e.text!) as { key: string; version: number }).map((c) => [c.key, c.version])).toEqual([
      ["d1", 5],
      ["d2", 1],
    ]);
    // Once handed out, the next change is a new event.
    await relays.markDelivered(a.id, events[1]!.seq);
    await watches.emitStoreEvents(q, { key: "d1", op: "delete", version: 5, by: "run:r1" });
    events = await relays.eventsAfter([a.id], 0);
    expect(events).toHaveLength(3);
    expect(JSON.parse(events[2]!.text!)).toMatchObject({ key: "d1", op: "delete" });
  });

  it("ends a watch with its relay, and tells no ended relay", async () => {
    const { relays, watches } = migrated();
    const a = await relay(relays, CLIENT_A);
    await watches.addWatch({ orgId: ORG, clientId: CLIENT_A, relayId: a.id, ownerProjectId: OWNER, store: "drafts", prefix: null });
    const q = { orgId: ORG, ownerProjectId: OWNER, store: "drafts" };
    await relays.setStatus(a.id, "ended");
    expect(await watches.emitStoreEvents(q, { key: "d1", op: "put", version: 1, by: "run:r1" })).toEqual([]);
    expect(await watches.removeRelayWatches(a.id)).toHaveLength(1);
    expect(await watches.isWatched(OWNER, "drafts")).toBe(false);
  });

  it("refreshes the same watch, keeps another client's apart, and stops at five per relay", async () => {
    const { relays, watches } = migrated();
    const a = await relay(relays, CLIENT_A);
    const first = await watches.addWatch({ orgId: ORG, clientId: CLIENT_A, relayId: a.id, ownerProjectId: OWNER, store: "s0", prefix: null });
    const again = await watches.addWatch({ orgId: ORG, clientId: CLIENT_A, relayId: a.id, ownerProjectId: OWNER, store: "s0", prefix: null });
    expect(first.created).toBe(true);
    expect(again).toMatchObject({ created: false, watch: { id: first.watch.id } });
    for (let i = 1; i < WATCHES_PER_RELAY; i++) await watches.addWatch({ orgId: ORG, clientId: CLIENT_A, relayId: a.id, ownerProjectId: OWNER, store: `s${i}`, prefix: null });
    await expect(watches.addWatch({ orgId: ORG, clientId: CLIENT_A, relayId: a.id, ownerProjectId: OWNER, store: "s9", prefix: null })).rejects.toBeInstanceOf(WatchRefusal);
    expect(await watches.getWatch(ORG, CLIENT_B, first.watch.id)).toBeNull();
    expect(await watches.removeWatch(ORG, CLIENT_B, first.watch.id)).toBeNull();
    expect(await watches.removeWatch(ORG, CLIENT_A, first.watch.id)).not.toBeNull();
    expect(await watches.relayWatches(a.id)).toHaveLength(WATCHES_PER_RELAY - 1);
  });
});
