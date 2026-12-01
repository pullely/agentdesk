import { jest } from "@jest/globals";
import type { DatabaseSync } from "node:sqlite";
import worker from "@slack-gateway-worker/index";
import { signState, verifyState } from "@slack-gateway-worker/state";
import type { Env } from "@slack-gateway-worker/env";
import { slackSignature } from "@saas/agent-core/slack";
import { createAgentsRepository, createVault, kekRingFromEnv } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { d1Over, migratedDatabase } from "./sqlite-d1";
import { clearQuotaCache } from "@slack-gateway-worker/quota";

// agentdesk AD-5: the Slack gateway against a real SQLite D1.

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const OTHER = "bbbbbbbb-0000-4000-8000-000000000002";
const PRJ = "cccccccc-0000-4000-8000-000000000003";
const hex = (u: string) => u.replace(/-/g, "");
const KEK = Buffer.from(new Uint8Array(32).fill(5)).toString("base64");
const SHARED_SECRET = "shared-signing-secret";
const BYO_SECRET = "byo-signing-secret";

const ctx = () => {
  const pending: Promise<unknown>[] = [];
  return { pending, waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext & { pending: Promise<unknown>[] };
};

async function setup() {
  const db: DatabaseSync = migratedDatabase();
  db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(PRJ, ORG, "Ops bot", "ops", "ops");
  const repo = createAgentsRepository(createSqlExecutor(d1Over(db) as never));
  const vault = createVault(repo, kekRingFromEnv({ VAULT_KEK_V1: KEK })!);
  const tokenId = await vault.put(ORG, "slack_bot_token", "xoxb-shared");
  await repo.upsertInstallation({ apiAppId: "ASHARED1", teamId: "T00001", orgId: ORG, enterpriseId: null, teamName: "Acme", mode: "shared", projectId: null, botUserId: "UBOT1", botTokenSecretId: tokenId, signingSecretId: null, scopes: "" });
  await repo.replaceBindings(ORG, PRJ, [
    { teamId: "T00001", channelId: "C00001", runs: "published", trigger: "mention", commandSlug: null },
    { teamId: "T00001", channelId: "", runs: "draft", trigger: "dm", commandSlug: null },
    { teamId: "T00001", channelId: "", runs: "published", trigger: "command", commandSlug: "ops" },
  ]);
  const turns: any[] = [];
  const runtime = { fetch: jest.fn(async (_u: string, init?: RequestInit) => (turns.push(JSON.parse(String(init?.body))), Response.json({ data: { queued: true } }, { status: 202 }))) } as unknown as Fetcher;
  const policy = { fetch: jest.fn(async () => Response.json({ data: { allow: true } })) } as unknown as Fetcher;
  const membership = { fetch: jest.fn(async () => Response.json({ data: { memberships: [] } })) } as unknown as Fetcher;
  const env: Env = {
    ENVIRONMENT: "stage",
    PUBLIC_HOST: "gw.test",
    PLATFORM_DB: d1Over(db) as unknown as D1Database,
    AGENT_RUNTIME: runtime,
    POLICY_WORKER: policy,
    MEMBERSHIP_WORKER: membership,
    SLACK_APP_ID: "ASHARED1",
    SLACK_SIGNING_SECRET: SHARED_SECRET,
    SLACK_CLIENT_ID: "123.456",
    SLACK_CLIENT_SECRET: "client-secret",
    OAUTH_STATE_SECRET: "state-secret",
    VAULT_KEK_V1: KEK,
    SLACK_API_URL: "https://slack.test/api/",
  };
  return { db, repo, vault, env, turns, runtime };
}

async function signed(path: string, body: string, secret = SHARED_SECRET, extra: Record<string, string> = {}, contentType = "application/json") {
  const ts = String(Math.floor(Date.now() / 1000));
  return new Request(`https://gw.test${path}`, {
    method: "POST",
    headers: { "content-type": contentType, "x-slack-request-timestamp": ts, "x-slack-signature": await slackSignature(secret, ts, body), ...extra },
    body,
  });
}

const event = (e: Record<string, unknown>, app = "ASHARED1", team = "T00001") =>
  JSON.stringify({ type: "event_callback", api_app_id: app, team_id: team, event_id: "Ev1", event: e });

describe("slack-gateway-worker (AD-5)", () => {
  it("answers health, naming what is configured", async () => {
    const { env } = await setup();
    const r = (await (await worker.fetch(new Request("https://gw.test/health"), env, ctx())).json()) as any;
    expect(r.data).toMatchObject({ status: "ok", slack: "configured", oauth: true, vault: true, runtime: true });
  });

  it("verifies before anything: a forged event is refused, url_verification is echoed", async () => {
    const { env, turns } = await setup();
    const body = event({ type: "app_mention", user: "U1", text: "<@UBOT1> hi", channel: "C00001", ts: "1.1" });
    const forged = await signed("/slack/events", body, "wrong-secret");
    expect((await worker.fetch(forged, env, ctx())).status).toBe(401);
    const unsigned = new Request("https://gw.test/slack/events", { method: "POST", body });
    expect((await worker.fetch(unsigned, env, ctx())).status).toBe(401);
    expect(turns).toHaveLength(0);
    const challenge = await signed("/slack/events", JSON.stringify({ type: "url_verification", challenge: "abc123" }));
    const r = await worker.fetch(challenge, env, ctx());
    expect(await r.text()).toBe("abc123");
  });

  it("hands a mention in a bound channel to the thread's agent, fast", async () => {
    const { env, turns } = await setup();
    const started = Date.now();
    const r = await worker.fetch(await signed("/slack/events", event({ type: "app_mention", user: "U1", text: "<@UBOT1> hi", channel: "C00001", ts: "1.1" })), env, ctx());
    expect(r.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ orgId: ORG, projectId: PRJ, runs: "published", env: "prod", teamId: "T00001", channelId: "C00001", threadTs: "1.1", eventTs: "1.1", slackUserId: "U1", botUserId: "UBOT1" });
    expect(turns[0].botTokenSecretId).toBeTruthy();
  });

  it("indexes where the agent is present, without the text (AD-20)", async () => {
    const { env, db } = await setup();
    const c = ctx();
    await worker.fetch(await signed("/slack/events", event({ type: "app_mention", user: "U1", text: "<@UBOT1> secret plans", channel: "C00001", ts: "30.1" })), env, c);
    await Promise.all(c.pending);
    const rows = db.prepare("SELECT * FROM agent_inbox").all() as any[];
    expect(rows).toEqual([expect.objectContaining({ org_id: ORG, project_id: PRJ, channel_id: "C00001", ts: "30.1", thread_ts: "30.1", author: "U1", kind: "mention" })]);
    expect(JSON.stringify(rows)).not.toContain("secret plans");
  });

  it("answers DMs through the DM binding, threads replies, and ignores unbound channels and bots", async () => {
    const { env, turns } = await setup();
    await worker.fetch(await signed("/slack/events", event({ type: "message", channel_type: "im", user: "U1", text: "hello", channel: "D00001", ts: "2.2", thread_ts: "2.0" })), env, ctx());
    expect(turns[0]).toMatchObject({ runs: "draft", env: "stage", threadTs: "2.0", channelId: "D00001" });
    await worker.fetch(await signed("/slack/events", event({ type: "app_mention", user: "U1", text: "<@UBOT1> hi", channel: "C99999", ts: "3.3" })), env, ctx());
    await worker.fetch(await signed("/slack/events", event({ type: "message", channel_type: "im", bot_id: "B1", text: "loop", channel: "D00001", ts: "4.4" })), env, ctx());
    await worker.fetch(await signed("/slack/events", event({ type: "message", channel_type: "im", user: "UBOT1", text: "me", channel: "D00001", ts: "5.5" })), env, ctx());
    await worker.fetch(await signed("/slack/events", event({ type: "message", subtype: "message_changed", channel_type: "im", user: "U1", channel: "D00001", ts: "6.6" })), env, ctx());
    expect(turns).toHaveLength(1);
  });

  it("acks a retry without answering it again", async () => {
    const { env, turns } = await setup();
    const r = await worker.fetch(await signed("/slack/events", event({ type: "app_mention", user: "U1", text: "x", channel: "C00001", ts: "7.7" }), SHARED_SECRET, { "x-slack-retry-num": "1" }), env, ctx());
    expect(r.headers.get("x-slack-no-retry")).toBe("1");
    expect(turns).toHaveLength(0);
  });

  it("verifies a BYO app with its own secret and routes to its bot", async () => {
    const { env, repo, vault, turns } = await setup();
    const tok = await vault.put(ORG, "slack_bot_token", "xoxb-byo");
    const sec = await vault.put(ORG, "slack_signing_secret", BYO_SECRET);
    await repo.upsertInstallation({ apiAppId: "ABYO0001", teamId: "T00001", orgId: ORG, enterpriseId: null, teamName: "Acme", mode: "byo", projectId: PRJ, botUserId: "UBYO", botTokenSecretId: tok, signingSecretId: sec, scopes: "" });
    const body = event({ type: "app_mention", user: "U1", text: "<@UBYO> hi", channel: "C55555", ts: "8.8" }, "ABYO0001");
    expect((await worker.fetch(await signed("/slack/events", body, SHARED_SECRET), env, ctx())).status).toBe(401);
    expect((await worker.fetch(await signed("/slack/events", body, BYO_SECRET), env, ctx())).status).toBe(200);
    expect(turns[0]).toMatchObject({ projectId: PRJ, apiAppId: "ABYO0001", botUserId: "UBYO" });
  });

  it("wipes the installation's token on app_uninstalled", async () => {
    const { env, repo } = await setup();
    const c = ctx();
    await worker.fetch(await signed("/slack/events", event({ type: "app_uninstalled" })), env, c);
    await Promise.all(c.pending);
    const inst = await repo.getInstallation("ASHARED1", "T00001");
    expect(inst).toMatchObject({ status: "revoked", botTokenSecretId: null });
  });

  it("starts a thread for /agent <bot> <question>", async () => {
    const { env, turns } = await setup();
    const fetchSpy = jest.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ ok: true, ts: "9.9" }));
    try {
      const form = new URLSearchParams({ api_app_id: "ASHARED1", team_id: "T00001", channel_id: "C00001", user_id: "U1", text: "ops what is the status?" }).toString();
      const c = ctx();
      const r = await worker.fetch(await signed("/slack/commands", form, SHARED_SECRET, {}, "application/x-www-form-urlencoded"), env, c);
      expect(((await r.json()) as any).text).toContain("On it");
      await Promise.all(c.pending);
      expect(turns[0]).toMatchObject({ projectId: PRJ, threadTs: "9.9", text: "what is the status?" });
      const unknown = new URLSearchParams({ api_app_id: "ASHARED1", team_id: "T00001", channel_id: "C00001", user_id: "U1", text: "nope hi" }).toString();
      const r2 = await worker.fetch(await signed("/slack/commands", unknown, SHARED_SECRET, {}, "application/x-www-form-urlencoded"), env, ctx());
      expect(((await r2.json()) as any).text).toContain('No bot called "nope"');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  describe("approvals in Slack (AD-8)", () => {
    const press = (thread: string, approved: boolean, user = "U1", team = "T00001") =>
      new URLSearchParams({
        payload: JSON.stringify({
          type: "block_actions",
          api_app_id: "ASHARED1",
          team: { id: team },
          user: { id: user },
          actions: [{ action_id: approved ? "agentdesk_approval" : "agentdesk_approval_deny", value: JSON.stringify({ t: thread, a: "apr_1", ok: approved }) }],
        }),
      }).toString();

    it("forwards a verified Approve to the thread's agent and acks at once", async () => {
      const { env, turns } = await setup();
      const thread = `${ORG}:${PRJ}:T00001:C00001:1.1`;
      const c = ctx();
      const r = await worker.fetch(await signed("/slack/interactivity", press(thread, true), SHARED_SECRET, {}, "application/x-www-form-urlencoded"), env, c);
      expect(r.status).toBe(200);
      await Promise.all(c.pending);
      expect(turns).toEqual([{ thread, approvalId: "apr_1", approved: true, slackUserId: "U1" }]);
    });

    it("forwards a Deny too", async () => {
      const { env, turns } = await setup();
      const c = ctx();
      await worker.fetch(await signed("/slack/interactivity", press(`${ORG}:${PRJ}:T00001:C00001:1.1`, false), SHARED_SECRET, {}, "application/x-www-form-urlencoded"), env, c);
      await Promise.all(c.pending);
      expect(turns[0]).toMatchObject({ approved: false });
    });

    it("refuses a button whose thread belongs to another org or workspace, and a forged one", async () => {
      const { env, turns } = await setup();
      const other = await worker.fetch(await signed("/slack/interactivity", press(`${OTHER}:${PRJ}:T00001:C00001:1.1`, true), SHARED_SECRET, {}, "application/x-www-form-urlencoded"), env, ctx());
      expect(other.status).toBe(403);
      const team = await worker.fetch(await signed("/slack/interactivity", press(`${ORG}:${PRJ}:T99999:C00001:1.1`, true), SHARED_SECRET, {}, "application/x-www-form-urlencoded"), env, ctx());
      expect(team.status).toBe(403);
      const forged = await worker.fetch(await signed("/slack/interactivity", press(`${ORG}:${PRJ}:T00001:C00001:1.1`, true), "wrong", {}, "application/x-www-form-urlencoded"), env, ctx());
      expect(forged.status).toBe(401);
      expect(turns).toHaveLength(0);
    });
  });

  describe("an agent's own Slack app (AD-17)", () => {
    const AGENT = `prj_${hex(PRJ)}`;
    const appBase = `/v1/organizations/org_${hex(ORG)}/agents/${AGENT}/slack/app`;
    const admin = (method: string, path: string, body?: unknown) =>
      new Request(`https://gw.test${path}`, {
        method,
        headers: { "x-actor-subject-id": "usr_00000000000040008000000000000009", "x-actor-subject-type": "user", "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    const APP_SECRET = "agent-app-signing-secret-0123456789";
    function slackFake() {
      const calls: { method: string; auth: string | null; body: string }[] = [];
      const spy = jest.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const method = String(input).replace("https://slack.test/api/", "");
        calls.push({ method, auth: new Headers(init?.headers).get("authorization"), body: String(init?.body ?? "") });
        if (method === "apps.manifest.create") {
          return Response.json({ ok: true, app_id: "AAGENT01", credentials: { client_id: "111.222", client_secret: "client-secret-abcdef123456", signing_secret: APP_SECRET, verification_token: "v" }, oauth_authorize_url: "https://slack.com/oauth/v2/authorize?client_id=111.222" });
        }
        if (method === "oauth.v2.access") {
          return Response.json({ ok: true, app_id: "AAGENT01", access_token: "xoxb-agent-token", bot_user_id: "UAGENT", scope: "chat:write", team: { id: "T00001", name: "Acme" }, enterprise: null });
        }
        return Response.json({ ok: false, error: "unknown_method" });
      });
      return { calls, spy };
    }

    it("generates the agent's manifest with request URLs scoped to it, and Slack's prefilled link", async () => {
      const { env } = await setup();
      const r = (await (await worker.fetch(admin("GET", appBase), env, ctx())).json()) as any;
      expect(r.data.app).toBeNull();
      const m = r.data.manifest;
      expect(m.display_information.name).toBe("Ops bot");
      expect(m.settings.event_subscriptions.request_url).toBe(`https://gw.test/slack/apps/${AGENT}/events`);
      expect(m.settings.interactivity.request_url).toBe(`https://gw.test/slack/apps/${AGENT}/interactivity`);
      expect(m.oauth_config.redirect_urls).toEqual([`https://gw.test/slack/apps/${AGENT}/oauth/callback`]);
      expect(m.oauth_config.scopes.bot).not.toContain("commands");
      expect(r.data.createUrl.startsWith("https://api.slack.com/apps?new_app=1&manifest_json=")).toBe(true);
      expect(JSON.parse(decodeURIComponent(r.data.createUrl.split("manifest_json=")[1]))).toEqual(m);
    });

    it("creates the app with a config token used once, installs it with the app's own OAuth, and routes its events to the agent", async () => {
      const { env, db, turns } = await setup();
      const slack = slackFake();
      try {
        const bad = await worker.fetch(admin("POST", appBase, { configToken: "nope" }), env, ctx());
        expect(bad.status).toBe(422);
        const r = await worker.fetch(admin("POST", appBase, { configToken: "xoxe.xoxp-1-config-token", returnTo: "https://console.test/x" }), env, ctx());
        expect(r.status).toBe(201);
        const body = (await r.json()) as any;
        const create = slack.calls.find((c) => c.method === "apps.manifest.create")!;
        expect(create.auth).toBe("Bearer xoxe.xoxp-1-config-token");
        expect(JSON.parse(new URLSearchParams(create.body).get("manifest")!).display_information.name).toBe("Ops bot");
        // The configuration token is never stored, nor the app's secrets in the clear.
        const dump = JSON.stringify(db.prepare("SELECT * FROM slack_agent_apps").all()) + JSON.stringify(db.prepare("SELECT * FROM vault_secrets").all());
        expect(dump).not.toContain("xoxe.xoxp-1-config-token");
        expect(dump).not.toContain(APP_SECRET);
        expect(body.data.app).toMatchObject({ apiAppId: "AAGENT01", createdVia: "config_token", installs: [] });
        const install = new URL(body.data.installUrl);
        expect(install.searchParams.get("client_id")).toBe("111.222");
        expect(install.searchParams.get("redirect_uri")).toBe(`https://gw.test/slack/apps/${AGENT}/oauth/callback`);
        expect((await worker.fetch(admin("POST", appBase, { configToken: "xoxe.xoxp-1-again" }), env, ctx())).status).toBe(409);

        // Before any install, Slack's url_verification is checked with the app's own secret.
        const challenge = JSON.stringify({ type: "url_verification", api_app_id: "AAGENT01", challenge: "c-123" });
        expect(await (await worker.fetch(await signed(`/slack/apps/${AGENT}/events`, challenge, APP_SECRET), env, ctx())).text()).toBe("c-123");

        // Slack sends the admin back: the app's own client exchanges the code.
        const state = install.searchParams.get("state")!;
        const cb = await worker.fetch(new Request(`https://gw.test/slack/apps/${AGENT}/oauth/callback?code=code-1&state=${encodeURIComponent(state)}`), env, ctx());
        expect(cb.status).toBe(302);
        expect(cb.headers.get("location")).toBe("https://console.test/x");
        const access = slack.calls.find((c) => c.method === "oauth.v2.access")!;
        expect(access.auth).toBe(`Basic ${btoa("111.222:client-secret-abcdef123456")}`);
        // The same state on another agent's path is refused.
        const other = await worker.fetch(new Request(`https://gw.test/slack/apps/prj_${hex(OTHER)}/oauth/callback?code=code-1&state=${encodeURIComponent(state)}`), env, ctx());
        expect(other.status).toBe(400);

        // Its events verify with its own secret and reach this agent — a DM needs no binding.
        const dm = event({ type: "message", channel_type: "im", user: "U7", text: "hello", channel: "D77777", ts: "11.1" }, "AAGENT01");
        expect((await worker.fetch(await signed(`/slack/apps/${AGENT}/events`, dm, SHARED_SECRET), env, ctx())).status).toBe(401);
        expect((await worker.fetch(await signed(`/slack/apps/${AGENT}/events`, dm, APP_SECRET), env, ctx())).status).toBe(200);
        expect(turns[0]).toMatchObject({ projectId: PRJ, apiAppId: "AAGENT01", botUserId: "UAGENT", channelId: "D77777" });

        const listed = (await (await worker.fetch(admin("GET", appBase), env, ctx())).json()) as any;
        expect(listed.data.app.installs).toHaveLength(1);

        // Removing it revokes the install: its events stop reaching the agent.
        expect((await worker.fetch(admin("DELETE", appBase), env, ctx())).status).toBe(200);
        const after = await worker.fetch(await signed(`/slack/apps/${AGENT}/events`, event({ type: "message", channel_type: "im", user: "U7", text: "again", channel: "D77777", ts: "12.1" }, "AAGENT01"), APP_SECRET), env, ctx());
        expect(after.status).not.toBe(200);
        expect(turns).toHaveLength(1);
      } finally {
        slack.spy.mockRestore();
      }
    });

    it("registers an app created from the prefilled link, validating its credentials", async () => {
      const { env } = await setup();
      const bad = await worker.fetch(admin("POST", `${appBase}/register`, { apiAppId: "x", clientId: "y", clientSecret: "z", signingSecret: "w" }), env, ctx());
      expect(bad.status).toBe(422);
      const r = await worker.fetch(admin("POST", `${appBase}/register`, { apiAppId: "AHAND001", clientId: "333.444", clientSecret: "client-secret-0123456789", signingSecret: "signing-secret-0123456789" }), env, ctx());
      expect(r.status).toBe(201);
      expect(((await r.json()) as any).data.app).toMatchObject({ apiAppId: "AHAND001", createdVia: "manual" });
      const url = (await (await worker.fetch(admin("POST", `${appBase}/install-url`), env, ctx())).json()) as any;
      expect(new URL(url.data.installUrl).searchParams.get("client_id")).toBe("333.444");
    });
  });

  describe("plans (AD-19)", () => {
    const billing = (limits: { runs?: number | null; tokens?: number | null } | "down") => ({
      fetch: jest.fn(async (_u: string, init?: RequestInit) => {
        if (limits === "down") throw new Error("billing down");
        const key = JSON.parse(String(init?.body)).entitlementKey as string;
        expect(new Headers(init?.headers).get("x-internal-caller")).toBe("slack-gateway-worker");
        const value = key === "limit.agent_runs_monthly" ? limits.runs : limits.tokens;
        return Response.json({ data: { allowed: true, limitValue: value ?? null, valueType: "quantity", source: "plan" } });
      }),
    }) as unknown as Fetcher;
    const runs = (db: DatabaseSync, n: number, model = "workers-ai:@cf/x", tokens = 10) => {
      for (let i = 0; i < n; i++) db.prepare("INSERT INTO agent_runs (org_id, project_id, model, tokens_in, tokens_out) VALUES (?, ?, ?, ?, 0)").run(ORG, PRJ, model, tokens);
    };
    const mention = (ts: string, user = "U1") => event({ type: "app_mention", user, text: "<@UBOT1> hi", channel: "C00001", ts });
    beforeEach(() => clearQuotaCache());

    it("runs turns under the plan's monthly runs", async () => {
      const { env, db, turns } = await setup();
      env.BILLING_WORKER = billing({ runs: 3, tokens: null });
      runs(db, 2);
      await worker.fetch(await signed("/slack/events", mention("20.1")), env, ctx());
      expect(turns).toHaveLength(1);
    });

    it("past the monthly runs: no run, and one ephemeral notice per person per month", async () => {
      const { env, db, turns } = await setup();
      env.BILLING_WORKER = billing({ runs: 2, tokens: null });
      runs(db, 2);
      const posted: any[] = [];
      const spy = jest.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        posted.push({ url: String(input), body: JSON.parse(String(init?.body)) });
        return Response.json({ ok: true });
      });
      try {
        for (const ts of ["21.1", "21.2"]) {
          const c = ctx();
          expect((await worker.fetch(await signed("/slack/events", mention(ts)), env, c)).status).toBe(200);
          await Promise.all(c.pending);
        }
        const c2 = ctx();
        await worker.fetch(await signed("/slack/events", mention("21.3", "U2")), env, c2);
        await Promise.all(c2.pending);
        expect(turns).toHaveLength(0);
        expect(posted.map((p) => [p.url, p.body.user])).toEqual([
          ["https://slack.test/api/chat.postEphemeral", "U1"],
          ["https://slack.test/api/chat.postEphemeral", "U2"],
        ]);
        expect(posted[0].body).toMatchObject({ channel: "C00001", thread_ts: "21.1" });
        expect(posted[0].body.text).toContain("2 agent runs");
        // The slash command says so in its own ephemeral reply.
        const form = new URLSearchParams({ api_app_id: "ASHARED1", team_id: "T00001", channel_id: "C00001", user_id: "U1", text: "ops status?" }).toString();
        const r = await worker.fetch(await signed("/slack/commands", form, SHARED_SECRET, {}, "application/x-www-form-urlencoded"), env, ctx());
        expect(((await r.json()) as any).text).toContain("used up");
      } finally {
        spy.mockRestore();
      }
    });

    it("counts only Workers AI tokens against the token budget", async () => {
      const { env, db, turns } = await setup();
      env.BILLING_WORKER = billing({ runs: null, tokens: 100 });
      runs(db, 5, "openai:gpt-x", 1000); // BYOK: the customer's own bill
      await worker.fetch(await signed("/slack/events", mention("22.1")), env, ctx());
      expect(turns).toHaveLength(1);
      runs(db, 1, "workers-ai:@cf/x", 100);
      clearQuotaCache();
      const spy = jest.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ ok: true }));
      try {
        const c = ctx();
        await worker.fetch(await signed("/slack/events", mention("22.2")), env, c);
        await Promise.all(c.pending);
      } finally {
        spy.mockRestore();
      }
      expect(turns).toHaveLength(1);
    });

    it("does not silence agents when billing is unreachable", async () => {
      const { env, db, turns } = await setup();
      env.BILLING_WORKER = billing("down");
      runs(db, 50);
      await worker.fetch(await signed("/slack/events", mention("23.1")), env, ctx());
      expect(turns).toHaveLength(1);
    });
  });

  describe("authenticated routes", () => {
    const authed = (method: string, path: string, body?: unknown) =>
      new Request(`https://gw.internal${path}`, {
        method,
        headers: { "x-actor-subject-id": "usr_00000000000040008000000000000009", "x-actor-subject-type": "user", "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    const org = `/v1/organizations/org_${hex(ORG)}`;

    it("lists installations without tokens and builds an install URL with signed state", async () => {
      const { env } = await setup();
      const list = (await (await worker.fetch(authed("GET", `${org}/slack/installations`), env, ctx())).json()) as any;
      expect(list.data[0]).toMatchObject({ teamId: "T00001", mode: "shared", status: "active" });
      expect(JSON.stringify(list)).not.toContain("xoxb");
      const r = (await (await worker.fetch(authed("POST", `${org}/slack/install-url`, {}), env, ctx())).json()) as any;
      const url = new URL(r.data.url);
      expect(url.host).toBe("slack.com");
      expect(url.searchParams.get("scope")).toContain("chat:write.customize");
      expect(url.searchParams.get("redirect_uri")).toBe("https://gw.test/slack/oauth/callback");
      expect((await verifyState("state-secret", url.searchParams.get("state")!))!.orgId).toBe(ORG);
    });

    it("registers a BYO app's installation, encrypted, and refuses another org's app", async () => {
      const { env, repo, db } = await setup();
      const r = await worker.fetch(authed("POST", `${org}/slack/installations`, { apiAppId: "ABYO0002", teamId: "T00001", botToken: "xoxb-abc", signingSecret: "s3", projectId: `prj_${hex(PRJ)}` }), env, ctx());
      expect(r.status).toBe(201);
      const inst = await repo.getInstallation("ABYO0002", "T00001");
      expect(inst).toMatchObject({ mode: "byo", projectId: PRJ });
      const raw = db.prepare("SELECT ciphertext FROM vault_secrets").all() as { ciphertext: string }[];
      expect(raw.some((x) => x.ciphertext.includes("xoxb-abc"))).toBe(false);
      await repo.upsertInstallation({ ...inst!, apiAppId: "AOTHER01", orgId: OTHER });
      const taken = await worker.fetch(authed("POST", `${org}/slack/installations`, { apiAppId: "AOTHER01", teamId: "T00001", botToken: "xoxb-x" }), env, ctx());
      expect(taken.status).toBe(409);
    });

    it("replaces a bot's bindings, refusing unconnected workspaces and taken channels", async () => {
      const { env } = await setup();
      const path = `${org}/projects/prj_${hex(PRJ)}/slack/bindings`;
      let r = await worker.fetch(authed("PUT", path, { bindings: [{ teamId: "T99999", channelId: "C00002", trigger: "mention" }] }), env, ctx());
      expect(r.status).toBe(422);
      r = await worker.fetch(authed("PUT", path, { bindings: [{ teamId: "T00001", channelId: "C00002", trigger: "mention", env: "stage" }] }), env, ctx());
      expect(r.status).toBe(200);
      const got = (await (await worker.fetch(authed("GET", path), env, ctx())).json()) as any;
      // The old `env: "stage"` input still means "runs the draft" (AD-14).
      expect(got.data).toEqual([{ teamId: "T00001", channelId: "C00002", runs: "draft", trigger: "mention", commandSlug: null }]);
      r = await worker.fetch(authed("PUT", path, { bindings: [{ teamId: "T00001", channelId: "C00002", trigger: "mention", runs: "published" }] }), env, ctx());
      expect(((await r.json()) as any).data[0].runs).toBe("published");
      r = await worker.fetch(authed("PUT", path, { bindings: [{ teamId: "T00001", channelId: "C00002", trigger: "mention", runs: "stage" }] }), env, ctx());
      expect(r.status).toBe(422);
    });
  });

  it("signs and verifies OAuth state, refusing tampering", async () => {
    const s = await signState("k", { orgId: ORG, actor: "usr_1", returnTo: null });
    expect((await verifyState("k", s))!.orgId).toBe(ORG);
    expect(await verifyState("other", s)).toBeNull();
    expect(await verifyState("k", s.replace(/^./, "x"))).toBeNull();
  });

  it("serves the shared app's manifest", async () => {
    const { env } = await setup();
    const m = (await (await worker.fetch(new Request("https://gw.test/slack/manifest.json"), env, ctx())).json()) as any;
    expect(m.settings.event_subscriptions.request_url).toBe("https://gw.test/slack/events");
    expect(m.oauth_config.scopes.bot).toContain("app_mentions:read");
  });
});
