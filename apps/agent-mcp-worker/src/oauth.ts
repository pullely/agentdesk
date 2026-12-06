import { createAgentMcpRepository, createAgentsRepository, type McpClient } from "@saas/db/agents";
import { createSqlExecutor, type SqlExecutor } from "@saas/db/d1";
import { actorOf, actorUuid, authorize, fail, invalid, notFound, ok, parsePublicId, readJson, recordAudit, toPublicId, unauthenticated, unavailable } from "@saas/worker-kit";
import type { Env } from "./env.js";
import { sha256Hex } from "./mcp.js";
import { publicAgentId } from "./tools.js";

// OAuth 2.1 for MCP clients (AD-21; MCP authorization spec 2025-06-18).
// agent-mcp-worker is the authorization server for its own /mcp resource:
//
//   GET  /.well-known/oauth-protected-resource[/mcp]   RFC 9728
//   GET  /.well-known/oauth-authorization-server        RFC 8414
//   POST /oauth/register                                RFC 7591 (public clients)
//   GET  /oauth/authorize                               → the console's consent page
//   POST /oauth/token                                   code (PKCE S256) / refresh
//
// Consent happens in the console, signed in: the person picks an org and the
// agents (only ones they can act as; "all agents I can access" is opt-in).
// The connection is an agent_mcp_clients row (kind oauth), so the MCP tab and
// the org's client list revoke it like a key. Codes and tokens are hashed.

const REQUEST_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TTL_S = 3600;
const REFRESH_TTL_MS = 30 * 86400 * 1000;

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const random = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));
const origin = (env: Env, request: Request) => `https://${env.PUBLIC_HOST ?? new URL(request.url).host}`;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", "access-control-allow-origin": "*", ...headers } });
const oauthError = (error: string, description: string, status = 400) => json({ error, error_description: description }, status);

export function protectedResourceMetadata(env: Env, request: Request) {
  const o = origin(env, request);
  return { resource: `${o}/mcp`, authorization_servers: [o], bearer_methods_supported: ["header"], resource_name: "agentdesk agents" };
}

export function authorizationServerMetadata(env: Env, request: Request) {
  const o = origin(env, request);
  return {
    issuer: o,
    authorization_endpoint: `${o}/oauth/authorize`,
    token_endpoint: `${o}/oauth/token`,
    registration_endpoint: `${o}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
  };
}

/** A redirect URI a public client may use: https, or loopback http (native apps, RFC 8252). */
function redirectAllowed(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length > 2000) return false;
  try {
    const u = new URL(raw);
    if (u.hash) return false;
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}

async function appOf(db: SqlExecutor, clientId: string): Promise<{ name: string; redirectUris: string[] } | null> {
  const { rows } = await db.execute(`SELECT name, redirect_uris_json FROM agent_mcp_oauth_apps WHERE client_id = $1`, [clientId]);
  return rows[0] ? { name: String(rows[0].name), redirectUris: JSON.parse(String(rows[0].redirect_uris_json)) as string[] } : null;
}

async function issueTokens(db: SqlExecutor, mcpClientId: string, orgId: string) {
  const access = `adt_${random()}`;
  const refresh = `adr_${random()}`;
  const now = Date.now();
  await db.execute(`INSERT INTO agent_mcp_tokens (token_hash, kind, mcp_client_id, org_id, expires_at) VALUES ($1,'access',$2,$3,$4)`, [await sha256Hex(access), mcpClientId, orgId, now + ACCESS_TTL_S * 1000]);
  await db.execute(`INSERT INTO agent_mcp_tokens (token_hash, kind, mcp_client_id, org_id, expires_at) VALUES ($1,'refresh',$2,$3,$4)`, [await sha256Hex(refresh), mcpClientId, orgId, now + REFRESH_TTL_MS]);
  // Expired tokens are swept as new ones are issued.
  await db.execute(`DELETE FROM agent_mcp_tokens WHERE expires_at < $1`, [now]);
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: "agents" };
}

/** The connection behind an OAuth access token, or null (expired, unknown, revoked). */
export async function clientFromAccessToken(db: SqlExecutor, token: string): Promise<McpClient | null> {
  const { rows } = await db.execute(`SELECT mcp_client_id, org_id FROM agent_mcp_tokens WHERE token_hash = $1 AND kind = 'access' AND expires_at > $2`, [await sha256Hex(token), Date.now()]);
  if (!rows[0]) return null;
  const c = await createAgentMcpRepository(db).getClient(String(rows[0].org_id), String(rows[0].mcp_client_id));
  return c && !c.revokedAt ? c : null;
}

/** The public half: metadata, registration, authorize redirect, token. */
export async function handleOAuthPublic(request: Request, env: Env, pathname: string): Promise<Response | null> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type, authorization, mcp-protocol-version" } });
  if (request.method === "GET" && (pathname === "/.well-known/oauth-protected-resource" || pathname === "/.well-known/oauth-protected-resource/mcp")) return json(protectedResourceMetadata(env, request));
  if (request.method === "GET" && pathname === "/.well-known/oauth-authorization-server") return json(authorizationServerMetadata(env, request));
  if (!pathname.startsWith("/oauth/")) return null;
  if (!env.PLATFORM_DB) return oauthError("temporarily_unavailable", "Service unavailable", 503);
  const db = createSqlExecutor(env.PLATFORM_DB);

  if (request.method === "POST" && pathname === "/oauth/register") {
    const body = (await request.json().catch(() => null)) as { client_name?: unknown; redirect_uris?: unknown; token_endpoint_auth_method?: unknown } | null;
    const uris = Array.isArray(body?.redirect_uris) ? body!.redirect_uris : [];
    if (uris.length === 0 || uris.length > 5 || !uris.every(redirectAllowed)) return oauthError("invalid_redirect_uri", "redirect_uris: 1–5 https URLs, or http on localhost");
    if (body?.token_endpoint_auth_method && body.token_endpoint_auth_method !== "none") return oauthError("invalid_client_metadata", "only public clients (token_endpoint_auth_method none) are supported");
    const name = (typeof body?.client_name === "string" && body.client_name.trim() ? body.client_name.trim() : "MCP client").slice(0, 60);
    const clientId = `mcpc_${random(18)}`;
    await db.execute(`INSERT INTO agent_mcp_oauth_apps (client_id, name, redirect_uris_json) VALUES ($1,$2,$3)`, [clientId, name, JSON.stringify(uris)]);
    return json({ client_id: clientId, client_name: name, redirect_uris: uris, grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }, 201);
  }

  if (request.method === "GET" && pathname === "/oauth/authorize") {
    const q = new URL(request.url).searchParams;
    const clientId = q.get("client_id") ?? "";
    const app = clientId ? await appOf(db, clientId) : null;
    const redirectUri = q.get("redirect_uri") ?? "";
    // Never redirect to an unregistered URI: answer here instead.
    if (!app || !app.redirectUris.includes(redirectUri)) return new Response("Unknown client or redirect_uri.", { status: 400, headers: { "content-type": "text/plain" } });
    const back = (error: string) => {
      const u = new URL(redirectUri);
      u.searchParams.set("error", error);
      if (q.get("state")) u.searchParams.set("state", q.get("state")!);
      return Response.redirect(u.toString(), 302);
    };
    if (q.get("response_type") !== "code") return back("unsupported_response_type");
    const challenge = q.get("code_challenge") ?? "";
    if (q.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return back("invalid_request");
    const resource = q.get("resource");
    if (resource && resource !== `${origin(env, request)}/mcp`) return back("invalid_target");
    if (!env.CONSOLE_URL) return back("temporarily_unavailable");
    const id = random(18);
    await db.execute(`DELETE FROM agent_mcp_oauth_requests WHERE expires_at < $1`, [Date.now()]);
    await db.execute(`INSERT INTO agent_mcp_oauth_requests (id, client_id, redirect_uri, state, code_challenge, resource, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [
      id,
      clientId,
      redirectUri,
      q.get("state"),
      challenge,
      resource,
      Date.now() + REQUEST_TTL_MS,
    ]);
    return Response.redirect(`${env.CONSOLE_URL.replace(/\/$/, "")}/mcp/authorize?request=${id}`, 302);
  }

  if (request.method === "POST" && pathname === "/oauth/token") {
    const form = new URLSearchParams(await request.text());
    const clientId = form.get("client_id") ?? "";
    if (!clientId || !(await appOf(db, clientId))) return oauthError("invalid_client", "Unknown client", 401);
    if (form.get("grant_type") === "authorization_code") {
      const { rows } = await db.execute(`DELETE FROM agent_mcp_oauth_codes WHERE code_hash = $1 RETURNING *`, [await sha256Hex(form.get("code") ?? "")]);
      const code = rows[0];
      if (!code || Number(code.expires_at) < Date.now() || code.client_id !== clientId || code.redirect_uri !== form.get("redirect_uri")) return oauthError("invalid_grant", "The code is invalid, expired or already used");
      const verifier = form.get("code_verifier") ?? "";
      const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
      if (challenge !== code.code_challenge) return oauthError("invalid_grant", "PKCE verification failed");
      const c = await createAgentMcpRepository(db).getClient(String(code.org_id), String(code.mcp_client_id));
      if (!c || c.revokedAt) return oauthError("invalid_grant", "The connection was revoked");
      return json(await issueTokens(db, c.id, c.orgId));
    }
    if (form.get("grant_type") === "refresh_token") {
      // Rotation: a refresh token works once.
      const { rows } = await db.execute(`DELETE FROM agent_mcp_tokens WHERE token_hash = $1 AND kind = 'refresh' RETURNING *`, [await sha256Hex(form.get("refresh_token") ?? "")]);
      const t = rows[0];
      if (!t || Number(t.expires_at) < Date.now()) return oauthError("invalid_grant", "The refresh token is invalid or expired");
      const c = await createAgentMcpRepository(db).getClient(String(t.org_id), String(t.mcp_client_id));
      if (!c || c.revokedAt) return oauthError("invalid_grant", "The connection was revoked");
      return json(await issueTokens(db, c.id, c.orgId));
    }
    return oauthError("unsupported_grant_type", "authorization_code or refresh_token");
  }
  return null;
}

// ── consent, through api-edge (signed in) ─────────────────────────────────

const CONSENT = /^\/v1\/organizations\/([^/]+)\/mcp\/authorize\/([A-Za-z0-9_-]+)$/;

export function isConsentRoute(pathname: string): boolean {
  return CONSENT.test(pathname);
}

export async function handleConsent(request: Request, env: Env, requestId: string): Promise<Response> {
  const actor = actorOf(request);
  if (!actor) return unauthenticated(requestId);
  if (!env.PLATFORM_DB) return unavailable(requestId);
  const m = CONSENT.exec(new URL(request.url).pathname)!;
  const orgId = parsePublicId(m[1], "org");
  if (!orgId) return notFound(requestId);
  const db = createSqlExecutor(env.PLATFORM_DB);
  const repo = createAgentsRepository(db);
  const { rows } = await db.execute(`SELECT * FROM agent_mcp_oauth_requests WHERE id = $1`, [m[2]]);
  const req = rows[0];
  if (!req || Number(req.expires_at) < Date.now()) return fail("expired", "This sign-in request expired. Start again from your MCP client.", 410, requestId);
  const app = (await appOf(db, String(req.client_id)))!;

  // The agents this person can act as (the ceiling of any connection).
  const agents = [];
  for (const a of await repo.listAgents(orgId)) {
    const canAct = await authorize(env, actor, "bot.config.write", { orgId, projectId: a.projectId }, requestId);
    agents.push({ id: publicAgentId(a.projectId), name: a.displayName ?? a.name, canAct, projectId: a.projectId });
  }

  if (request.method === "GET") {
    // builderAvailable (AD-38): the consent screen may offer "let it create
    // and edit agents"; it is off unless the person ticks it.
    return ok({ client: { name: app.name, redirectHost: new URL(String(req.redirect_uri)).host }, agents: agents.map(({ projectId: _p, ...a }) => a), builderAvailable: true, expiresAt: new Date(Number(req.expires_at)).toISOString() }, requestId);
  }
  if (request.method !== "POST") return fail("unsupported", "Method not allowed", 405, requestId);
  const body = await readJson<{ approve?: boolean; agents?: string[]; allAgents?: boolean; builder?: boolean; createFreely?: boolean }>(request);
  const back = new URL(String(req.redirect_uri));
  if (req.state) back.searchParams.set("state", String(req.state));
  await db.execute(`DELETE FROM agent_mcp_oauth_requests WHERE id = $1`, [m[2]]);
  if (!body?.approve) {
    back.searchParams.set("error", "access_denied");
    return ok({ redirectTo: back.toString() }, requestId);
  }
  const allAgents = body.allAgents === true;
  const picked = new Set(body.agents ?? []);
  const grant = agents.filter((a) => a.canAct && (allAgents || picked.has(a.id))).map((a) => a.projectId);
  // Building agents is a separate permission, never implied (AD-38). A
  // builder-only connection may act as no agent at all.
  const builder = body.builder === true;
  if (!allAgents && grant.length === 0 && !builder) return invalid(requestId, { agents: ["pick at least one agent you can act as"] });
  const grantedBy = actorUuid(actor);
  if (!grantedBy || actor.subjectType !== "user") return fail("forbidden", "Only a person can connect a client", 403, requestId);
  // SR-4: creating agents without asking is only for builders, and only an org admin can grant it.
  const createFreely = builder && body.createFreely === true && (await authorize(env, actor, "provider_key.manage", { orgId }, requestId));
  const client = await createAgentMcpRepository(db).createClient({ orgId, name: app.name, kind: "oauth", grantedBy, allAgents, builder, createFreely, secretHash: null, keyPrefix: null, agents: grant });
  const code = random();
  await db.execute(`INSERT INTO agent_mcp_oauth_codes (code_hash, client_id, redirect_uri, code_challenge, mcp_client_id, org_id, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [
    await sha256Hex(code),
    String(req.client_id),
    String(req.redirect_uri),
    String(req.code_challenge),
    client.id,
    orgId,
    Date.now() + CODE_TTL_MS,
  ]);
  await recordAudit(db, { actor, requestId, orgId, type: "agent.mcp.client_connected", source: "agent-mcp-worker", subjectKind: "organization", subjectId: client.id, payload: { name: app.name, allAgents, builder, createFreely, agents: grant.map((p) => toPublicId("prj", p)) } });
  back.searchParams.set("code", code);
  return ok({ redirectTo: back.toString() }, requestId);
}
