import { jest } from "@jest/globals";
import type { DatabaseSync } from "node:sqlite";
import { route } from "@bots-worker/router";
import type { Env } from "@bots-worker/env";
import { createAgentsRepository } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { d1Over, migratedDatabase } from "./sqlite-d1";

// agentdesk AD-3: bots-worker against a real SQLite D1.

const ORG_A = "aaaaaaaa-0000-4000-8000-000000000001";
const ORG_B = "bbbbbbbb-0000-4000-8000-000000000002";
const PRJ_A = "cccccccc-0000-4000-8000-000000000003";
const hex = (u: string) => u.replace(/-/g, "");
const org = (u: string) => `org_${hex(u)}`;
const prj = (u: string) => `prj_${hex(u)}`;

function seed(db: DatabaseSync) {
  db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(PRJ_A, ORG_A, "Ops bot", "ops", "ops");
}

function fetcher(body: unknown, status = 200) {
  return { fetch: jest.fn(async () => Response.json({ data: body }, { status })) } as unknown as Fetcher;
}

function projectsWorker(db: DatabaseSync) {
  const calls: { method: string; url: string; body: any }[] = [];
  const f = {
    fetch: jest.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ method: init?.method ?? "GET", url, body });
      if (init?.method === "POST") {
        const id = crypto.randomUUID();
        db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(id, ORG_A, body.name, body.slug, body.slug);
        return Response.json({ data: { project: { id: `prj_${hex(id)}` } } }, { status: 201 });
      }
      if (init?.method === "DELETE") {
        const id = url.split("/").pop()!.slice(4);
        db.prepare("UPDATE projects_projects SET status = 'archived' WHERE replace(id, '-', '') = ?").run(id);
        return Response.json({ data: { project: {} } });
      }
      return new Response("no", { status: 404 });
    }),
  } as unknown as Fetcher;
  return { f, calls };
}

function setup(opts: { allow?: boolean | ((action: string) => boolean); runtime?: Fetcher } = {}) {
  const db = migratedDatabase();
  seed(db);
  const decide = typeof opts.allow === "function" ? opts.allow : () => opts.allow ?? true;
  const policy = {
    fetch: jest.fn(async (_u: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action: string };
      return Response.json({ data: { allow: decide(body.action) } });
    }),
  } as unknown as Fetcher;
  const env: Env = {
    ENVIRONMENT: "test",
    PLATFORM_DB: d1Over(db) as unknown as D1Database,
    MEMBERSHIP_WORKER: fetcher({ memberships: [] }),
    POLICY_WORKER: policy,
    ...(opts.runtime ? { AGENT_RUNTIME: opts.runtime } : {}),
  };
  const projects = projectsWorker(db);
  env.PROJECTS_WORKER = projects.f;
  return { env, db, projects, repo: createAgentsRepository(createSqlExecutor(d1Over(db) as never)) };
}

const call = async (env: Env, method: string, path: string, body?: unknown) => {
  const res = await route(
    new Request(`https://bots.internal${path}`, {
      method,
      headers: { "x-actor-subject-id": "usr_00000000000040008000000000000009", "x-actor-subject-type": "user", "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    env,
  );
  return { status: res.status, json: (await res.json()) as any };
};

const base = `/v1/organizations/${org(ORG_A)}/projects/${prj(PRJ_A)}`;

describe("bots-worker (AD-3)", () => {
  it("answers health", async () => {
    const { env } = setup();
    const r = await route(new Request("https://bots.internal/health"), env);
    expect(r.status).toBe(200);
  });

  it("saves a draft with one statement on the draft and leaves the audit write to waitUntil (AD-34)", async () => {
    const { env, db } = setup();
    await call(env, "PUT", `${base}/bot/draft`, { systemPrompt: "first" });
    // Count what reaches D1 on the next save, the common case: a draft exists.
    const statements: string[] = [];
    const inner = env.PLATFORM_DB as unknown as { prepare(q: string): unknown; batch(s: unknown[]): Promise<unknown> };
    env.PLATFORM_DB = {
      prepare: (q: string) => (statements.push(q.trim().split(/\s+/).slice(0, 3).join(" ")), inner.prepare(q)),
      batch: (s: unknown[]) => inner.batch(s),
    } as unknown as D1Database;
    const deferred: Promise<unknown>[] = [];
    const res = await route(
      new Request(`https://bots.internal${base}/bot/draft`, {
        method: "PUT",
        headers: { "x-actor-subject-id": "usr_00000000000040008000000000000009", "x-actor-subject-type": "user", "content-type": "application/json" },
        body: JSON.stringify({ systemPrompt: "second", params: { temperature: 0.4 } }),
      }),
      env,
      { waitUntil: (p: Promise<unknown>) => void deferred.push(p) },
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).data).toMatchObject({ systemPrompt: "second", params: { temperature: 0.4 } });
    // Besides the audit (handed to waitUntil): the project check, then the
    // profile and the draft side by side — one statement on the draft table.
    const work = statements.filter((q) => !/events_/.test(q));
    expect(work).toEqual(["SELECT id, name,", "INSERT INTO bots_profiles", "UPDATE bots_config_versions SET"]);
    expect(deferred).toHaveLength(1);
    await Promise.all(deferred);
    const audited = db.prepare("SELECT COUNT(*) AS n FROM events_event_log WHERE type = 'bot.config.updated'").get() as { n: number };
    expect(audited.n).toBe(2);
  });

  it("opens a draft when the grants change after publishing, so Publish can take them live (AD-36)", async () => {
    const { env, repo } = setup();
    const weather = [{ serverId: "builtin", toolName: "getWeather", mode: "allow" }];
    await call(env, "PUT", `${base}/bot/draft`, { systemPrompt: "first" });
    await call(env, "PUT", `${base}/grants`, { grants: weather });
    await call(env, "POST", `${base}/bot/publish`);
    expect(await repo.getVersionByStatus(ORG_A, PRJ_A, "draft")).toBeNull();
    // The same grants again, in any order: nothing to publish.
    await call(env, "PUT", `${base}/grants`, { grants: weather });
    expect(await repo.getVersionByStatus(ORG_A, PRJ_A, "draft")).toBeNull();
    // A real change: a draft opens, carrying the published prompt.
    await call(env, "PUT", `${base}/grants`, { grants: [...weather, { serverId: "builtin", toolName: "throwDice", mode: "allow" }] });
    const draft = await repo.getVersionByStatus(ORG_A, PRJ_A, "draft");
    expect(draft).toMatchObject({ version: 2, systemPrompt: "first" });
    const r = await call(env, "POST", `${base}/bot/publish`);
    expect(r.status).toBe(200);
    expect((await repo.getVersionByStatus(ORG_A, PRJ_A, "published"))!.toolGrants.map((g) => g.toolName).sort()).toEqual(["getWeather", "throwDice"]);
  });

  it("rolls back to an earlier published version, keeping the draft (AD-18)", async () => {
    const { env, db } = setup();
    await call(env, "PUT", `${base}/bot/draft`, { systemPrompt: "first" });
    await call(env, "PUT", `${base}/grants`, { grants: [{ serverId: "builtin", toolName: "getWeather", mode: "allow" }] });
    await call(env, "POST", `${base}/bot/publish`);
    await call(env, "PUT", `${base}/bot/draft`, { systemPrompt: "second" });
    await call(env, "PUT", `${base}/grants`, { grants: [] });
    await call(env, "POST", `${base}/bot/publish`);
    await call(env, "PUT", `${base}/bot/draft`, { systemPrompt: "third, unpublished" });

    let r = await call(env, "POST", `${base}/bot/rollback`, { version: 1 });
    expect(r.status).toBe(200);
    expect(r.json.data).toMatchObject({ version: 1, status: "published", systemPrompt: "first" });
    // The next turn loads what is published: v1, with v1's frozen grants.
    r = await call(env, "GET", `${base}/bot`);
    expect(r.json.data.published).toMatchObject({ version: 1, systemPrompt: "first" });
    expect(r.json.data.published.toolGrants.map((g: any) => g.toolName)).toEqual(["getWeather"]);
    expect(r.json.data.draft).toMatchObject({ version: 3, systemPrompt: "third, unpublished" });
    const statuses = (await call(env, "GET", `${base}/bot/versions`)).json.data.map((v: any) => `${v.version}:${v.status}`).sort();
    expect(statuses).toEqual(["1:published", "2:superseded", "3:draft"]);
    // Forward again, idempotent on the live one, and never to a draft or an unknown version.
    expect((await call(env, "POST", `${base}/bot/rollback`, { version: 2 })).json.data).toMatchObject({ version: 2, status: "published" });
    expect((await call(env, "POST", `${base}/bot/rollback`, { version: 2 })).status).toBe(200);
    expect((await call(env, "POST", `${base}/bot/rollback`, { version: 3 })).status).toBe(404);
    expect((await call(env, "POST", `${base}/bot/rollback`, { version: 9 })).status).toBe(404);
    expect((await call(env, "POST", `${base}/bot/rollback`, { version: "x" })).status).toBe(422);
    const audits = db.prepare("SELECT type FROM events_event_log WHERE type = 'bot.rolled_back'").all();
    expect(audits.length).toBeGreaterThanOrEqual(2);
  });

  it("refuses a rollback without bot.publish", async () => {
    const { env } = setup({ allow: (a) => a !== "bot.publish" });
    expect((await call(env, "POST", `${base}/bot/rollback`, { version: 1 })).status).toBe(404);
  });

  it("drafts, publishes immutably and versions the next draft", async () => {
    const { env } = setup();
    let r = await call(env, "GET", `${base}/bot`);
    expect(r.json.data).toEqual({ profile: null, draft: null, published: null });

    r = await call(env, "PUT", `${base}/bot/draft`, { systemPrompt: "You are {{bot_name}}.", params: { temperature: 0.2, maxSteps: 5 } });
    expect(r.status).toBe(200);
    expect(r.json.data).toMatchObject({ version: 1, status: "draft", modelRef: "workers-ai:@cf/zai-org/glm-5.3", params: { temperature: 0.2, maxSteps: 5 } });

    r = await call(env, "PUT", `${base}/grants`, { grants: [{ serverId: "builtin", toolName: "getWeather", mode: "allow" }] });
    expect(r.status).toBe(200);

    r = await call(env, "POST", `${base}/bot/publish`);
    expect(r.json.data).toMatchObject({ version: 1, status: "published" });
    expect(r.json.data.toolGrants).toEqual([{ serverId: "builtin", toolName: "getWeather", mode: "allow", argConstraints: null }]);

    r = await call(env, "POST", `${base}/bot/publish`);
    expect(r.status).toBe(409);

    r = await call(env, "PUT", `${base}/bot/draft`, { systemPrompt: "v2" });
    expect(r.json.data).toMatchObject({ version: 2, status: "draft", systemPrompt: "v2" });
    r = await call(env, "GET", `${base}/bot`);
    expect(r.json.data.published.systemPrompt).toBe("You are {{bot_name}}.");
    expect(r.json.data.profile.displayName).toBe("Ops bot");

    r = await call(env, "GET", `${base}/bot/versions`);
    expect(r.json.data.map((v: any) => v.version)).toEqual([2, 1]);
  });

  it("validates the draft", async () => {
    const { env } = setup();
    let r = await call(env, "PUT", `${base}/bot/draft`, { modelRef: "workers-ai:@cf/unknown" });
    expect(r.status).toBe(422);
    r = await call(env, "PUT", `${base}/bot/draft`, { modelRef: "openai:gpt-4o" });
    expect(r.json.error.details.fields.providerKeyId).toBeDefined();
    r = await call(env, "PUT", `${base}/bot/draft`, { params: { maxSteps: 99 } });
    expect(r.status).toBe(422);
    r = await call(env, "PUT", `${base}/bot/draft`, { modelRef: "openai:gpt-4o", providerKeyId: "lpk_00000000000040008000000000000000" });
    expect(r.json.error.details.fields.providerKeyId[0]).toContain("not a model key");
  });

  it("takes a BYOK key that belongs to the org", async () => {
    const { env, repo } = setup();
    const secretId = await repo.insertSecret({ orgId: ORG_A, purpose: "llm_key", ciphertext: "c", iv: "i" });
    const key = await repo.insertModelKey({ orgId: ORG_A, provider: "openai", label: "k", baseUrl: null, secretId, last4: "1234", status: "valid" });
    const r = await call(env, "PUT", `${base}/bot/draft`, { modelRef: "openai:gpt-4o", providerKeyId: `lpk_${hex(key.id)}` });
    expect(r.status).toBe(200);
    expect(r.json.data.providerKeyId).toBe(`lpk_${hex(key.id)}`);
  });

  it("validates grants against built-ins and the org's synced MCP tools", async () => {
    const { env, repo } = setup();
    let r = await call(env, "PUT", `${base}/grants`, { grants: [{ serverId: "builtin", toolName: "rm", mode: "allow" }] });
    expect(r.status).toBe(422);
    const s = await repo.insertServer({ orgId: ORG_A, name: "docs", url: "https://mcp.example.com", transport: "streamable-http", authType: "none", secretId: null });
    await repo.updateServerTools(ORG_A, s.id, { tools: [{ name: "search", description: "d", inputSchema: {}, descriptionHash: "h1" }] });
    r = await call(env, "PUT", `${base}/grants`, { grants: [{ serverId: `mcs_${hex(s.id)}`, toolName: "nope", mode: "allow" }] });
    expect(r.json.error.details.fields.grants[0]).toContain("sync it first");
    r = await call(env, "PUT", `${base}/grants`, { grants: [{ serverId: `mcs_${hex(s.id)}`, toolName: "search", mode: "allow", argConstraints: { q: "acme*" } }] });
    expect(r.status).toBe(200);
    expect((await repo.listGrants(ORG_A, PRJ_A))[0]!.descriptionHash).toBe("h1");
  });

  it("hides another org's project and denies by policy as not found", async () => {
    const { env } = setup();
    let r = await call(env, "GET", `/v1/organizations/${org(ORG_B)}/projects/${prj(PRJ_A)}/bot`);
    expect(r.status).toBe(404);
    const denied = setup({ allow: (a) => a !== "bot.publish" });
    await call(denied.env, "PUT", `${base}/bot/draft`, { systemPrompt: "x" });
    r = await call(denied.env, "POST", `${base}/bot/publish`);
    expect(r.status).toBe(404);
  });

  it("relays the playground to agent-runtime, or says it is not there", async () => {
    const { env } = setup();
    let r = await call(env, "POST", `${base}/bot/playground`, { messages: [{ role: "user", content: "hi" }] });
    expect(r.status).toBe(503);
    expect(r.json.error.code).toBe("runtime_unavailable");
    const runtime = { fetch: jest.fn(async () => Response.json({ data: { reply: "hello" } })) } as unknown as Fetcher;
    const withRuntime = setup({ runtime });
    r = await call(withRuntime.env, "POST", `${base}/bot/playground`, { messages: [{ role: "user", content: "hi" }] });
    expect(r.json.data.reply).toBe("hello");
    const init = ((runtime.fetch as jest.Mock).mock.calls[0] as unknown[])[1] as RequestInit;
    const sent = JSON.parse(String(init.body));
    expect(sent).toMatchObject({ orgId: ORG_A, projectId: PRJ_A });
    r = await call(withRuntime.env, "POST", `${base}/bot/playground`, { messages: [{ role: "system", content: "x" }] });
    expect(r.status).toBe(422);
  });

  it("lists runs and reads one with its steps, scoped to the org", async () => {
    const { env, repo } = setup();
    const id = await repo.startRun({ orgId: ORG_A, projectId: PRJ_A, configVersionId: null, env: "stage", source: "playground" });
    await repo.finishRun(ORG_A, id, { status: "completed", tokensIn: 3, tokensOut: 2, latencyMs: 10, steps: [{ kind: "llm", tool: null, policyDecision: null, durationMs: 9, io: null }] });
    let r = await call(env, "GET", `${base}/runs`);
    expect(r.json.data).toHaveLength(1);
    r = await call(env, "GET", `/v1/organizations/${org(ORG_A)}/runs/run_${hex(id)}`);
    expect(r.json.data).toMatchObject({ status: "completed", tokensIn: 3 });
    expect(r.json.data.steps).toHaveLength(1);
    r = await call(env, "GET", `/v1/organizations/${org(ORG_B)}/runs/run_${hex(id)}`);
    expect(r.status).toBe(404);
  });

  it("writes an audit event per change", async () => {
    const { env, db } = setup();
    await call(env, "PUT", `${base}/bot/draft`, { systemPrompt: "x" });
    await call(env, "POST", `${base}/bot/publish`);
    const rows = db.prepare("SELECT type FROM events_event_log WHERE org_id = ? ORDER BY occurred_at").all(ORG_A) as { type: string }[];
    expect(rows.map((r) => r.type)).toEqual(expect.arrayContaining(["bot.config.updated", "bot.published"]));
  });

  it("requires an actor", async () => {
    const { env } = setup();
    expect((await route(new Request(`https://bots.internal${base}/bot`), env)).status).toBe(401);
  });

  describe("agents (AD-14)", () => {
    const orgBase = `/v1/organizations/${org(ORG_A)}`;
    it("creates an agent: a hidden project, a templated draft, grants and a first channel", async () => {
      const { env, repo, projects } = setup();
      await repo.upsertInstallation({ apiAppId: "A1", teamId: "T00001", orgId: ORG_A, enterpriseId: null, teamName: "Acme", mode: "shared", projectId: null, botUserId: "B1", botTokenSecretId: null, signingSecretId: null, scopes: "" });
      const r = await call(env, "POST", `${orgBase}/agents`, { name: "Ops Copilot", template: "sre", channel: { teamId: "T00001", channelId: "C00009", trigger: "mention" } });
      expect(r.status).toBe(201);
      expect(projects.calls[0]!).toMatchObject({ method: "POST" });
      expect(projects.calls[0]!.body.name).toBe("Ops Copilot");
      const projectId = r.json.data.id.slice(4).replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, "$1-$2-$3-$4-$5");
      const draft = await repo.getVersionByStatus(ORG_A, projectId, "draft");
      expect(draft!.systemPrompt).toContain("on-call copilot");
      expect((await repo.listBindings(ORG_A, projectId))[0]).toMatchObject({ channelId: "C00009", runs: "published", trigger: "mention" });

      const listed = await call(env, "GET", `${orgBase}/agents`);
      const mine = listed.json.data.find((a: any) => a.id === r.json.data.id);
      expect(mine).toMatchObject({ name: "Ops Copilot", status: "draft", draftVersion: 1, publishedVersion: null, hasUnpublishedChanges: true });
      expect(mine.channels).toEqual([{ teamId: "T00001", channelId: "C00009", runs: "published", trigger: "mention", commandSlug: null }]);
    });

    it("makes a Claude relay agent: bound with trigger relay beside another agent, allowed to post over MCP (SR-8)", async () => {
      const { env, repo, db } = setup();
      await repo.upsertInstallation({ apiAppId: "A1", teamId: "T00001", orgId: ORG_A, enterpriseId: null, teamName: "Acme", mode: "shared", projectId: null, botUserId: "B1", botTokenSecretId: null, signingSecretId: null, scopes: "" });
      await call(env, "POST", `${orgBase}/agents`, { name: "Answers", template: "blank", channel: { teamId: "T00001", channelId: "C00009", trigger: "mention" } });
      const r = await call(env, "POST", `${orgBase}/agents`, { name: "Deploy relay", template: "relay", channel: { teamId: "T00001", channelId: "C00009", trigger: "relay" } });
      expect(r.status).toBe(201);
      const projectId = r.json.data.id.slice(4).replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, "$1-$2-$3-$4-$5");
      expect((await repo.listBindings(ORG_A, projectId))[0]).toMatchObject({ channelId: "C00009", trigger: "relay" });
      expect(db.prepare("SELECT mode FROM agent_mcp_capabilities WHERE project_id = ? AND capability = 'slack.post'").get(projectId)).toEqual({ mode: "allow" });
    });

    it("validates the name, the template and the channel", async () => {
      const { env } = setup();
      let r = await call(env, "POST", `${orgBase}/agents`, { name: "", template: "nope" });
      expect(Object.keys(r.json.error.details.fields).sort()).toEqual(["name", "template"]);
      r = await call(env, "POST", `${orgBase}/agents`, { name: "X", channel: { teamId: "T-not-mine", trigger: "mention", channelId: "C1" } });
      expect(r.json.error.details.fields.channel).toBeDefined();
    });

    it("passes the plan's refusal through (projects-worker decides)", async () => {
      const { env } = setup();
      env.PROJECTS_WORKER = { fetch: async () => Response.json({ error: { code: "quota_exceeded", message: "Your plan allows 1 agent" } }, { status: 402 }) } as unknown as Fetcher;
      const r = await call(env, "POST", `${orgBase}/agents`, { name: "Second" });
      expect(r.status).toBe(402);
      expect(r.json.error.code).toBe("quota_exceeded");
    });

    it("deletes an agent: archives its project and releases its channels", async () => {
      const { env, repo, db } = setup();
      await repo.replaceBindings(ORG_A, PRJ_A, [{ teamId: "T00001", channelId: "C00001", runs: "published", trigger: "mention", commandSlug: null }]);
      const r = await call(env, "DELETE", `${orgBase}/agents/${prj(PRJ_A)}`);
      expect(r.status).toBe(200);
      expect(await repo.listBindings(ORG_A, PRJ_A)).toEqual([]);
      expect((db.prepare("SELECT status FROM projects_projects WHERE id = ?").get(PRJ_A) as { status: string }).status).toBe("archived");
    });

    it("lists the templates", async () => {
      const { env } = setup();
      const r = await call(env, "GET", `${orgBase}/agent-templates`);
      expect(r.json.data.map((t: any) => t.id)).toEqual(["sre", "support", "docs", "release", "relay", "blank"]);
    });
  });

  it("lists the org's runs across agents with each agent's name (AD-16)", async () => {
    const { env, repo } = setup();
    await repo.upsertProfile({ orgId: ORG_A, projectId: PRJ_A, displayName: "Ops bot" });
    const id = await repo.startRun({ orgId: ORG_A, projectId: PRJ_A, configVersionId: null, env: "stage", source: "playground" });
    await repo.finishRun(ORG_A, id, { status: "completed", tokensIn: 1, tokensOut: 1, latencyMs: 5, steps: [] });
    const r = await call(env, "GET", `/v1/organizations/${org(ORG_A)}/runs`);
    expect(r.status).toBe(200);
    expect(r.json.data[0]).toMatchObject({ agentName: "Ops bot", status: "completed", source: "playground" });
    const denied = setup({ allow: (a) => a !== "run.read" });
    await denied.repo.upsertProfile({ orgId: ORG_A, projectId: PRJ_A, displayName: "Ops bot" });
    expect((await call(denied.env, "GET", `/v1/organizations/${org(ORG_A)}/runs`)).status).toBe(404);
  });
});
