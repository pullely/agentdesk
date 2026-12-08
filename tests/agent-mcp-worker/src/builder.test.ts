import { jest } from "@jest/globals";
import type { DatabaseSync } from "node:sqlite";
import worker, { McpApprovals } from "@agent-mcp-worker/index";
import type { Env } from "@agent-mcp-worker/env";
import { BUILDER_WRITES_PER_MINUTE, sha256Hex } from "@agent-mcp-worker/mcp";
import { route as botsRoute } from "@bots-worker/router";
import { handleAdmin as slackAdmin } from "@slack-gateway-worker/admin";
import { createAgentMcpRepository, createAgentsRepository } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { d1Over, migratedDatabase } from "./sqlite-d1";

// agentdesk AD-38: building agents over MCP (design §7b). A connection with
// the builder permission creates agents and edits drafts for its person,
// through the real bots-worker and slack-gateway-worker (in-process here);
// tool and channel changes always wait for that person's approval; nothing
// over MCP publishes, rolls back or deletes.

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const PRJ = "cccccccc-0000-4000-8000-000000000003";
const PERSON = "eeeeeeee-0000-4000-8000-000000000005";
const hex = (u: string) => u.replace(/-/g, "");

async function setup() {
  const db: DatabaseSync = migratedDatabase();
  db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(PRJ, ORG, "Ops bot", "ops", "ops");
  const sql = () => createSqlExecutor(d1Over(db) as never);
  const repo = createAgentsRepository(sql());
  const mcp = createAgentMcpRepository(sql());
  await repo.upsertInstallation({ apiAppId: "ASHARED1", teamId: "T1", orgId: ORG, enterpriseId: null, teamName: "Acme", mode: "shared", projectId: null, botUserId: "UBOT", botTokenSecretId: null, signingSecretId: null, scopes: "" });

  const policy = { fetch: jest.fn(async () => Response.json({ data: { allow: true } })) } as unknown as Fetcher;
  const membership = { fetch: jest.fn(async () => Response.json({ data: { memberships: [] } })) } as unknown as Fetcher;
  // projects-worker: creating an agent's hidden project.
  const projects = {
    fetch: jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const id = crypto.randomUUID();
      db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(id, ORG, body.name, body.slug, body.slug);
      return Response.json({ data: { project: { id: `prj_${hex(id)}` } } }, { status: 201 });
    }),
  } as unknown as Fetcher;
  const playground: unknown[] = [];
  const runtime = {
    fetch: jest.fn(async (_url: string, init?: RequestInit) => {
      playground.push(JSON.parse(String(init?.body ?? "{}")));
      return Response.json({ data: { reply: "Hello from the draft", run: { id: "run_1", status: "completed", steps: [{ kind: "llm", tool: null, policyDecision: null }] } } });
    }),
  } as unknown as Fetcher;
  const shared = { ENVIRONMENT: "test", PLATFORM_DB: d1Over(db) as unknown as D1Database, POLICY_WORKER: policy, MEMBERSHIP_WORKER: membership };
  // The builder's bindings run the real workers, with what reached them recorded.
  const seen: { worker: string; method: string; path: string; via: string | null; actor: string | null }[] = [];
  const record = (w: string, url: string, init?: RequestInit) => {
    const h = new Headers(init?.headers);
    seen.push({ worker: w, method: init?.method ?? "GET", path: new URL(url).pathname, via: h.get("x-agentdesk-via"), actor: h.get("x-actor-subject-id") });
  };
  const bots = { fetch: async (url: string, init?: RequestInit) => (record("bots", url, init), botsRoute(new Request(url, init), { ...shared, PROJECTS_WORKER: projects, AGENT_RUNTIME: runtime } as never)) } as unknown as Fetcher;
  const slack = { fetch: async (url: string, init?: RequestInit) => (record("slack", url, init), slackAdmin(new Request(url, init), shared as never, "req_t")) } as unknown as Fetcher;
  const env: Env = { ENVIRONMENT: "stage", PUBLIC_HOST: "mcp.test", PLATFORM_DB: d1Over(db) as unknown as D1Database, MEMBERSHIP_WORKER: membership, POLICY_WORKER: policy, BOTS_WORKER: bots, SLACK_GATEWAY_WORKER: slack };

  const connect = async (builder: boolean, createFreely = false) => {
    const key = `adk_${crypto.randomUUID().replace(/-/g, "")}${builder ? "b" : "n"}`;
    await mcp.createClient({ orgId: ORG, name: "Claude", kind: "key", grantedBy: PERSON, allAgents: false, builder, createFreely, secretHash: await sha256Hex(key), keyPrefix: key.slice(0, 10), agents: [PRJ] });
    return key;
  };
  return { db, repo, env, connect, playground, seen };
}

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
    /* plain text */
  }
  return { isError: c.isError as boolean, text, value };
};
const approve = (env: Env, agent: string, id: string) =>
  worker.fetch(
    new Request(`https://edge.internal/v1/organizations/org_${hex(ORG)}/agents/${agent}/mcp/approvals/${id}`, {
      method: "POST",
      headers: { "x-actor-subject-id": `usr_${hex(PERSON)}`, "x-actor-subject-type": "user", "content-type": "application/json" },
      body: JSON.stringify({ approved: true }),
    }),
    env,
  );

describe("building agents over MCP (AD-38)", () => {
  it("a connection without the builder permission is offered no builder tool and is refused one by name", async () => {
    const { env, connect, seen } = await setup();
    const key = await connect(false);
    const tools = ((await rpc(env, key, "tools/list")).result.tools as { name: string }[]).map((t) => t.name);
    expect(tools.some((t) => t.startsWith("builder_"))).toBe(false);
    const r = await call(env, key, "builder_agent_create", { name: "Sneaky" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/not given permission to build agents/);
    expect(seen).toHaveLength(0);
  });

  it("offers the builder tools, and none that publishes, rolls back or deletes", async () => {
    const { env, connect } = await setup();
    const key = await connect(true);
    const tools = ((await rpc(env, key, "tools/list")).result.tools as { name: string }[]).map((t) => t.name);
    expect(tools.filter((t) => t.startsWith("builder_")).sort()).toEqual(
      ["builder_agent_create", "builder_agent_get", "builder_agents", "builder_channels_set", "builder_draft_update", "builder_playground", "builder_tools_available", "builder_tools_set"].sort(),
    );
    // store_delete removes a datastore item (DS-5), not an agent.
    expect(tools.filter((t) => !t.startsWith("store_") && !t.startsWith("job_") && /publish|rollback|delete|secret|key/i.test(t))).toEqual([]);
    for (const name of ["builder_publish", "builder_rollback", "builder_agent_delete"]) {
      const r = await call(env, key, name, { agent: "ops" });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/not available over MCP/);
    }
  });

  it("creates a blank agent, writes its draft and runs it in the playground, as the person; nothing is published", async () => {
    const { db, repo, env, connect, playground, seen } = await setup();
    // A connection an admin let create without asking (SR-4).
    const key = await connect(true, true);
    const created = await call(env, key, "builder_agent_create", { name: "CRM helper", description: "Answers CRM questions", systemPrompt: "You answer CRM questions." });
    expect(created.isError).toBe(false);
    expect(created.value).toMatchObject({ name: "CRM helper", status: "draft" });
    const projectId = String(created.value.id).slice(4);
    const id = (db.prepare("SELECT id FROM projects_projects WHERE replace(id, '-', '') = ?").get(projectId) as { id: string }).id;
    // Every call reached the workers as the connecting person, marked as MCP.
    expect(seen.every((s) => s.actor === `usr_${hex(PERSON)}` && s.via === "mcp:Claude")).toBe(true);

    const upd = await call(env, key, "builder_draft_update", { agent: "CRM helper", temperature: 0.1, avatarUrl: "https://example.com/a.png" });
    expect(upd.isError).toBe(false);
    const draft = (await repo.getVersionByStatus(ORG, id, "draft"))!;
    expect(draft).toMatchObject({ systemPrompt: "You answer CRM questions.", editedVia: "mcp:Claude" });
    expect(draft.params.temperature).toBe(0.1);
    expect(await repo.getProfile(ORG, id)).toMatchObject({ displayName: "CRM helper", description: "Answers CRM questions", avatarUrl: "https://example.com/a.png" });

    const tried = await call(env, key, "builder_playground", { agent: created.value.id, message: "hi" });
    expect(tried.value).toMatchObject({ reply: "Hello from the draft", toolsCalled: [] });
    expect(playground).toHaveLength(1);

    // Blank: no tools, no channels, and never published over MCP.
    expect(await repo.listGrants(ORG, id)).toEqual([]);
    expect((await repo.listBindings(ORG)).filter((b) => b.projectId === id)).toEqual([]);
    expect(await repo.getVersionByStatus(ORG, id, "published")).toBeNull();
    expect(seen.some((s) => /publish|rollback/.test(s.path) || s.method === "DELETE")).toBe(false);
  });

  it("creating an agent asks first (SR-4): nothing is made until it is approved, then the result names the new agent", async () => {
    const { db, env, connect } = await setup();
    const key = await connect(true);
    const before = (db.prepare("SELECT COUNT(*) AS n FROM projects_projects").get() as { n: number }).n;
    const asked = await call(env, key, "builder_agent_create", { name: "Relay bot", systemPrompt: "Relay." });
    expect(asked.value).toMatchObject({ status: "waiting_for_approval", change: [expect.stringContaining("+ new agent “Relay bot”"), "instructions: “Relay.”"] });
    expect((db.prepare("SELECT COUNT(*) AS n FROM projects_projects").get() as { n: number }).n).toBe(before);
    expect(db.prepare("SELECT project_id FROM agent_mcp_approvals").get()).toEqual({ project_id: null });

    // It is the org's request: listed and decided on the org's route.
    const org = `https://edge.internal/v1/organizations/org_${hex(ORG)}/mcp/approvals`;
    const headers = { "x-actor-subject-id": `usr_${hex(PERSON)}`, "x-actor-subject-type": "user", "content-type": "application/json" };
    const listed = (await (await worker.fetch(new Request(org, { headers }), env)).json()) as any;
    expect(listed.data).toEqual([expect.objectContaining({ id: asked.value.id, tool: "builder_agent_create", clientName: "Claude" })]);
    const res = await worker.fetch(new Request(`${org}/${asked.value.id}`, { method: "POST", headers, body: JSON.stringify({ approved: true }) }), env);
    expect(res.status).toBe(200);
    expect((db.prepare("SELECT COUNT(*) AS n FROM projects_projects").get() as { n: number }).n).toBe(before + 1);
    const status = await call(env, key, "approval_status", { id: asked.value.id });
    expect(status.value).toMatchObject({ status: "approved", result: { name: "Relay bot", status: "draft", id: expect.stringMatching(/^prj_/) } });
    // Agent approvals are not decided on the org route.
    const tools = await call(env, key, "builder_tools_set", { agent: "ops", tools: [{ serverId: "builtin", toolName: "getWeather", mode: "allow" }] });
    expect((await worker.fetch(new Request(`${org}/${tools.value.id}`, { method: "POST", headers, body: JSON.stringify({ approved: true }) }), env)).status).toBe(404);
  });

  it("a relay agent is one approval (SR-6): made as the person, bound with trigger relay, granted to the connection with posting allowed", async () => {
    const { db, repo, env, connect } = await setup();
    // No builder permission needed: the bundle is its own request.
    const key = await connect(false);
    const asked = await call(env, key, "relay_start", { create: { name: "Deploy relay", channel: "C0777777" } });
    expect(asked.value).toMatchObject({ status: "waiting_for_approval" });
    const approvalId = (db.prepare("SELECT id FROM agent_mcp_approvals").get() as { id: string }).id;
    const d = await new McpApprovals({} as ExecutionContext, env).decide({ orgId: ORG, approvalId, approved: true, personSubject: `usr_${hex(PERSON)}` });
    expect(d).toMatchObject({ ok: true, status: "approved", result: { name: "Deploy relay", channel: "C0777777", agent: expect.stringMatching(/^prj_/) } });
    const agent = (d as { result: { agent: string } }).result.agent;
    const projectId = (db.prepare("SELECT id FROM projects_projects WHERE replace(id, '-', '') = ?").get(agent.slice(4)) as { id: string }).id;
    expect((await repo.listBindings(ORG)).filter((b) => b.projectId === projectId).map((b) => [b.channelId, b.trigger])).toEqual([["C0777777", "relay"]]);
    expect(db.prepare("SELECT mode FROM agent_mcp_capabilities WHERE project_id = ? AND capability = 'slack.post'").get(projectId)).toEqual({ mode: "allow" });
    // The connection can now act as it, and never publishes it.
    const list = await call(env, key, "agent_list");
    expect((list.value as any[]).map((a) => a.name)).toContain("Deploy relay");
    expect(await repo.getVersionByStatus(ORG, projectId, "published")).toBeNull();
  });

  it("changing tools waits for the person's approval, shows the exact change, and applies only once approved", async () => {
    const { repo, env, connect } = await setup();
    const key = await connect(true);
    const asked = await call(env, key, "builder_tools_set", { agent: "ops", tools: [{ serverId: "builtin", toolName: "getWeather", mode: "allow" }] });
    expect(asked.value).toMatchObject({ status: "waiting_for_approval", change: ["+ getWeather (built-in): allow"] });
    expect(await repo.listGrants(ORG, PRJ)).toEqual([]);

    const res = await approve(env, `prj_${hex(PRJ)}`, asked.value.id);
    expect(res.status).toBe(200);
    expect((await repo.listGrants(ORG, PRJ)).map((g) => [g.toolName, g.mode])).toEqual([["getWeather", "allow"]]);
    // It lands in a draft marked as made over MCP; nothing is published.
    expect((await repo.getVersionByStatus(ORG, PRJ, "draft"))!.editedVia).toBe("mcp:Claude");
    expect(await repo.getVersionByStatus(ORG, PRJ, "published")).toBeNull();
    const status = await call(env, key, "approval_status", { id: asked.value.id });
    expect(status.value).toMatchObject({ status: "approved" });
  });

  it("changing channels waits for approval, and a channel always runs the published version", async () => {
    const { repo, env, connect } = await setup();
    const key = await connect(true);
    const asked = await call(env, key, "builder_channels_set", { agent: "ops", channels: [{ teamId: "T1", trigger: "mention", channelId: "C0SALES1", runs: "draft" }] });
    expect(asked.value).toMatchObject({ status: "waiting_for_approval", change: ["+ @mentions in C0SALES1 (published version)"] });
    expect((await repo.listBindings(ORG)).filter((b) => b.projectId === PRJ)).toEqual([]);
    expect((await approve(env, `prj_${hex(PRJ)}`, asked.value.id)).status).toBe(200);
    expect((await repo.listBindings(ORG)).filter((b) => b.projectId === PRJ).map((b) => [b.channelId, b.trigger, b.runs])).toEqual([["C0SALES1", "mention", "published"]]);
  });

  it("limits building calls per connection per minute; reads are not counted (AD-45)", async () => {
    const { env, connect } = await setup();
    const key = await connect(true);
    for (let i = 0; i < BUILDER_WRITES_PER_MINUTE; i++) {
      expect((await call(env, key, "builder_draft_update", { agent: "ops", temperature: 0.1 })).isError).toBe(false);
    }
    const refused = await call(env, key, "builder_draft_update", { agent: "ops", temperature: 0.2 });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/in the last minute/);
    expect((await call(env, key, "builder_agents")).isError).toBe(false);
    // Another connection has its own allowance.
    expect((await call(env, await connect(true), "builder_draft_update", { agent: "ops", temperature: 0.3 })).isError).toBe(false);
  });

  it("an edit in the console clears the over-MCP mark", async () => {
    const { repo, env, connect } = await setup();
    const key = await connect(true);
    await call(env, key, "builder_draft_update", { agent: "ops", systemPrompt: "from Claude" });
    expect((await repo.getVersionByStatus(ORG, PRJ, "draft"))!.editedVia).toBe("mcp:Claude");
    const res = await (env.BOTS_WORKER as unknown as { fetch: (u: string, i: RequestInit) => Promise<Response> }).fetch(`https://bots.internal/v1/organizations/org_${hex(ORG)}/projects/prj_${hex(PRJ)}/bot/draft`, {
      method: "PUT",
      headers: { "content-type": "application/json", "x-actor-subject-id": `usr_${hex(PERSON)}`, "x-actor-subject-type": "user" },
      body: JSON.stringify({ systemPrompt: "from the console" }),
    });
    expect(res.status).toBe(200);
    expect((await repo.getVersionByStatus(ORG, PRJ, "draft"))!).toMatchObject({ systemPrompt: "from the console", editedVia: null });
  });
});
