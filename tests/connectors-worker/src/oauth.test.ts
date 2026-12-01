import { jest } from "@jest/globals";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import worker, { McpSession } from "@connectors-worker/index";
import type { Env } from "@connectors-worker/env";
import { createAgentsRepository } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { d1Over, migratedDatabase } from "./sqlite-d1";

// agentdesk AD-9: OAuth 2.1 connectors — discovery, dynamic client
// registration, PKCE, the public callback, refresh, and per-Slack-user tokens
// — against a fake authorization server and a fake MCP server that both
// enforce what the spec says.

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const PRJ = "cccccccc-0000-4000-8000-000000000003";
const hex = (u: string) => u.replace(/-/g, "");
const KEK = Buffer.from(new Uint8Array(32).fill(4)).toString("base64");
const MCP_URL = "https://mcp.example.com/mcp";
const AS = "https://auth.example.com";
const EDGE = "https://agentdesk-api-edge-stage.openproduct.workers.dev";
const CONSOLE = "https://agentdesk-web-console-next-stage.openproduct.workers.dev";
const REDIRECT = `${EDGE}/v1/connectors/oauth/callback`;
const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** A fake OAuth authorization server + an MCP server that accepts only its tokens. */
function fakeProvider(opts: { s256?: boolean; registration?: boolean; expiresIn?: number } = {}) {
  const codes = new Map<string, { challenge: string; resource: string; user: string }>();
  const tokens = new Map<string, string>(); // access token → user
  const refreshTokens = new Map<string, string>();
  const log: { path: string; body?: Record<string, string> }[] = [];
  let n = 0;
  const issue = (user: string) => {
    n++;
    const access = `at-${user}-${n}`;
    const refreshToken = `rt-${user}-${n}`;
    tokens.set(access, user);
    refreshTokens.set(refreshToken, user);
    return { access_token: access, refresh_token: refreshToken, token_type: "Bearer", ...(opts.expiresIn !== undefined ? { expires_in: opts.expiresIn } : {}) };
  };
  /** What the person's browser does at the authorize URL: approve as `user`. */
  const approve = (authorizeUrl: string, user: string) => {
    const u = new URL(authorizeUrl);
    const code = `code-${user}-${++n}`;
    codes.set(code, { challenge: u.searchParams.get("code_challenge")!, resource: u.searchParams.get("resource")!, user });
    return `${REDIRECT}?code=${code}&state=${u.searchParams.get("state")}`;
  };
  const handler = async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const form = init?.body && String(init.body).includes("=") && !String(init.body).startsWith("{") ? Object.fromEntries(new URLSearchParams(String(init.body))) : undefined;
    log.push({ path: url.pathname, ...(form ? { body: form } : {}) });
    if (url.href === `https://mcp.example.com/.well-known/oauth-protected-resource/mcp`) {
      return Response.json({ resource: MCP_URL, authorization_servers: [AS], scopes_supported: ["docs.read"] });
    }
    if (url.href === `${AS}/.well-known/oauth-authorization-server`) {
      return Response.json({
        issuer: AS,
        authorization_endpoint: `${AS}/authorize`,
        token_endpoint: `${AS}/token`,
        ...(opts.registration === false ? {} : { registration_endpoint: `${AS}/register` }),
        code_challenge_methods_supported: opts.s256 === false ? ["plain"] : ["S256"],
      });
    }
    if (url.href === `${AS}/register`) {
      const body = JSON.parse(String(init?.body));
      expect(body.redirect_uris).toEqual([REDIRECT]);
      expect(body.token_endpoint_auth_method).toBe("none");
      return Response.json({ client_id: "client-agentdesk" }, { status: 201 });
    }
    if (url.href === `${AS}/token`) {
      expect(form!.client_id).toBe("client-agentdesk");
      expect(form!.resource).toBe(MCP_URL);
      if (form!.grant_type === "authorization_code") {
        const c = codes.get(form!.code!);
        codes.delete(form!.code!);
        if (!c || form!.redirect_uri !== REDIRECT) return Response.json({ error: "invalid_grant" }, { status: 400 });
        const challenge = b64url(createHash("sha256").update(form!.code_verifier!).digest());
        if (challenge !== c.challenge) return Response.json({ error: "invalid_grant", error_description: "PKCE" }, { status: 400 });
        return Response.json(issue(c.user));
      }
      if (form!.grant_type === "refresh_token") {
        const user = refreshTokens.get(form!.refresh_token!);
        if (!user) return Response.json({ error: "invalid_grant" }, { status: 400 });
        return Response.json(issue(user));
      }
      return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
    }
    if (url.href === MCP_URL) {
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      const user = tokens.get(auth.replace(/^Bearer /, ""));
      if (!user) return new Response("unauthorized", { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"` } });
      const msg = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: any };
      if (msg.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (msg.method === "initialize") return Response.json({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }, { headers: { "mcp-session-id": `s-${user}` } });
      if (msg.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "whoami", description: "Who am I", inputSchema: { type: "object", properties: {} } }] } });
      if (msg.method === "tools/call") return Response.json({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `you are ${user}` }] } });
    }
    return new Response("not found", { status: 404 });
  };
  return { handler, approve, log, tokens };
}

function setup() {
  const db: DatabaseSync = migratedDatabase();
  db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(PRJ, ORG, "Ops bot", "ops", "ops");
  const repo = createAgentsRepository(createSqlExecutor(d1Over(db) as never));
  const policy = { fetch: jest.fn(async () => Response.json({ data: { allow: true } })) } as unknown as Fetcher;
  const membership = { fetch: jest.fn(async () => Response.json({ data: { memberships: [] } })) } as unknown as Fetcher;
  const env: Env = {
    ENVIRONMENT: "stage",
    PLATFORM_DB: d1Over(db) as unknown as D1Database,
    POLICY_WORKER: policy,
    MEMBERSHIP_WORKER: membership,
    VAULT_KEK_V1: KEK,
    OAUTH_REDIRECT_BASE_URL: EDGE,
    OAUTH_ALLOWED_CONSOLE_ORIGINS: CONSOLE,
  };
  // One McpSession per name, as Durable Objects are.
  const sessions = new Map<string, McpSession>();
  env.MCP_SESSION = {
    idFromName: (n: string) => n,
    get: (name: string) => {
      if (!sessions.has(name)) sessions.set(name, new McpSession({} as never, env));
      return { fetch: (_u: string, init?: RequestInit) => sessions.get(name)!.fetch(new Request("https://mcp-session/call", init)) };
    },
  } as unknown as DurableObjectNamespace;
  return { db, repo, env, sessions };
}

const authed = (method: string, path: string, body?: unknown) =>
  new Request(`https://connectors.internal${path}`, {
    method,
    headers: { "x-actor-subject-id": "usr_00000000000040008000000000000009", "x-actor-subject-type": "user", "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
const base = `/v1/organizations/org_${hex(ORG)}/connectors`;
const callback = (env: Env, url: string) => worker.fetch(new Request(url.replace(EDGE, "https://connectors.internal")), env);
const call = (env: Env, serverId: string, slackUserId?: string) =>
  worker.fetch(new Request("https://connectors.internal/internal/call", { method: "POST", body: JSON.stringify({ orgId: ORG, projectId: PRJ, serverId, tool: "whoami", arguments: {}, ...(slackUserId ? { slackUserId } : {}) }) }), env);

describe("OAuth connectors (AD-9)", () => {
  let spy: ReturnType<typeof jest.spyOn>;
  afterEach(() => spy?.mockRestore());

  it("discovers, registers, and hands back a PKCE authorize URL with the resource", async () => {
    const { env } = setup();
    const p = fakeProvider();
    spy = jest.spyOn(globalThis, "fetch").mockImplementation(p.handler as never);
    const r = await worker.fetch(authed("POST", base, { name: "docs", url: MCP_URL, authType: "oauth", returnTo: `${CONSOLE}/orgs/acme/connections` }), env);
    expect(r.status).toBe(201);
    const body = (await r.json()) as any;
    expect(body.data).toMatchObject({ name: "docs", authType: "oauth", authorized: false, status: "error", lastError: "Waiting for authorization" });
    const u = new URL(body.data.authorizeUrl);
    expect(u.origin + u.pathname).toBe(`${AS}/authorize`);
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ response_type: "code", client_id: "client-agentdesk", redirect_uri: REDIRECT, code_challenge_method: "S256", resource: MCP_URL, scope: "docs.read" });
    expect(u.searchParams.get("state")!.length).toBeGreaterThan(30);
    expect(u.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("completes on the callback: exchanges the code with its verifier, syncs tools, returns to the console; a state works once", async () => {
    const { env, repo } = setup();
    const p = fakeProvider();
    spy = jest.spyOn(globalThis, "fetch").mockImplementation(p.handler as never);
    const created = ((await (await worker.fetch(authed("POST", base, { name: "docs", url: MCP_URL, authType: "oauth", returnTo: `${CONSOLE}/orgs/acme/connections` }), env)).json()) as any).data;
    const back = p.approve(created.authorizeUrl, "org-admin");
    const r = await callback(env, back);
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe(`${CONSOLE}/orgs/acme/connections`);
    const server = (await repo.listServers(ORG))[0]!;
    expect(server).toMatchObject({ status: "active", lastError: null });
    expect(server.tools.map((t) => t.name)).toEqual(["whoami"]);
    // The same state again is refused.
    const again = await callback(env, back);
    expect(again.status).toBe(400);
    expect(await again.text()).toContain("expired");
    // And a granted call acts as the org's authorization.
    await repo.replaceGrants(ORG, PRJ, [{ serverId: server.id, toolName: "*", mode: "allow" }], null);
    const out = (await (await call(env, server.id)).json()) as any;
    expect(out.data.content[0].text).toBe("you are org-admin");
  });

  it("refuses a code whose PKCE verifier does not match, and never redirects off the console origins", async () => {
    const { env } = setup();
    const p = fakeProvider();
    spy = jest.spyOn(globalThis, "fetch").mockImplementation(p.handler as never);
    const created = ((await (await worker.fetch(authed("POST", base, { name: "docs", url: MCP_URL, authType: "oauth", returnTo: "https://evil.example.com/x" }), env)).json()) as any).data;
    // Tamper with the challenge the provider stored: the verifier no longer matches.
    const tampered = created.authorizeUrl.replace(/code_challenge=[^&]+/, "code_challenge=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    const bad = await callback(env, p.approve(tampered, "x"));
    expect(bad.status).toBe(400);
    // A fresh authorization, approved properly, ends on a page — not the foreign URL.
    const fresh = ((await (await worker.fetch(authed("POST", `${base}/${created.id}/authorize`, { returnTo: "https://evil.example.com/x" }), env)).json()) as any).data;
    const ok = await callback(env, p.approve(fresh.authorizeUrl, "x"));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("location")).toBeNull();
    expect(await ok.text()).toContain("connected");
  });

  it("refreshes a stale token and drops the old secret", async () => {
    const { env, repo, db } = setup();
    const p = fakeProvider({ expiresIn: 30 }); // within the 60 s margin: stale at once
    spy = jest.spyOn(globalThis, "fetch").mockImplementation(p.handler as never);
    const created = ((await (await worker.fetch(authed("POST", base, { name: "docs", url: MCP_URL, authType: "oauth" }), env)).json()) as any).data;
    await callback(env, p.approve(created.authorizeUrl, "admin"));
    const before = (await repo.listServers(ORG))[0]!.secretId;
    const r = await worker.fetch(authed("POST", `${base}/${created.id}/sync`), env);
    expect(r.status).toBe(200);
    expect(p.log.some((l) => l.body?.grant_type === "refresh_token")).toBe(true);
    const after = (await repo.listServers(ORG))[0]!.secretId;
    expect(after).not.toBe(before);
    expect(db.prepare("SELECT COUNT(*) AS n FROM vault_secrets WHERE id = ?").get(before!)).toMatchObject({ n: 0 });
  });

  it("acts as each Slack user: asks the person to connect, then uses only their token", async () => {
    const { env, repo } = setup();
    const p = fakeProvider();
    spy = jest.spyOn(globalThis, "fetch").mockImplementation(p.handler as never);
    const created = ((await (await worker.fetch(authed("POST", base, { name: "gh", url: MCP_URL, authType: "user-oauth" }), env)).json()) as any).data;
    await callback(env, p.approve(created.authorizeUrl, "admin")); // the admin's, for discovery
    const server = (await repo.listServers(ORG))[0]!;
    expect(server.tools.map((t) => t.name)).toEqual(["whoami"]);
    await repo.replaceGrants(ORG, PRJ, [{ serverId: server.id, toolName: "*", mode: "allow" }], null);

    // Without a Slack user (the playground) it cannot act as anyone.
    expect((await call(env, server.id)).status).toBe(409);
    // Alice has not connected: a private link comes back, nothing is called as the admin.
    const first = await call(env, server.id, "UALICE");
    expect(first.status).toBe(409);
    const need = (await first.json()) as any;
    expect(need.error.code).toBe("user_auth_required");
    const page = await callback(env, p.approve(need.error.authorizeUrl, "alice"));
    expect(await page.text()).toContain("Go back to Slack");
    expect(await repo.getUserToken(ORG, server.id, "UALICE")).toBeTruthy();

    const asAlice = (await (await call(env, server.id, "UALICE")).json()) as any;
    expect(asAlice.data.content[0].text).toBe("you are alice");
    // Bob is still asked to connect his own account.
    expect((await call(env, server.id, "UBOB")).status).toBe(409);
    // Removing the connector removes every person's token.
    await worker.fetch(authed("DELETE", `${base}/${created.id}`), env);
    expect(await repo.getUserToken(ORG, server.id, "UALICE")).toBeNull();
  });

  it("refuses servers it cannot authorize safely", async () => {
    const { env } = setup();
    spy = jest.spyOn(globalThis, "fetch").mockImplementation(fakeProvider({ s256: false }).handler as never);
    const noPkce = await worker.fetch(authed("POST", base, { name: "a1", url: MCP_URL, authType: "oauth" }), env);
    expect(noPkce.status).toBe(422);
    expect(((await noPkce.json()) as any).error.message).toContain("S256");
    spy.mockRestore();
    spy = jest.spyOn(globalThis, "fetch").mockImplementation(fakeProvider({ registration: false }).handler as never);
    const noDcr = await worker.fetch(authed("POST", base, { name: "a2", url: MCP_URL, authType: "oauth" }), env);
    expect(noDcr.status).toBe(422);
    const { OAUTH_REDIRECT_BASE_URL: _unused, ...rest } = env;
    const unconfigured: Env = rest;
    expect((await worker.fetch(authed("POST", base, { name: "a3", url: MCP_URL, authType: "oauth" }), unconfigured)).status).toBe(503);
  });
});
