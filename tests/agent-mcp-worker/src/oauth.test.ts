import { jest } from "@jest/globals";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import worker from "@agent-mcp-worker/index";
import type { Env } from "@agent-mcp-worker/env";
import { d1Over, migratedDatabase } from "./sqlite-d1";

// agentdesk AD-21: OAuth 2.1 for MCP clients — discovery, dynamic
// registration, PKCE, consent with agent picking, rotating refresh tokens,
// and revocation ending every token.

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const OPS = "cccccccc-0000-4000-8000-000000000003";
const DOCS = "dddddddd-0000-4000-8000-000000000004";
const PERSON = "eeeeeeee-0000-4000-8000-000000000005";
const hex = (u: string) => u.replace(/-/g, "");
const HOST = "mcp.test";
const CONSOLE = "https://console.test";
const REDIRECT = "http://127.0.0.1:33418/callback";
const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function setup() {
  const db: DatabaseSync = migratedDatabase();
  const ins = db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)");
  ins.run(OPS, ORG, "Ops bot", "ops", "ops");
  ins.run(DOCS, ORG, "Docs bot", "docs", "docs");
  // The person can act as Ops; Docs is view-only for them.
  const viewOnly = new Set([DOCS]);
  // SR-4: whether the person is an org admin (may grant "create without asking").
  const admin = { yes: true };
  const membership = { fetch: jest.fn(async () => Response.json({ data: { memberships: [] } })) } as unknown as Fetcher;
  const policy = {
    fetch: jest.fn(async (_u: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string; resource?: { projectId?: string } };
      if (body.action === "provider_key.manage") return Response.json({ data: { allow: admin.yes } });
      return Response.json({ data: { allow: !(body.action === "bot.config.write" && viewOnly.has(String(body.resource?.projectId))) } });
    }),
  } as unknown as Fetcher;
  const env: Env = { ENVIRONMENT: "stage", PUBLIC_HOST: HOST, CONSOLE_URL: CONSOLE, PLATFORM_DB: d1Over(db) as unknown as D1Database, MEMBERSHIP_WORKER: membership, POLICY_WORKER: policy };
  return { db, env, viewOnly, admin };
}

const get = (env: Env, path: string) => worker.fetch(new Request(`https://${HOST}${path}`), env);
const post = (env: Env, path: string, body: string, type = "application/x-www-form-urlencoded") => worker.fetch(new Request(`https://${HOST}${path}`, { method: "POST", headers: { "content-type": type }, body }), env);
const asPerson = (method: string, path: string, body?: unknown) =>
  new Request(`https://edge.internal${path}`, { method, headers: { "x-actor-subject-id": `usr_${hex(PERSON)}`, "x-actor-subject-type": "user", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
const consentPath = (id: string) => `/v1/organizations/org_${hex(ORG)}/mcp/authorize/${id}`;
const mcp = async (env: Env, token: string, method: string, params?: unknown) => {
  const r = await worker.fetch(new Request(`https://${HOST}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }) }), env);
  return { status: r.status, json: r.status === 200 ? ((await r.json()) as any) : null };
};

/** A client's whole dance up to the consent screen: register, authorize. */
async function startFlow(env: Env) {
  const reg = (await (await post(env, "/oauth/register", JSON.stringify({ client_name: "Claude Code", redirect_uris: [REDIRECT] }), "application/json")).json()) as any;
  const verifier = b64url(Buffer.from("v".repeat(40)));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, state: "st-1", code_challenge: challenge, code_challenge_method: "S256", resource: `https://${HOST}/mcp` });
  const auth = await get(env, `/oauth/authorize?${q}`);
  const requestId = new URL(auth.headers.get("location")!).searchParams.get("request")!;
  return { clientId: reg.client_id as string, verifier, auth, requestId };
}

describe("OAuth 2.1 for MCP clients (AD-21)", () => {
  it("publishes protected-resource and authorization-server metadata", async () => {
    const { env } = setup();
    const pr = (await (await get(env, "/.well-known/oauth-protected-resource")).json()) as any;
    expect(pr).toMatchObject({ resource: `https://${HOST}/mcp`, authorization_servers: [`https://${HOST}`] });
    const as = (await (await get(env, "/.well-known/oauth-authorization-server")).json()) as any;
    expect(as).toMatchObject({ issuer: `https://${HOST}`, registration_endpoint: `https://${HOST}/oauth/register`, code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });
  });

  it("registers public clients with https or loopback redirects only", async () => {
    const { env } = setup();
    expect((await post(env, "/oauth/register", JSON.stringify({ client_name: "x", redirect_uris: ["http://evil.example.com/cb"] }), "application/json")).status).toBe(400);
    expect((await post(env, "/oauth/register", JSON.stringify({ client_name: "x", redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_basic" }), "application/json")).status).toBe(400);
    const ok = await post(env, "/oauth/register", JSON.stringify({ client_name: "Claude Code", redirect_uris: [REDIRECT] }), "application/json");
    expect(ok.status).toBe(201);
    expect(((await ok.json()) as any).client_id).toMatch(/^mcpc_/);
  });

  it("sends the person to the console's consent page, and never to an unregistered redirect", async () => {
    const { env } = setup();
    const { clientId, auth } = await startFlow(env);
    expect(auth.status).toBe(302);
    expect(auth.headers.get("location")).toMatch(new RegExp(`^${CONSOLE}/mcp/authorize\\?request=`));
    const bad = await get(env, `/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: "https://evil.example.com/cb", code_challenge: "x".repeat(43), code_challenge_method: "S256" })}`);
    expect(bad.status).toBe(400);
    const plain = await get(env, `/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state: "s", code_challenge: "abc", code_challenge_method: "plain" })}`);
    expect(new URL(plain.headers.get("location")!).searchParams.get("error")).toBe("invalid_request");
  });

  it("lets the person pick agents they can act as, then exchanges the code with PKCE for tokens that act as only those agents", async () => {
    const { env } = setup();
    const { verifier, requestId } = await startFlow(env);
    const screen = ((await (await worker.fetch(asPerson("GET", consentPath(requestId)), env)).json()) as any).data;
    expect(screen.client).toEqual({ name: "Claude Code", redirectHost: "127.0.0.1:33418" });
    expect(screen.agents).toEqual(
      expect.arrayContaining([
        { id: `prj_${hex(OPS)}`, name: "Ops bot", canAct: true },
        { id: `prj_${hex(DOCS)}`, name: "Docs bot", canAct: false },
      ]),
    );
    // A view-only agent cannot be granted, even if asked for.
    const onlyDocs = await worker.fetch(asPerson("POST", consentPath(requestId), { approve: true, agents: [`prj_${hex(DOCS)}`] }), env);
    expect(onlyDocs.status).toBe(422);
    const { requestId: second, clientId } = await startFlow(env);
    const decided = ((await (await worker.fetch(asPerson("POST", consentPath(second), { approve: true, agents: [`prj_${hex(OPS)}`, `prj_${hex(DOCS)}`] }), env)).json()) as any).data;
    const back = new URL(decided.redirectTo);
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(back.searchParams.get("state")).toBe("st-1");
    const code = back.searchParams.get("code")!;

    const exchange = (v: string) => post(env, "/oauth/token", new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: v }).toString());
    const wrong = await exchange("w".repeat(43));
    expect(((await wrong.json()) as any).error).toBe("invalid_grant");
    // The wrong verifier burnt the code: codes are one-use.
    expect(((await (await exchange(verifier)).json()) as any).error).toBe("invalid_grant");

    const { requestId: third, clientId: client3 } = await startFlow(env);
    const d3 = ((await (await worker.fetch(asPerson("POST", consentPath(third), { approve: true, agents: [`prj_${hex(OPS)}`] }), env)).json()) as any).data;
    const code3 = new URL(d3.redirectTo).searchParams.get("code")!;
    const tokens = (await (await post(env, "/oauth/token", new URLSearchParams({ grant_type: "authorization_code", code: code3, redirect_uri: REDIRECT, client_id: client3, code_verifier: verifier }).toString())).json()) as any;
    expect(tokens).toMatchObject({ token_type: "Bearer", expires_in: 3600 });
    expect(tokens.access_token).toMatch(/^adt_/);
    const listed = await mcp(env, tokens.access_token, "tools/call", { name: "agent_list", arguments: {} });
    expect(JSON.parse(listed.json.result.content[0].text).map((a: any) => a.name)).toEqual(["Ops bot"]);

    // Refresh rotates: the old refresh token works once.
    const refresh = (t: string) => post(env, "/oauth/token", new URLSearchParams({ grant_type: "refresh_token", refresh_token: t, client_id: client3 }).toString());
    const next = (await (await refresh(tokens.refresh_token)).json()) as any;
    expect(next.access_token).toMatch(/^adt_/);
    expect(((await (await refresh(tokens.refresh_token)).json()) as any).error).toBe("invalid_grant");

    // Revoking the connection ends every token it holds.
    const clients = ((await (await worker.fetch(asPerson("GET", `/v1/organizations/org_${hex(ORG)}/mcp/clients`), env)).json()) as any).data;
    const oauthClient = clients.find((c: any) => c.kind === "oauth" && c.agents.length === 1);
    await worker.fetch(asPerson("DELETE", `/v1/organizations/org_${hex(ORG)}/mcp/clients/${oauthClient.id}`), env);
    expect((await mcp(env, next.access_token, "tools/list")).status).toBe(401);
    expect(((await (await refresh(next.refresh_token)).json()) as any).error).toBe("invalid_grant");
  });

  it("sends a denial back to the client, and an expired request cannot be approved", async () => {
    const { env, db } = setup();
    const { requestId } = await startFlow(env);
    const d = ((await (await worker.fetch(asPerson("POST", consentPath(requestId), { approve: false }), env)).json()) as any).data;
    expect(new URL(d.redirectTo).searchParams.get("error")).toBe("access_denied");
    const { requestId: later } = await startFlow(env);
    db.prepare("UPDATE agent_mcp_oauth_requests SET expires_at = 0 WHERE id = ?").run(later);
    expect((await worker.fetch(asPerson("GET", consentPath(later)), env)).status).toBe(410);
  });

  it("only an org admin can let a builder connection create agents without asking (SR-4)", async () => {
    const { db, env, admin } = setup();
    admin.yes = false;
    const ask = async () => {
      const { requestId } = await startFlow(env);
      await worker.fetch(asPerson("POST", consentPath(requestId), { approve: true, agents: [`prj_${hex(OPS)}`], builder: true, createFreely: true }), env);
      return db.prepare("SELECT builder, create_freely FROM agent_mcp_clients ORDER BY created_at DESC, rowid DESC LIMIT 1").get();
    };
    expect(await ask()).toEqual({ builder: 1, create_freely: 0 });
    admin.yes = true;
    expect(await ask()).toEqual({ builder: 1, create_freely: 1 });
    // Never without building.
    const { requestId } = await startFlow(env);
    await worker.fetch(asPerson("POST", consentPath(requestId), { approve: true, agents: [`prj_${hex(OPS)}`], createFreely: true }), env);
    expect(db.prepare("SELECT builder, create_freely FROM agent_mcp_clients ORDER BY rowid DESC LIMIT 1").get()).toEqual({ builder: 0, create_freely: 0 });
  });
});
