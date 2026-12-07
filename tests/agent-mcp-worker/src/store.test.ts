import { jest } from "@jest/globals";
import type { DatabaseSync } from "node:sqlite";
import worker from "@agent-mcp-worker/index";
import type { Env } from "@agent-mcp-worker/env";
import { cardBlocks } from "@agent-mcp-worker/approvals";
import { AgentStore } from "@agent-runtime-worker/agent-store";
import type { Env as RuntimeEnv } from "@agent-runtime-worker/env";
import { createAgentMcpRepository, createDatastoreRepository } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { d1Over, migratedDatabase } from "./sqlite-d1";
import { fakeState } from "./fake-do";

// agentdesk-agent-datastore DS-5: the datastore over MCP. store.read and
// store.write gate six store_* tools; values come back untrusted; writes are
// mcp:<client>; ask-first writes become approvals with a card showing the
// change and run with the asked if_version; 120 calls a minute per client.

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const OTHER_ORG = "bbbbbbbb-0000-4000-8000-000000000002";
const PRJ = "cccccccc-0000-4000-8000-000000000003";
const PERSON = "eeeeeeee-0000-4000-8000-000000000005";
const hex = (u: string) => u.replace(/-/g, "");
const base = (org: string, prj: string) => `/v1/organizations/org_${hex(org)}/agents/prj_${hex(prj)}/mcp`;

async function setup() {
  const db: DatabaseSync = migratedDatabase();
  const ins = db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)");
  ins.run(PRJ, ORG, "Ops bot", "ops", "ops");
  const platformDb = d1Over(db) as unknown as D1Database;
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
  const membership = { fetch: jest.fn(async () => Response.json({ data: { memberships: [] } })) } as unknown as Fetcher;
  const policy = { fetch: jest.fn(async () => Response.json({ data: { allow: true } })) } as unknown as Fetcher;
  const env: Env = { ENVIRONMENT: "stage", PUBLIC_HOST: "mcp.test", PLATFORM_DB: platformDb, MEMBERSHIP_WORKER: membership, POLICY_WORKER: policy, AGENT_RUNTIME: runtime };
  const sql = createSqlExecutor(platformDb as never);
  return { db, env, objects, storeCalls, mcp: createAgentMcpRepository(sql), datastore: createDatastoreRepository(sql) };
}

const admin = (method: string, path: string, body?: unknown) =>
  new Request(`https://edge.internal${path}`, {
    method,
    headers: { "x-actor-subject-id": `usr_${hex(PERSON)}`, "x-actor-subject-type": "user", "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
let nextId = 1;
const rpc = async (env: Env, key: string, method: string, params?: unknown) => {
  const res = await worker.fetch(
    new Request("https://mcp.test/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, ...(params ? { params } : {}) }) }),
    env,
  );
  return (await res.json()) as any;
};
const call = async (env: Env, key: string, name: string, args: Record<string, unknown> = {}) => {
  const c = (await rpc(env, key, "tools/call", { name, arguments: args })).result;
  const text = c.content[0].text as string;
  let value: any = text;
  try {
    value = JSON.parse(text);
  } catch {
    /* text */
  }
  return { isError: c.isError as boolean, text, value };
};
const newKey = async (env: Env, org = ORG, prj = PRJ) => ((await (await worker.fetch(admin("POST", `${base(org, prj)}/keys`, { name: "Claude Code" }), env)).json()) as any).data;
const setCaps = (env: Env, caps: Record<string, string>) => worker.fetch(admin("PUT", base(ORG, PRJ), { capabilities: caps }), env);
const item = (t: Awaited<ReturnType<typeof setup>>, store: string, key: string) =>
  (t.objects.get(`${ORG}:${PRJ}`) as any)?.sql.exec("SELECT * FROM items WHERE store = ? AND key = ?", store, key).toArray()[0];

describe("the datastore over MCP (DS-5)", () => {
  let fetchSpy: ReturnType<typeof jest.spyOn>;
  beforeEach(() => (fetchSpy = jest.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ ok: true }))));
  afterEach(() => fetchSpy.mockRestore());

  it("reads under allow; an allowed write applies at once as mcp:<client>; off hides the tools", async () => {
    const t = await setup();
    const created = await newKey(t.env);
    const key = created.key as string;
    expect((await setCaps(t.env, { "store.write": "allow" })).status).toBe(200);
    const put = await call(t.env, key, "store_put", { store: "settings", key: "release_day", value: { day: "Friday" } });
    expect(put.isError).toBe(false);
    expect(put.value).toMatchObject({ ok: true, created: true, version: 1 });
    expect(item(t, "settings", "release_day").updated_by).toBe(`mcp:${created.client.id}`);
    // The catalog row came first.
    expect(t.db.prepare("SELECT name FROM agent_stores WHERE project_id = ?").all(PRJ)).toEqual([{ name: "settings" }]);

    const got = await call(t.env, key, "store_get", { store: "settings", key: "release_day" });
    expect(got.value).toMatchObject({ ok: true, found: true, version: 1, updatedBy: `mcp:${created.client.id}` });
    expect(got.value.value).toMatch(/^<untrusted>[\s\S]*Friday[\s\S]*<\/untrusted>$/);
    const listed = await call(t.env, key, "store_list", { store: "settings", prefix: "release" });
    expect(listed.value.items.map((i: any) => i.key)).toEqual(["release_day"]);
    expect((await call(t.env, key, "store_list_stores")).value.stores).toEqual([expect.objectContaining({ name: "settings", items: 1 })]);
    expect((await call(t.env, key, "store_update", { store: "settings", key: "release_day", increment: { n: 2 }, if_version: 1 })).value).toMatchObject({ ok: true, version: 2 });
    expect((await call(t.env, key, "store_delete", { store: "settings", key: "release_day" })).value).toMatchObject({ ok: true, deleted: true });

    // Each call is a run naming the client.
    expect(t.db.prepare("SELECT COUNT(*) AS n FROM agent_runs WHERE mcp_client_id IS NOT NULL").get()).toMatchObject({ n: 6 });

    await setCaps(t.env, { "store.read": "off", "store.write": "off" });
    const names = (await rpc(t.env, key, "tools/list")).result.tools.map((x: any) => x.name);
    expect(names.filter((n: string) => n.startsWith("store_"))).toEqual([]);
    expect((await call(t.env, key, "store_get", { store: "settings", key: "release_day" })).isError).toBe(true);
  });

  it("asks first by default: an approval and a card showing the change, applied on approve with the asked if_version", async () => {
    const t = await setup();
    const { key } = await newKey(t.env);
    const asked = await call(t.env, key, "store_put", { store: "settings", key: "release_day", value: { day: "Friday" }, if_version: 0 });
    expect(asked.value).toMatchObject({ status: "waiting_for_approval" });
    expect(item(t, "settings", "release_day")).toBeFalsy();
    const approval = (await t.mcp.listApprovals(ORG, PRJ))[0]!;
    const blocks = cardBlocks({ ENVIRONMENT: "stage" } as Env, approval, "Claude Code", "Ops bot") as any[];
    const lines = blocks[1].text.text as string;
    expect(lines).toContain("Put `settings` / `release_day` (if at version 0)");
    expect(lines).toContain('```{"day":"Friday"}```');
    const r = await worker.fetch(admin("POST", `${base(ORG, PRJ)}/approvals/${asked.value.id}`, { approved: true }), t.env);
    expect(((await r.json()) as any).data.result).toMatchObject({ ok: true, created: true, version: 1 });
    expect(JSON.parse(item(t, "settings", "release_day").value)).toEqual({ day: "Friday" });

    // A stale approval: asked for "only if absent", approved after the item exists.
    const stale = await call(t.env, key, "store_put", { store: "settings", key: "release_day", value: { day: "Monday" }, if_version: 0 });
    const decided = await worker.fetch(admin("POST", `${base(ORG, PRJ)}/approvals/${stale.value.id}`, { approved: true }), t.env);
    expect(((await decided.json()) as any).data.result).toMatchObject({ ok: false, error: "version_conflict", current: { version: 1 } });
    expect(JSON.parse(item(t, "settings", "release_day").value)).toEqual({ day: "Friday" });
  });

  it("refuses the 121st store call in a minute", async () => {
    const t = await setup();
    const { key } = await newKey(t.env);
    const ins = t.db.prepare("INSERT INTO agent_runs (id, org_id, project_id, source, status, mcp_client_id, started_at) VALUES (?, ?, ?, 'api', 'completed', ?, ?)");
    const step = t.db.prepare("INSERT INTO agent_run_steps (run_id, org_id, seq, kind, tool) VALUES (?, ?, 0, 'tool', 'mcp.store_get')");
    const clientId = (t.db.prepare("SELECT id FROM agent_mcp_clients").get() as any).id;
    for (let i = 0; i < 120; i++) {
      const id = crypto.randomUUID();
      ins.run(id, ORG, PRJ, clientId, new Date().toISOString());
      step.run(id, ORG);
    }
    const r = await call(t.env, key, "store_get", { store: "settings", key: "x" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("120 datastore calls in the last minute");
    expect(t.storeCalls).toHaveLength(0);
  });

  it("another org's client cannot reach the store", async () => {
    const t = await setup();
    t.db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run("dddddddd-0000-4000-8000-000000000004", OTHER_ORG, "Theirs", "theirs", "theirs");
    const { key } = await newKey(t.env, OTHER_ORG, "dddddddd-0000-4000-8000-000000000004");
    const r = await call(t.env, key, "store_get", { agent: `prj_${hex(PRJ)}`, store: "settings", key: "release_day" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("cannot act as");
    expect(t.storeCalls.filter((c) => c.orgId === ORG)).toHaveLength(0);
  });

  it("reaches another agent's shared store with `owner` only when both the share and the capability allow (DS-7)", async () => {
    const t = await setup();
    const OWNER = "0a0a0a0a-0000-4000-8000-00000000000a";
    t.db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(OWNER, ORG, "Agent A", "a", "a");
    await t.datastore.createStore({ orgId: ORG, projectId: OWNER, name: "drafts", createdBy: null });
    await t.env.AGENT_RUNTIME!.fetch("https://agent-runtime.internal/internal/store", {
      method: "POST",
      body: JSON.stringify({ orgId: ORG, projectId: OWNER, op: "put", store: "drafts", key: "int-229", value: { text: "hello" }, by: "user:usr_x" }),
    });
    const owner = `prj_${hex(OWNER)}`;
    const created = await newKey(t.env);
    const key = created.key as string;

    // No share: nothing, even with store.read allowed.
    const none = await call(t.env, key, "store_get", { owner, store: "drafts", key: "int-229" });
    expect(none.isError).toBe(true);
    expect(none.text).toContain("not_found");

    await t.datastore.putShare({ orgId: ORG, ownerProjectId: OWNER, store: "drafts", granteeProjectId: PRJ, access: "read", createdBy: null });
    const got = await call(t.env, key, "store_get", { owner, store: "drafts", key: "int-229" });
    expect(got.value).toMatchObject({ ok: true, found: true, version: 1 });
    expect((await call(t.env, key, "store_list_stores")).value.shared).toEqual([{ agent: owner, agentName: "Agent A", name: "drafts", access: "read", items: 0 }]);

    // store.write allows, the share does not.
    await setCaps(t.env, { "store.write": "allow" });
    const ro = await call(t.env, key, "store_put", { owner, store: "drafts", key: "int-229", value: "x" });
    expect(ro.isError).toBe(true);
    expect(ro.text).toContain("forbidden");

    // The share allows, store.write does not.
    await t.datastore.putShare({ orgId: ORG, ownerProjectId: OWNER, store: "drafts", granteeProjectId: PRJ, access: "write", createdBy: null });
    await setCaps(t.env, { "store.write": "off" });
    expect((await call(t.env, key, "store_put", { owner, store: "drafts", key: "int-229", value: "x" })).isError).toBe(true);

    // Both allow: the write lands in A's store as this client.
    await setCaps(t.env, { "store.write": "allow" });
    const ok = await call(t.env, key, "store_put", { owner, store: "drafts", key: "int-229", value: { text: "acked" }, if_version: 1 });
    expect(ok.value).toMatchObject({ ok: true, version: 2 });
    const row = (t.objects.get(`${ORG}:${OWNER}`) as any).sql.exec("SELECT value, updated_by FROM items WHERE key = 'int-229'").toArray()[0];
    expect(JSON.parse(row.value)).toEqual({ text: "acked" });
    expect(row.updated_by).toBe(`mcp:${created.client.id}`);

    // An approval card names the owner's store.
    await setCaps(t.env, { "store.write": "approve" });
    const asked = await call(t.env, key, "store_delete", { owner, store: "drafts", key: "int-229" });
    expect(asked.value).toMatchObject({ status: "waiting_for_approval" });
    const approval = (await t.mcp.listApprovals(ORG, PRJ))[0]!;
    expect((cardBlocks({ ENVIRONMENT: "stage" } as Env, approval, "Claude Code", "Ops bot") as any[])[1].text.text).toContain(`Delete \`drafts\` / \`int-229\` (agent ${owner}'s store)`);
  });
});
