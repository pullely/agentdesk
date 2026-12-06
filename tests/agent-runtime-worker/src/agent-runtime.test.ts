import { jest } from "@jest/globals";
import type { DatabaseSync } from "node:sqlite";
import worker from "@agent-runtime-worker/index";
import { ThreadAgent, threadName, type SlackTurn } from "@agent-runtime-worker/thread-agent";
import { botIdentity, compileGrants } from "@agent-runtime-worker/engine";
import type { Env } from "@agent-runtime-worker/env";
import { createAgentsRepository, createVault, kekRingFromEnv } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { d1Over, migratedDatabase } from "./sqlite-d1";
import { fakeAI } from "./fake-ai";
import { fakeState } from "./fake-do";

// agentdesk AD-4: the runtime, end to end under Node — the real AI SDK, the
// real workers-ai-provider over a fake AI binding, the real compiled OPA
// policy, the real just-bash sandbox, a real SQLite D1, and ThreadAgent on a
// node:sqlite-backed Durable Object state.

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const PRJ = "cccccccc-0000-4000-8000-000000000003";
const KEK = Buffer.from(new Uint8Array(32).fill(9)).toString("base64");

async function setup(opts: { grants?: { serverId: string; toolName: string; mode: "allow" | "approve" | "deny" }[]; publish?: boolean } = {}) {
  const db: DatabaseSync = migratedDatabase();
  db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(PRJ, ORG, "Ops bot", "ops", "ops");
  const repo = createAgentsRepository(createSqlExecutor(d1Over(db) as never));
  await repo.upsertProfile({ orgId: ORG, projectId: PRJ, displayName: "Ops", avatarUrl: "https://example.com/ops.png" });
  await repo.updateDraft(ORG, PRJ, { systemPrompt: "You are {{bot_name}}.", params: { maxSteps: 4 } }, null);
  await repo.replaceGrants(ORG, PRJ, opts.grants ?? [{ serverId: "builtin", toolName: "bash", mode: "allow" }], null);
  if (opts.publish) await repo.publishDraft(ORG, PRJ, await repo.listGrants(ORG, PRJ));
  const ai = fakeAI();
  const env: Env = { ENVIRONMENT: "stage", PLATFORM_DB: d1Over(db) as unknown as D1Database, AI: ai as unknown as Ai, VAULT_KEK_V1: KEK, SLACK_API_URL: "https://slack.test/api/" };
  return { db, repo, ai, env };
}

const post = (env: Env, path: string, body: unknown) =>
  worker.fetch(new Request(`https://agent-runtime.internal${path}`, { method: "POST", body: JSON.stringify(body) }), env);

describe("compileGrants", () => {
  it("expands a built-in wildcard and keeps MCP grants for the MCP layer", () => {
    const { grants, builtinGranted, mcpGrants } = compileGrants([
      { serverId: "builtin", toolName: "*", mode: "allow" },
      { serverId: "builtin", toolName: "writeFile", mode: "deny" },
      { serverId: "s1", toolName: "search", mode: "allow" },
    ]);
    expect(builtinGranted).toEqual(expect.arrayContaining(["bash", "getWeather", "readFile"]));
    expect(grants.writeFile).toEqual({ mode: "deny" });
    expect(mcpGrants).toHaveLength(1);
  });
});

describe("playground (POST /internal/playground)", () => {
  it("answers on the draft config through Workers AI and records the run", async () => {
    const { env, ai, db } = await setup();
    const res = await post(env, "/internal/playground", { orgId: ORG, projectId: PRJ, messages: [{ role: "user", content: "hello" }] });
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as any;
    expect(data.run.error ?? null).toBeNull();
    expect(data.reply).toContain("Echo: hello");
    expect(data.reply).toContain("🔧 none");
    expect(data.run).toMatchObject({ status: "completed", model: "workers-ai:@cf/zai-org/glm-5.3" });
    expect(ai.calls[0]!.model).toBe("@cf/zai-org/glm-5.3");
    expect(ai.calls[0]!.tools).toEqual(["bash"]);
    const usage = db.prepare("SELECT metric, quantity FROM metering_usage_records WHERE org_id = ? ORDER BY metric").all(ORG) as { metric: string }[];
    expect(usage.map((u) => u.metric)).toEqual(expect.arrayContaining(["agent_runs", "agent_tokens_in", "agent_tokens_out"]));
  });

  it("runs a granted bash command the policy allows", async () => {
    const { env } = await setup();
    const res = await post(env, "/internal/playground", { orgId: ORG, projectId: PRJ, messages: [{ role: "user", content: "please run `ls`" }] });
    const { data } = (await res.json()) as any;
    expect(data.reply).toContain("Tool said:");
    expect(data.reply).toContain("🔧 bash");
    expect(data.run.steps.some((s: any) => s.kind === "tool" && s.tool === "bash" && s.policyDecision === "allow")).toBe(true);
  });

  it("refuses a command the ported policy denies", async () => {
    const { env } = await setup();
    const res = await post(env, "/internal/playground", { orgId: ORG, projectId: PRJ, messages: [{ role: "user", content: "run `rm -rf notes.txt`" }] });
    const { data } = (await res.json()) as any;
    expect(data.reply).toContain("`rm` is not an allowed command");
    expect(data.reply).toContain("bash (blocked by policy)");
  });

  it("offers no tools to a bot with no grants", async () => {
    const { env, ai } = await setup({ grants: [] });
    await post(env, "/internal/playground", { orgId: ORG, projectId: PRJ, messages: [{ role: "user", content: "run `ls`" }] });
    expect(ai.calls[0]!.tools).toEqual([]);
  });

  it("records a failed run when a BYOK key is missing", async () => {
    const { env, repo } = await setup();
    await repo.updateDraft(ORG, PRJ, { modelRef: "openai:gpt-4o" }, null);
    const res = await post(env, "/internal/playground", { orgId: ORG, projectId: PRJ, messages: [{ role: "user", content: "hi" }] });
    const { data } = (await res.json()) as any;
    expect(data.run.status).toBe("failed");
    expect(data.run.error).toContain("model key");
  });

  it("validates the body and answers health", async () => {
    const { env } = await setup();
    expect((await post(env, "/internal/playground", { orgId: ORG })).status).toBe(422);
    const h = await worker.fetch(new Request("https://x/health"), env);
    expect(((await h.json()) as any).data).toMatchObject({ status: "ok", environment: "stage", vault: true });
  });
});

describe("the MCP door (AD-22)", () => {
  const grants = [
    { serverId: "builtin", toolName: "getWeather", mode: "allow" as const },
    { serverId: "builtin", toolName: "bash", mode: "approve" as const },
  ];

  it("refuses an agent that was never published", async () => {
    const { env } = await setup({ grants, publish: false });
    expect((await post(env, "/internal/mcp/tools", { orgId: ORG, projectId: PRJ })).status).toBe(409);
  });

  it("lists the published agent's granted tools with their schemas", async () => {
    const { env } = await setup({ grants, publish: true });
    const r = (await (await post(env, "/internal/mcp/tools", { orgId: ORG, projectId: PRJ })).json()) as any;
    expect(r.data.tools.map((t: any) => t.name).sort()).toEqual(["bash", "getWeather"]);
    expect(r.data.tools.find((t: any) => t.name === "bash").inputSchema).toMatchObject({ type: "object" });
  });

  it("asks the agent itself on its published version, as a run", async () => {
    const { env, repo } = await setup({ grants, publish: true });
    const r = (await (await post(env, "/internal/mcp/ask", { orgId: ORG, projectId: PRJ, question: "hello there", client: "Claude Code" })).json()) as any;
    expect(r.data).toMatchObject({ status: "completed" });
    expect(r.data.reply).toContain("Echo: hello there");
    const run = (await repo.listRuns(ORG, PRJ))[0]!;
    expect(run).toMatchObject({ source: "api", status: "completed" });
  });

  it("runs one granted tool through the policy: allow runs, ask-first waits until approved, ungranted is refused", async () => {
    const { env, repo } = await setup({ grants, publish: true });
    const weather = (await (await post(env, "/internal/mcp/tool", { orgId: ORG, projectId: PRJ, tool: "getWeather", arguments: { city: "Kochi" } })).json()) as any;
    expect(weather.data.decision).toBe("allow");
    expect(weather.data.runId).toBeTruthy();
    const ask = (await (await post(env, "/internal/mcp/tool", { orgId: ORG, projectId: PRJ, tool: "bash", arguments: { command: "echo door-ok" } })).json()) as any;
    expect(ask.data.decision).toBe("approve");
    const ran = (await (await post(env, "/internal/mcp/tool", { orgId: ORG, projectId: PRJ, tool: "bash", arguments: { command: "echo door-ok" }, approved: true })).json()) as any;
    expect(ran.data).toMatchObject({ decision: "allow" });
    expect(ran.data.output).toContain("door-ok");
    // Approval never widens the policy: a denied command stays denied.
    const denied = (await (await post(env, "/internal/mcp/tool", { orgId: ORG, projectId: PRJ, tool: "bash", arguments: { command: "curl http://169.254.169.254/" }, approved: true })).json()) as any;
    expect(denied.data.decision).toBe("deny");
    expect((await post(env, "/internal/mcp/tool", { orgId: ORG, projectId: PRJ, tool: "writeFile", arguments: {} })).status).toBe(404);
    const runs = await repo.listRuns(ORG, PRJ);
    expect(runs.map((r) => r.status).sort()).toEqual(["completed", "completed"]);
  });
});

describe("ThreadAgent", () => {
  let slackCalls: { method: string; body: any }[];
  let fetchSpy: ReturnType<typeof jest.spyOn>;
  beforeEach(() => {
    slackCalls = [];
    let ts = 1000;
    fetchSpy = jest.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.startsWith("https://slack.test/api/")) return new Response("{}", { status: 404 });
      const method = url.slice("https://slack.test/api/".length);
      const raw = String(init?.body ?? "");
      const body = raw.startsWith("{") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
      slackCalls.push({ method, body });
      if (method === "chat.postMessage") return Response.json({ ok: true, ts: String(++ts) });
      if (method === "conversations.replies") return Response.json({ ok: true, messages: [{ user: "U1", text: "<@B1> earlier question", ts: "1.0" }] });
      return Response.json({ ok: true });
    });
  });
  afterEach(() => fetchSpy.mockRestore());

  async function agentFor(env: Env, repo: ReturnType<typeof createAgentsRepository>) {
    const tokenId = await createVault(repo, kekRingFromEnv({ VAULT_KEK_V1: KEK })!).put(ORG, "slack_bot_token", "xoxb-test-token");
    const { state } = fakeState();
    const agent = new ThreadAgent(state as never, env);
    await new Promise((r) => setTimeout(r, 0));
    const turn = (text: string, eventTs: string, threadTs = "1.0"): SlackTurn => ({
      orgId: ORG, projectId: PRJ, env: "prod", apiAppId: "A1", teamId: "T1", channelId: "C1", threadTs, eventTs,
      slackUserId: "U1", text, botUserId: "B1", botTokenSecretId: tokenId,
    });
    return { agent, state, turn };
  }

  it("queues turns, dedupes event ids, and answers in order on the published config", async () => {
    const { env, repo } = await setup({ publish: true });
    const { agent, turn } = await agentFor(env, repo);
    const r1 = await agent.fetch(new Request("https://t/turn", { method: "POST", body: JSON.stringify(turn("<@B1> first", "2.0")) }));
    expect(r1.status).toBe(202);
    const dup = await agent.fetch(new Request("https://t/turn", { method: "POST", body: JSON.stringify(turn("<@B1> first", "2.0")) }));
    expect(((await dup.json()) as any).data.duplicate).toBe(true);
    await agent.fetch(new Request("https://t/turn", { method: "POST", body: JSON.stringify(turn("<@B1> second", "3.0")) }));
    await agent.alarm();

    // Cold start read the thread once; then a placeholder and a final edit per turn.
    expect(slackCalls.filter((c) => c.method === "conversations.replies")).toHaveLength(1);
    const posts = slackCalls.filter((c) => c.method === "chat.postMessage");
    expect(posts).toHaveLength(2);
    expect(posts[0]!.body).toMatchObject({ channel: "C1", thread_ts: "1.0", username: "Ops", icon_url: "https://example.com/ops.png" });
    const finals = slackCalls.filter((c) => c.method === "chat.update").map((c) => c.body.text);
    expect(finals.some((t) => t.includes("Echo: first"))).toBe(true);
    expect(finals[finals.length - 1]).toContain("Echo: second");

    const state = await (await agent.fetch(new Request("https://t/state"))).json() as any;
    expect(state.data.pending).toBe(0);
    expect(state.data.messages).toBe(5); // earlier question + 2 × (user, assistant)
    expect(state.data.pinnedVersion).toBeTruthy();
  });

  it("keeps the version a thread started on after a new publish", async () => {
    const { env, repo } = await setup({ publish: true });
    const { agent, turn } = await agentFor(env, repo);
    await agent.fetch(new Request("https://t/turn", { method: "POST", body: JSON.stringify(turn("<@B1> one", "2.0", "2.0")) }));
    await agent.alarm();
    const pinned = ((await (await agent.fetch(new Request("https://t/state"))).json()) as any).data.pinnedVersion;
    await repo.updateDraft(ORG, PRJ, { systemPrompt: "v2" }, null);
    await repo.publishDraft(ORG, PRJ, []);
    await agent.fetch(new Request("https://t/turn", { method: "POST", body: JSON.stringify(turn("<@B1> two", "3.0", "2.0")) }));
    await agent.alarm();
    const runs = await repo.listRuns(ORG, PRJ);
    expect(runs.every((r) => r.configVersionId === pinned)).toBe(true);
  });

  it("says so when the bot has never been published", async () => {
    const { env, repo } = await setup({ publish: false });
    const { agent, turn } = await agentFor(env, repo);
    await agent.fetch(new Request("https://t/turn", { method: "POST", body: JSON.stringify(turn("<@B1> hi", "2.0", "2.0")) }));
    await agent.alarm();
    expect(slackCalls.find((c) => c.method === "chat.postMessage")!.body.text).toContain("no published configuration");
  });

  describe("approvals in Slack (AD-8)", () => {
    const approveBash = { grants: [{ serverId: "builtin", toolName: "bash", mode: "approve" as const }], publish: true };
    const state = async (agent: ThreadAgent) => ((await (await agent.fetch(new Request("https://t/state"))).json()) as any).data;
    const decide = (agent: ThreadAgent, approvalId: string, approved: boolean, slackUserId = "U1") =>
      agent.fetch(new Request("https://t/approval", { method: "POST", body: JSON.stringify({ approvalId, approved, slackUserId }) }));
    const buttons = () => slackCalls.filter((c) => c.method === "chat.postMessage" && c.body.blocks);

    it("parks an ask-first call with Approve / Deny for the requester, then runs it once on Approve", async () => {
      const { env, repo } = await setup(approveBash);
      const { agent, turn } = await agentFor(env, repo);
      await agent.fetch(new Request("https://t/turn", { method: "POST", body: JSON.stringify(turn("<@B1> run `echo approved-out`", "2.0", "2.0")) }));
      await agent.alarm();
      const parked = (await state(agent)).approval;
      expect(parked).toMatchObject({ tools: ["bash"], decided: false });
      const msg = buttons()[0]!.body;
      expect(JSON.stringify(msg.blocks)).toContain("echo approved-out");
      const approve = msg.blocks[2].elements[0];
      expect(JSON.parse(approve.value)).toEqual({ t: threadName(turn("", "2.0", "2.0")), a: parked.id, ok: true });
      expect((await repo.listRuns(ORG, PRJ))[0]!.status).toBe("suspended");

      expect((await decide(agent, parked.id, true)).status).toBe(202);
      await agent.alarm();
      expect((await state(agent)).approval).toBeNull();
      const updates = slackCalls.filter((c) => c.method === "chat.update").map((c) => c.body.text);
      expect(updates.some((t) => t.startsWith("✅ Approved by <@U1>"))).toBe(true);
      expect(updates[updates.length - 1]).toContain("approved-out");
      const runs = await repo.listRuns(ORG, PRJ);
      expect(runs.map((r) => r.status).sort()).toEqual(["completed", "suspended"]);
    });

    it("never runs the call on Deny, and only the requester can decide", async () => {
      const { env, repo } = await setup(approveBash);
      const { agent, turn } = await agentFor(env, repo);
      await agent.fetch(new Request("https://t/turn", { method: "POST", body: JSON.stringify(turn("<@B1> run `echo denied-out`", "2.0", "2.0")) }));
      await agent.alarm();
      const { id } = (await state(agent)).approval;
      expect((await decide(agent, id, true, "U2")).status).toBe(403);
      expect((await decide(agent, "apr_wrong", true)).status).toBe(404);
      expect((await decide(agent, id, false)).status).toBe(202);
      await agent.alarm();
      const updates = slackCalls.filter((c) => c.method === "chat.update").map((c) => c.body.text);
      expect(updates.some((t) => t.startsWith("🚫 Denied by <@U1>"))).toBe(true);
      expect(updates.some((t) => t.includes("denied-out\n") || /Tool said: denied-out/.test(t))).toBe(false);
      expect((await decide(agent, id, true)).status).toBe(404);
    });

    it("expires after 15 minutes, holding the thread's next turn until then", async () => {
      const { env, repo } = await setup(approveBash);
      const { agent, turn } = await agentFor(env, repo);
      await agent.fetch(new Request("https://t/turn", { method: "POST", body: JSON.stringify(turn("<@B1> run `echo late`", "2.0", "2.0")) }));
      await agent.alarm();
      await agent.fetch(new Request("https://t/turn", { method: "POST", body: JSON.stringify(turn("<@B1> next question", "3.0", "2.0")) }));
      await agent.alarm();
      expect((await state(agent)).pending).toBe(1);
      const now = Date.now();
      const clock = jest.spyOn(Date, "now").mockReturnValue(now + 16 * 60 * 1000);
      try {
        await agent.alarm();
      } finally {
        clock.mockRestore();
      }
      const updates = slackCalls.filter((c) => c.method === "chat.update").map((c) => c.body.text);
      expect(updates.some((t) => t.startsWith("⌛ Expired"))).toBe(true);
      expect(updates[updates.length - 1]).toContain("Echo: next question");
      expect((await state(agent)).pending).toBe(0);
    });
  });

  it("sends a private connect-your-account link when a user-scoped connector needs the person (AD-9)", async () => {
    const { env, repo } = await setup({ publish: false });
    const server = await repo.insertServer({ orgId: ORG, name: "gh", url: "https://mcp.example.com/mcp", transport: "streamable-http", authType: "user-oauth", secretId: null });
    await repo.updateServerTools(ORG, server.id, { tools: [{ name: "whoami", description: "Who am I", inputSchema: { type: "object", properties: {} }, descriptionHash: "h1" }] });
    await repo.replaceGrants(ORG, PRJ, [{ serverId: server.id, toolName: "*", mode: "allow" }], null);
    await repo.updateDraft(ORG, PRJ, { systemPrompt: "You are {{bot_name}}.", params: { maxSteps: 4 } }, null);
    await repo.publishDraft(ORG, PRJ, await repo.listGrants(ORG, PRJ));
    const calls: any[] = [];
    env.CONNECTORS_WORKER = {
      fetch: async (_u: string, init?: RequestInit) => {
        calls.push(JSON.parse(String(init?.body)));
        return Response.json({ error: { code: "user_auth_required", message: "connect", authorizeUrl: "https://auth.example.com/authorize?state=s1" } }, { status: 409 });
      },
    } as unknown as Fetcher;
    // The fake model calls the MCP tool when asked to "use gh".
    const ai = env.AI as unknown as { run: (m: string, i: any) => Promise<any> };
    const original = ai.run.bind(ai);
    ai.run = async (model, inputs) => {
      const msgs: any[] = inputs.messages ?? [];
      const last = msgs[msgs.length - 1];
      const names = (inputs.tools ?? []).map((t: any) => t?.function?.name ?? t?.name);
      const toolName = names.find((n: string) => n?.includes("whoami"));
      if (last?.role === "user" && toolName && String(last.content).includes("use gh")) {
        return { choices: [{ message: { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: toolName, arguments: "{}" } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
      }
      return original(model, inputs);
    };
    const { agent, turn } = await agentFor(env, repo);
    await agent.fetch(new Request("https://t/turn", { method: "POST", body: JSON.stringify(turn("<@B1> use gh", "2.0", "2.0")) }));
    await agent.alarm();
    expect(calls[0]).toMatchObject({ serverId: server.id, tool: "whoami", slackUserId: "U1" });
    const eph = slackCalls.filter((c) => c.method === "chat.postEphemeral");
    expect(eph).toHaveLength(1);
    expect(eph[0]!.body).toMatchObject({ channel: "C1", user: "U1", thread_ts: "2.0" });
    expect(eph[0]!.body.text).toContain("https://auth.example.com/authorize?state=s1");
    // The public thread never carries the link.
    const publicText = slackCalls.filter((c) => c.method !== "chat.postEphemeral").map((c) => JSON.stringify(c.body)).join(" ");
    expect(publicText).not.toContain("state=s1");
  });

  it("names threads by tenant", () => {
    expect(threadName({ orgId: "o", projectId: "p", teamId: "T", channelId: "C", threadTs: "1.2" })).toBe("o:p:T:C:1.2");
  });
});

describe("the agent's icon in Slack (AD-48)", () => {
  const version = { projectId: "cccccccc-0000-4000-8000-000000000003" } as never;
  it("posts with its own avatar when it has one", () => {
    expect(botIdentity({ displayName: "Ops", avatarUrl: "https://example.com/ops.png", version }, "https://api.test")).toEqual({ username: "Ops", icon_url: "https://example.com/ops.png" });
  });
  it("falls back to the generated avatar on the public API origin", () => {
    expect(botIdentity({ displayName: "Ops", avatarUrl: null, version }, "https://api.test")).toEqual({
      username: "Ops",
      icon_url: "https://api.test/v1/avatars/prj_cccccccc000040008000000000000003.png?v=g1",
    });
  });
  it("sends no icon when the origin is not configured", () => {
    expect(botIdentity({ displayName: "Ops", avatarUrl: null, version }, undefined)).toEqual({ username: "Ops" });
  });
});
