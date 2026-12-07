// agentdesk-agent-datastore (DS-3): the SDK's datastore client.

import { describe, expect, it, vi } from "vitest";

import { Agentdesk } from "../index.js";
import { AgentdeskError } from "../errors.js";

interface Call {
  url: string;
  init: RequestInit;
}

function scripted(responses: Array<() => Response>) {
  const calls: Call[] = [];
  let i = 0;
  const fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    const make = responses[Math.min(i++, responses.length - 1)]!;
    return make();
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const env = (data: unknown, cursor: string | null = null) => json({ data, meta: { requestId: "req_x", cursor } });
const header = (c: Call, name: string) => new Headers(c.init.headers).get(name);
const item = (key: string, version = 1) => ({ store: "drafts", key, value: { key }, version, updatedAt: "t", updatedBy: "user:usr_1", expiresAt: null });

describe("client.datastore", () => {
  const ORG = "org_1";
  const PRJ = "prj_1";
  const base = "https://api.test/v1/organizations/org_1/projects/prj_1/datastore";

  it("gets an item with its key URL-encoded", async () => {
    const { fetch, calls } = scripted([env(item("draft:int-229/ack 1"))]);
    const client = new Agentdesk({ baseUrl: "https://api.test", fetch });
    const got = await client.datastore.get(ORG, PRJ, "drafts", "draft:int-229/ack 1");
    expect(got.key).toBe("draft:int-229/ack 1");
    expect(calls[0]!.url).toBe(`${base}/drafts/items/draft%3Aint-229%2Fack%201`);
    expect(calls[0]!.init.method).toBe("GET");
  });

  it("puts with ifVersion as If-Match, 0 as If-None-Match: *, and a TTL", async () => {
    const { fetch, calls } = scripted([env({ item: item("k", 3), created: false })]);
    const client = new Agentdesk({ baseUrl: "https://api.test", fetch });
    await client.datastore.put(ORG, PRJ, "drafts", "k", { a: 1 }, { ifVersion: 2, ttlSeconds: 60 });
    expect(calls[0]!.init.method).toBe("PUT");
    expect(header(calls[0]!, "if-match")).toBe("2");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ value: { a: 1 }, ttlSeconds: 60 });
    await client.datastore.put(ORG, PRJ, "drafts", "k", 1, { ifVersion: 0 });
    expect(header(calls[1]!, "if-none-match")).toBe("*");
    expect(header(calls[1]!, "if-match")).toBeNull();
  });

  it("a version conflict throws a 409 version_conflict with the current version", async () => {
    const { fetch } = scripted([json({ error: { code: "version_conflict", message: "at 3", details: { current: { version: 3 } }, requestId: "req_x" } }, 409)]);
    const client = new Agentdesk({ baseUrl: "https://api.test", fetch });
    const err = (await client.datastore.put(ORG, PRJ, "drafts", "k", 1, { ifVersion: 1 }).catch((e: unknown) => e)) as AgentdeskError;
    expect(err).toBeInstanceOf(AgentdeskError);
    expect(err.status).toBe(409);
    expect(err.code).toBe("version_conflict");
    expect(err.details).toEqual({ current: { version: 3 } });
  });

  it("updates and deletes", async () => {
    const { fetch, calls } = scripted([env({ item: item("k", 2), created: false }), env({ deleted: true, version: 2 })]);
    const client = new Agentdesk({ baseUrl: "https://api.test", fetch });
    await client.datastore.update(ORG, PRJ, "drafts", "k", { merge: { s: "sent" }, increment: { n: 1 }, append: { ids: "m" } }, { ifVersion: 1 });
    expect(calls[0]!.init.method).toBe("PATCH");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ merge: { s: "sent" }, increment: { n: 1 }, append: { ids: "m" } });
    expect(header(calls[0]!, "if-match")).toBe("1");
    expect(await client.datastore.delete(ORG, PRJ, "drafts", "k", { ifVersion: 2 })).toEqual({ deleted: true, version: 2 });
    expect(calls[1]!.init.method).toBe("DELETE");
    expect(header(calls[1]!, "if-match")).toBe("2");
  });

  it("list iterates across cursors, passing prefix and where", async () => {
    const { fetch, calls } = scripted([env([item("a"), item("b")], "c1"), env([item("c")], null)]);
    const client = new Agentdesk({ baseUrl: "https://api.test", fetch });
    const keys: string[] = [];
    for await (const it of client.datastore.list(ORG, PRJ, "drafts", { prefix: "draft:", where: [{ path: "status", op: "eq", value: "draft" }], limit: 2 })) keys.push(it.key);
    expect(keys).toEqual(["a", "b", "c"]);
    const first = new URL(calls[0]!.url);
    expect(first.pathname).toBe("/v1/organizations/org_1/projects/prj_1/datastore/drafts/items");
    expect(first.searchParams.get("prefix")).toBe("draft:");
    expect(JSON.parse(first.searchParams.get("where")!)).toEqual([{ path: "status", op: "eq", value: "draft" }]);
    expect(first.searchParams.get("cursor")).toBeNull();
    expect(new URL(calls[1]!.url).searchParams.get("cursor")).toBe("c1");
  });

  it("exports NDJSON as items", async () => {
    const ndjson = [item("a"), item("b")].map((i) => JSON.stringify(i)).join("\n") + "\n";
    const { fetch, calls } = scripted([() => new Response(ndjson, { status: 200, headers: { "content-type": "application/x-ndjson" } })]);
    const client = new Agentdesk({ baseUrl: "https://api.test", fetch });
    const keys: string[] = [];
    for await (const it of client.datastore.export(ORG, PRJ, "drafts")) keys.push(it.key);
    expect(keys).toEqual(["a", "b"]);
    expect(calls[0]!.url).toBe(`${base}/drafts/export`);
  });

  it("manages stores", async () => {
    const st = { name: "drafts", description: null, itemCount: 0, bytes: 0, usageSyncedAt: null, createdAt: "t", updatedAt: "t" };
    const { fetch, calls } = scripted([env(st), env([st]), env({ name: "drafts", deleted: true, done: true })]);
    const client = new Agentdesk({ baseUrl: "https://api.test", fetch });
    await client.datastore.createStore(ORG, PRJ, { name: "drafts" });
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.url).toBe(base);
    expect(await client.datastore.stores(ORG, PRJ)).toEqual([st]);
    expect((await client.datastore.deleteStore(ORG, PRJ, "drafts")).done).toBe(true);
    expect(calls[2]!.url).toBe(`${base}/drafts`);
  });
});

describe("the MCP datastore capabilities (DS-6)", () => {
  it("saves store.write as a capabilities patch and reads both back", async () => {
    const caps = { "slack.read": "allow", "slack.post": "approve", "agent.ask": "allow", "tools.use": "allow", "store.read": "allow", "store.write": "allow" };
    const { fetch, calls } = scripted([env({ capabilities: caps })]);
    const client = new Agentdesk({ baseUrl: "https://api.test", fetch });
    const out = await client.agents.setAgentMcpCapabilities("org_1", "prj_1", { "store.write": "allow" });
    expect(out.capabilities["store.write"]).toBe("allow");
    expect(out.capabilities["store.read"]).toBe("allow");
    expect(calls[0]!.url).toBe("https://api.test/v1/organizations/org_1/agents/prj_1/mcp");
    expect(calls[0]!.init.method).toBe("PUT");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ capabilities: { "store.write": "allow" } });
  });
});

describe("sharing and the change log (DS-7)", () => {
  const base = "https://api.test/v1/organizations/org_1/projects/prj_1/datastore";

  it("shares, lists, revokes and reads changes", async () => {
    const share = { store: "drafts", agent: "prj_2", access: "read", createdAt: "t", updatedAt: "t" };
    const { fetch, calls } = scripted([env(share), env([share]), env({ store: "drafts", agent: "prj_2", revoked: true }), env({ changes: [], next: 7 })]);
    const client = new Agentdesk({ baseUrl: "https://api.test", fetch });
    expect((await client.datastore.share("org_1", "prj_1", "drafts", "prj_2", "read")).access).toBe("read");
    expect(calls[0]!.url).toBe(`${base}/drafts/shares/prj_2`);
    expect(calls[0]!.init.method).toBe("PUT");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ access: "read" });
    expect(await client.datastore.shares("org_1", "prj_1", "drafts")).toHaveLength(1);
    expect(calls[1]!.url).toBe(`${base}/drafts/shares`);
    await client.datastore.unshare("org_1", "prj_1", "drafts", "prj_2");
    expect(calls[2]!.init.method).toBe("DELETE");
    expect((await client.datastore.changes("org_1", "prj_1", "drafts", { since: 5, limit: 10 })).next).toBe(7);
    expect(calls[3]!.url).toBe(`${base}/drafts/changes?since=5&limit=10`);
  });
});

describe("the console's Data tab overview (DS-8)", () => {
  it("returns the stores with whether the caller may change them and the plan's limits", async () => {
    const stores = [
      { access: "own", name: "notes", description: null, itemCount: 2, bytes: 120, createdAt: "t", updatedAt: "t" },
      { access: "read", name: "facts", owner: { id: "prj_2", name: "Finance" }, itemCount: 4, bytes: 300 },
    ];
    const limits = { stores: 10, agentBytes: 10485760, agentItems: 10000, itemBytes: 65536, writesMonthly: 100000 };
    const { fetch, calls } = scripted([json({ data: stores, meta: { requestId: "req_x", cursor: null, canWrite: false, limits } })]);
    const client = new Agentdesk({ baseUrl: "https://api.test", fetch });
    const got = await client.datastore.storesOverview("org_1", "prj_1");
    expect(calls[0]!.url).toBe("https://api.test/v1/organizations/org_1/projects/prj_1/datastore");
    expect(got.stores).toEqual(stores);
    expect(got.canWrite).toBe(false);
    expect(got.limits).toEqual(limits);
  });

  it("reads an older edge without the meta as read-only and unlimited", async () => {
    const { fetch } = scripted([env([])]);
    const client = new Agentdesk({ baseUrl: "https://api.test", fetch });
    const got = await client.datastore.storesOverview("org_1", "prj_1");
    expect(got).toEqual({ stores: [], canWrite: false, limits: null });
  });
});

describe("a store's JSON Schema (DS-9)", () => {
  it("sets a schema with PATCH and reads back how many items it would refuse; a bad write is schema_invalid", async () => {
    const schemaCheck = { checked: 2, failing: 1, examples: [{ key: "old", path: "/day", message: "no" }] };
    const { fetch, calls } = scripted([
      env({ name: "settings", schema: { type: "object" }, schemaVersion: 1, schemaCheck }),
      json({ error: { code: "schema_invalid", message: "does not fit", details: { errors: [{ path: "/day", message: "no" }] }, requestId: "req_x" } }, 422),
    ]);
    const client = new Agentdesk({ baseUrl: "https://api.test", fetch });
    const got = await client.datastore.updateStore("org_1", "prj_1", "settings", { schema: { type: "object" } });
    expect(calls[0]!.init.method).toBe("PATCH");
    expect(calls[0]!.url).toBe("https://api.test/v1/organizations/org_1/projects/prj_1/datastore/settings");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ schema: { type: "object" } });
    expect(got.schemaCheck).toEqual(schemaCheck);
    const err = await client.datastore.put("org_1", "prj_1", "settings", "k", { day: "Sun" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentdeskError);
    expect((err as AgentdeskError).status).toBe(422);
    expect((err as AgentdeskError).code).toBe("schema_invalid");
    expect((err as AgentdeskError).details).toEqual({ errors: [{ path: "/day", message: "no" }] });
  });
});
