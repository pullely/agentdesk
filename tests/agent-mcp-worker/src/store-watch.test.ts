import { jest } from "@jest/globals";
import type { DatabaseSync } from "node:sqlite";
import worker from "@agent-mcp-worker/index";
import type { Env } from "@agent-mcp-worker/env";
import { sha256Hex } from "@agent-mcp-worker/mcp";
import { AgentStore } from "@agent-runtime-worker/agent-store";
import type { Env as RuntimeEnv } from "@agent-runtime-worker/env";
import { createAgentMcpRepository, createAgentsRepository, createRelaysRepository, createVault, kekRingFromEnv } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { d1Over, migratedDatabase } from "./sqlite-d1";
import { fakeState } from "./fake-do";

// agentdesk-agent-datastore DS-10: a relay watching a store. store_watch
// ties one of the connection's relays to a store; a change someone else
// makes comes back from wait as a store event (key, op, version, writer —
// never the value); the connection's own writes do not; relay_end ends it.

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const PRJ = "cccccccc-0000-4000-8000-000000000003";
const OTHER = "dddddddd-0000-4000-8000-000000000004";
const PERSON = "eeeeeeee-0000-4000-8000-000000000005";
const KEK = Buffer.from(new Uint8Array(32).fill(4)).toString("base64");

async function setup() {
  const db: DatabaseSync = migratedDatabase();
  const ins = db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)");
  ins.run(PRJ, ORG, "Ops bot", "ops", "ops");
  ins.run(OTHER, ORG, "Other bot", "other", "other");
  const platformDb = d1Over(db) as unknown as D1Database;
  const sql = createSqlExecutor(platformDb as never);
  const repo = createAgentsRepository(sql);
  const mcp = createAgentMcpRepository(sql);
  const tokenId = await createVault(repo, kekRingFromEnv({ VAULT_KEK_V1: KEK })!).put(ORG, "slack_bot_token", "xoxb-shared");
  await repo.upsertInstallation({ apiAppId: "ASHARED1", teamId: "T1", orgId: ORG, enterpriseId: null, teamName: "Acme", mode: "shared", projectId: null, botUserId: "UBOT", botTokenSecretId: tokenId, signingSecretId: null, scopes: "" });
  await repo.replaceBindings(ORG, PRJ, [{ teamId: "T1", channelId: "C1", runs: "published", trigger: "relay", commandSlug: null }]);
  await mcp.setCapabilities(ORG, PRJ, { "slack.post": "allow", "store.read": "allow", "store.write": "allow" });

  const objects = new Map<string, AgentStore>();
  const storeCalls: any[] = [];
  const runtime = {
    fetch: jest.fn(async (url: string, init?: RequestInit) => {
      if (new URL(url).pathname !== "/internal/store") return Response.json({ data: { tools: [] } });
      const { orgId, projectId, ...call } = JSON.parse(String(init?.body)) as Record<string, unknown>;
      storeCalls.push({ orgId, projectId, ...call });
      const name = `${orgId}:${projectId}`;
      if (!objects.has(name)) objects.set(name, new AgentStore(fakeState().state as never, { ENVIRONMENT: "test", PLATFORM_DB: platformDb } as RuntimeEnv));
      return objects.get(name)!.fetch(new Request("https://agent-store/call", { method: "POST", body: JSON.stringify({ ...call, tenant: { orgId, projectId } }) }));
    }),
  } as unknown as Fetcher;
  const allow = { fetch: jest.fn(async () => Response.json({ data: { allow: true } })) } as unknown as Fetcher;
  const membership = { fetch: jest.fn(async () => Response.json({ data: { memberships: [] } })) } as unknown as Fetcher;
  const env: Env = {
    ENVIRONMENT: "stage",
    PUBLIC_HOST: "mcp.test",
    PLATFORM_DB: platformDb,
    MEMBERSHIP_WORKER: membership,
    POLICY_WORKER: allow,
    AGENT_RUNTIME: runtime,
    VAULT_KEK_V1: KEK,
    SLACK_API_URL: "https://slack.test/api/",
  };
  let n = 0;
  const spy = jest.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const method = String(input).replace("https://slack.test/api/", "");
    if (method === "chat.getPermalink") return Response.json({ ok: true, permalink: "https://acme.slack.com/archives/C1/p1" });
    return Response.json({ ok: true, ts: `100.${++n}` });
  });
  const connect = async (name: string) => {
    const key = `adk_${crypto.randomUUID().replace(/-/g, "")}`;
    await mcp.createClient({ orgId: ORG, name, kind: "key", grantedBy: PERSON, allAgents: false, secretHash: await sha256Hex(key), keyPrefix: key.slice(0, 10), agents: [PRJ] });
    return key;
  };
  let id = 1;
  const call = async (key: string, name: string, args: Record<string, unknown> = {}) => {
    const res = await worker.fetch(
      new Request("https://mcp.test/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } }) }),
      env,
    );
    const r = ((await res.json()) as any).result;
    let value: any = r.content[0].text;
    try {
      value = JSON.parse(value);
    } catch {
      /* text */
    }
    return { isError: r.isError as boolean, value };
  };
  const list = async (key: string) => {
    const res = await worker.fetch(new Request("https://mcp.test/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: "2.0", id: id++, method: "tools/list" }) }), env);
    return (((await res.json()) as any).result.tools as { name: string }[]).map((t) => t.name);
  };
  return { db, env, mcp, storeCalls, relays: createRelaysRepository(sql), connect, call, list, restore: () => spy.mockRestore() };
}

const relayIdOf = (v: string) => v.slice(4).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");

describe("DS-10: a relay watching a store", () => {
  it("returns another writer's change from wait as one store event without the value; its own writes are quiet", async () => {
    const t = await setup();
    try {
      const watcher = await t.connect("Claude");
      const writer = await t.connect("Other session");
      expect(await t.list(watcher)).toEqual(expect.arrayContaining(["store_watch", "store_unwatch"]));

      // A watch needs an open relay.
      expect((await t.call(watcher, "store_watch", { store: "drafts" })).value).toMatch(/needs an open relay/);
      const started = await t.call(watcher, "relay_start", { channel: "C1", title: "Drafts" });
      const watched = await t.call(watcher, "store_watch", { store: "drafts", prefix: "post-" });
      expect(watched.isError).toBe(false);
      expect(watched.value).toMatchObject({ watch: expect.stringMatching(/^sw_/), relay: started.value.relay, store: "drafts", prefix: "post-", created: true });
      // The owner's AgentStore was told at once.
      expect(t.storeCalls).toContainEqual(expect.objectContaining({ op: "watches_changed", store: "drafts", projectId: PRJ }));

      // The watcher's own write, and a key outside the prefix: nothing.
      expect((await t.call(watcher, "store_put", { store: "drafts", key: "post-0", value: { title: "mine" } })).value).toMatchObject({ ok: true });
      expect((await t.call(writer, "store_put", { store: "drafts", key: "notes", value: 1 })).value).toMatchObject({ ok: true });
      expect(await t.relays.eventsAfter([relayIdOf(started.value.relay)], 0)).toEqual([]);

      // Five quick writes by someone else on one key: one event.
      expect((await t.call(writer, "store_put", { store: "drafts", key: "post-1", value: { title: "Launch post", body: "VALUE-NEVER-SENT" } })).value).toMatchObject({ ok: true });
      for (let i = 0; i < 4; i++) await t.call(writer, "store_update", { store: "drafts", key: "post-1", increment: { edits: 1 } });
      const writerClient = (await t.mcp.listClients(ORG)).find((c) => c.name === "Other session")!;
      const w = await t.call(watcher, "wait", { relay: started.value.relay });
      expect(w.value.events).toEqual([
        expect.objectContaining({ relay: started.value.relay, kind: "store", store: "drafts", op: "update", version: 5, by: `mcp:mcc_${writerClient.id.replace(/-/g, "")}`, owner: `prj_${PRJ.replace(/-/g, "")}` }),
      ]);
      expect(w.value.events[0].key).toMatch(/post-1/);
      expect(JSON.stringify(w.value)).not.toContain("VALUE-NEVER-SENT");

      // Ending the relay ends the watch.
      const ended = await t.call(watcher, "relay_end", { relay: started.value.relay, summary: "Done." });
      expect(ended.value).toMatchObject({ status: "ended", unwatched: 1 });
      expect(t.db.prepare("SELECT COUNT(*) AS n FROM agent_store_watches").get()).toEqual({ n: 0 });
      await t.call(writer, "store_put", { store: "drafts", key: "post-2", value: 1 });
      expect((await t.relays.eventsAfter([relayIdOf(started.value.relay)], 0)).filter((e) => e.kind === "store")).toHaveLength(1);
    } finally {
      t.restore();
    }
  });

  it("unwatches only the connection's own watch, and refuses a store not shared with the agent", async () => {
    const t = await setup();
    try {
      const watcher = await t.connect("Claude");
      const other = await t.connect("Another");
      await t.call(watcher, "relay_start", { channel: "C1", title: "Drafts" });
      const watched = await t.call(watcher, "store_watch", { store: "drafts" });
      expect((await t.call(other, "store_unwatch", { watch: watched.value.watch })).value).toMatch(/No such watch/);
      expect((await t.call(watcher, "store_unwatch", { watch: watched.value.watch })).value).toEqual({ watch: watched.value.watch, removed: true });
      expect(t.db.prepare("SELECT COUNT(*) AS n FROM agent_store_watches").get()).toEqual({ n: 0 });

      const refused = await t.call(watcher, "store_watch", { store: "secret", owner: `prj_${OTHER.replace(/-/g, "")}` });
      expect(refused).toMatchObject({ isError: true, value: expect.stringMatching(/No store "secret" is shared/) });
      expect((await t.call(watcher, "store_watch", { store: "Not A Name" })).isError).toBe(true);
    } finally {
      t.restore();
    }
  });
});
