import { checkRemoteUrl, OWN_DOMAINS } from "@saas/agent-core/ssrf";
import { SERVER_NAME_RE } from "@saas/agent-core/refs";
import { createAgentsRepository, createVault, kekRingFromEnv, type CachedTool, type ConnectorServer } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import {
  actorOf,
  actorUuid,
  authorize,
  dispatch,
  fail,
  invalid,
  list,
  notFound,
  ok,
  parsePublicId,
  readJson,
  recordAudit,
  requestIdOf,
  toPublicId,
  unauthenticated,
  unavailable,
} from "@saas/worker-kit";
import type { Env } from "./env.js";
import { connect, descriptionHash, listTools } from "./mcp-client.js";
import { discover as discoverAuth, exchangeCode, OAuthError, register, resourceOf } from "./oauth.js";
import { bearerFor, clientFor, redirectUri, safeReturnTo, sealTokens, startAuthorization, vaultFor } from "./tokens.js";

export { McpSession } from "./mcp-session.js";

// connectors-worker — the org's MCP server registry: add a remote MCP server
// by URL (none, bearer, or OAuth 2.1 — as the org or as each Slack user),
// discover and cache its tools, sync, remove; and execute a granted tool for
// agent-runtime through the server's McpSession. Grants themselves live with
// the bot's config (bots-worker). The OAuth callback is the one public route,
// reached through api-edge with no session: the one-use state is the key.

const SERVERS = /^\/v1\/organizations\/([^/]+)\/connectors$/;
const SERVER = /^\/v1\/organizations\/([^/]+)\/connectors\/([^/]+)$/;
const SYNC = /^\/v1\/organizations\/([^/]+)\/connectors\/([^/]+)\/sync$/;
const AUTHORIZE = /^\/v1\/organizations\/([^/]+)\/connectors\/([^/]+)\/authorize$/;
const OAUTH_TYPES = new Set(["oauth", "user-oauth"]);

export const publicServer = (s: ConnectorServer) => ({
  id: toPublicId("mcs", s.id),
  name: s.name,
  url: s.url,
  transport: s.transport,
  authType: s.authType,
  status: s.status,
  tools: s.tools.map((t) => ({ name: t.name, description: t.description, descriptionHash: t.descriptionHash })),
  /** OAuth connectors: whether an admin has completed the authorization. */
  authorized: s.authType === "none" || Boolean(s.secretId),
  toolsSyncedAt: s.toolsSyncedAt,
  lastError: s.lastError,
  createdAt: s.createdAt,
});

async function discover(url: string, bearer: string | null): Promise<CachedTool[]> {
  const conn = await connect(url, bearer);
  const tools = await listTools(conn);
  return Promise.all(
    tools.map(async (t) => ({
      name: t.name,
      description: (t.description ?? "").slice(0, 2000),
      inputSchema: t.inputSchema ?? { type: "object", properties: {} },
      descriptionHash: await descriptionHash(t),
    })),
  );
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const requestId = requestIdOf(request);
    const { pathname } = new URL(request.url);
    try {
      if (pathname === "/health") {
        return ok({ status: "ok", service: "connectors-worker", environment: env.ENVIRONMENT ?? "unknown", vault: Boolean(env.VAULT_KEK_V1), sessions: Boolean(env.MCP_SESSION) }, requestId);
      }
      if (!env.PLATFORM_DB) return unavailable(requestId);
      const db = createSqlExecutor(env.PLATFORM_DB);
      const repo = createAgentsRepository(db);

      // Public (through api-edge, no session): the authorization server
      // sends the person back here. The state is random, one-use and
      // short-lived; it names the org, the connector and — for a user-scoped
      // connector — the Slack user whose token this becomes.
      if (request.method === "GET" && pathname === "/v1/connectors/oauth/callback") {
        return await oauthCallback(request, env, repo, db, requestId);
      }

      // Internal: agent-runtime executes a granted tool (service binding only).
      if (request.method === "POST" && pathname === "/internal/call") {
        const body = await readJson<{ orgId?: string; projectId?: string; serverId?: string; tool?: string; arguments?: unknown; slackUserId?: string | null }>(request);
        if (!body?.orgId || !body.projectId || !body.serverId || !body.tool) return invalid(requestId, { body: ["orgId, projectId, serverId and tool are required"] });
        // Defence in depth: the runtime only offers granted tools, and this
        // re-checks that a non-deny grant exists for this bot.
        const grants = await repo.listGrants(body.orgId, body.projectId);
        const granted = grants.some((g) => g.serverId === body.serverId && (g.toolName === body.tool || g.toolName === "*") && g.mode !== "deny");
        if (!granted) return fail("forbidden", "This tool is not granted to this bot", 403, requestId);
        if (!env.MCP_SESSION) return fail("internal_error", "McpSession not bound", 503, requestId);
        // A user-scoped connector gets one session per person: never share one
        // person's authorization with another.
        const server = await repo.getServer(body.orgId, body.serverId);
        if (!server) return notFound(requestId);
        const perUser = server.authType === "user-oauth";
        if (perUser && !body.slackUserId) return fail("user_auth_required", "This connector acts as each person — use it from Slack.", 409, requestId);
        const name = perUser ? `${body.orgId}:${body.serverId}:${body.slackUserId}` : `${body.orgId}:${body.serverId}`;
        const stub = env.MCP_SESSION.get(env.MCP_SESSION.idFromName(name));
        const res = await stub.fetch("https://mcp-session/call", { method: "POST", body: JSON.stringify(body) });
        return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
      }

      const actor = actorOf(request);
      if (!actor) return unauthenticated(requestId);
      const gate = async (m: RegExpMatchArray) => {
        const orgId = parsePublicId(m[1], "org");
        return orgId && (await authorize(env, actor, "connector.manage", { orgId }, requestId)) ? orgId : null;
      };
      const ring = kekRingFromEnv(env as unknown as Record<string, unknown>);

      return await dispatch(
        request,
        [
          [
            "GET",
            SERVERS,
            async (m) => {
              const orgId = await gate(m);
              if (!orgId) return notFound(requestId);
              return list((await repo.listServers(orgId)).map(publicServer), requestId);
            },
          ],
          [
            "POST",
            SERVERS,
            async (m) => {
              const orgId = await gate(m);
              if (!orgId) return notFound(requestId);
              const body = await readJson<{ name?: string; url?: string; authType?: string; token?: string; returnTo?: string }>(request);
              const fields: Record<string, string[]> = {};
              const name = String(body?.name ?? "").toLowerCase();
              if (!SERVER_NAME_RE.test(name)) fields.name = ["a slug: lowercase letters, digits and dashes, 2–31 characters"];
              const authType = (body?.authType ?? "none") as "none" | "bearer" | "oauth" | "user-oauth";
              if (!["none", "bearer", "oauth", "user-oauth"].includes(authType)) fields.authType = ["none, bearer, oauth or user-oauth"];
              if (authType === "bearer" && (!body?.token || body.token.length < 8)) fields.token = ["a bearer token"];
              const check = checkRemoteUrl(String(body?.url ?? ""), { ownWorkersDevPrefix: "agentdesk-", ownDomains: OWN_DOMAINS });
              if (!check.ok) fields.url = [check.reason];
              if (Object.keys(fields).length) return invalid(requestId, fields);
              if ((await repo.listServers(orgId)).some((s) => s.name === name)) return fail("conflict", `A connector named ${name} already exists`, 409, requestId);
              if (authType !== "none" && !ring) return fail("vault_not_configured", "The vault key is not configured for this environment", 503, requestId);
              if (OAUTH_TYPES.has(authType)) return await addOAuthServer(env, repo, db, actor, requestId, { orgId, name, url: check.ok ? check.url.toString() : "", authType: authType as "oauth" | "user-oauth", returnTo: body?.returnTo });
              // Discover before storing: a server we cannot reach is not added.
              let tools: CachedTool[];
              try {
                tools = await discover(check.ok ? check.url.toString() : "", authType === "bearer" ? body!.token! : null);
              } catch (e) {
                return fail("connector_unreachable", (e as Error).message, 422, requestId);
              }
              const secretId = authType === "bearer" ? await createVault(repo, ring!).put(orgId, "mcp_token", body!.token!) : null;
              const server = await repo.insertServer({ orgId, name, url: check.ok ? check.url.toString() : "", transport: "streamable-http", authType, secretId, createdBy: actorUuid(actor) });
              await repo.updateServerTools(orgId, server.id, { tools });
              await recordAudit(db, { actor, requestId, orgId, type: "connector.added", source: "connectors-worker", subjectKind: "connector", subjectId: server.id, payload: { name, authType, tools: tools.length } });
              return ok(publicServer((await repo.getServer(orgId, server.id))!), requestId, 201);
            },
          ],
          [
            "GET",
            SERVER,
            async (m) => {
              const orgId = await gate(m);
              const id = parsePublicId(m[2], "mcs");
              const s = orgId && id ? await repo.getServer(orgId, id) : null;
              return s ? ok(publicServer(s), requestId) : notFound(requestId);
            },
          ],
          [
            "POST",
            SYNC,
            async (m) => {
              const orgId = await gate(m);
              const id = parsePublicId(m[2], "mcs");
              const s = orgId && id ? await repo.getServer(orgId, id) : null;
              if (!s) return notFound(requestId);
              if (s.authType !== "none" && !ring) return fail("vault_not_configured", "The vault key is not configured", 503, requestId);
              try {
                const tools = await discover(s.url, await bearerFor(env, repo, s, null));
                const before = new Map(s.tools.map((t) => [t.name, t.descriptionHash]));
                const changed = tools.filter((t) => before.has(t.name) && before.get(t.name) !== t.descriptionHash).map((t) => t.name);
                await repo.updateServerTools(orgId!, s.id, { tools });
                await recordAudit(db, { actor, requestId, orgId: orgId!, type: "connector.synced", source: "connectors-worker", subjectKind: "connector", subjectId: s.id, payload: { tools: tools.length, changed } });
                return ok({ ...publicServer((await repo.getServer(orgId!, s.id))!), changedTools: changed }, requestId);
              } catch (e) {
                await repo.updateServerTools(orgId!, s.id, { error: (e as Error).message });
                return fail("connector_unreachable", (e as Error).message, 502, requestId);
              }
            },
          ],
          [
            "POST",
            AUTHORIZE,
            async (m) => {
              const orgId = await gate(m);
              const id = parsePublicId(m[2], "mcs");
              const s = orgId && id ? await repo.getServer(orgId, id) : null;
              if (!s) return notFound(requestId);
              if (!OAUTH_TYPES.has(s.authType)) return fail("not_oauth", "This connector does not use OAuth", 409, requestId);
              const body = await readJson<{ returnTo?: string }>(request);
              const authorizeUrl = await startAuthorization(env, repo, { orgId: orgId!, serverId: s.id, returnTo: safeReturnTo(env, body?.returnTo), createdBy: actorUuid(actor) });
              return ok({ authorizeUrl }, requestId);
            },
          ],
          [
            "DELETE",
            SERVER,
            async (m) => {
              const orgId = await gate(m);
              const id = parsePublicId(m[2], "mcs");
              const s = orgId && id ? await repo.deleteServer(orgId, id) : null;
              if (!s) return notFound(requestId);
              await recordAudit(db, { actor, requestId, orgId: orgId!, type: "connector.removed", source: "connectors-worker", subjectKind: "connector", subjectId: s.id, payload: { name: s.name } });
              return ok({ id: m[2], deleted: true }, requestId);
            },
          ],
        ],
        requestId,
      );
    } catch (err) {
      if (err instanceof OAuthError) return fail(err.code, err.message, err.code === "oauth_not_configured" ? 503 : 422, requestId);
      console.error("connectors-worker: unhandled", err instanceof Error ? err.message : "error");
      return fail("internal_error", "Internal error", 500, requestId);
    }
  },
} satisfies ExportedHandler<Env>;

/** Add an OAuth connector: discover its authorization server, register, and hand back the URL to authorize. */
async function addOAuthServer(
  env: Env,
  repo: ReturnType<typeof createAgentsRepository>,
  db: ReturnType<typeof createSqlExecutor>,
  actor: NonNullable<ReturnType<typeof actorOf>>,
  requestId: string,
  a: { orgId: string; name: string; url: string; authType: "oauth" | "user-oauth"; returnTo?: string | undefined },
): Promise<Response> {
  const redirect = redirectUri(env);
  const meta = await discoverAuth(a.url);
  const client = await register(meta, redirect);
  const vault = vaultFor(env, repo);
  const server = await repo.insertServer({ orgId: a.orgId, name: a.name, url: a.url, transport: "streamable-http", authType: a.authType, secretId: null, createdBy: actorUuid(actor) });
  await repo.saveOAuthClient({
    serverId: server.id,
    orgId: a.orgId,
    issuer: meta.issuer,
    authorizationEndpoint: meta.authorizationEndpoint,
    tokenEndpoint: meta.tokenEndpoint,
    clientId: client.clientId,
    clientSecretId: client.clientSecret ? await vault.put(a.orgId, "mcp_oauth", client.clientSecret) : null,
    scope: meta.scope,
    resource: resourceOf(a.url),
  });
  await repo.updateServerTools(a.orgId, server.id, { error: "Waiting for authorization" });
  const authorizeUrl = await startAuthorization(env, repo, { orgId: a.orgId, serverId: server.id, returnTo: safeReturnTo(env, a.returnTo), createdBy: actorUuid(actor) });
  await recordAudit(db, { actor, requestId, orgId: a.orgId, type: "connector.added", source: "connectors-worker", subjectKind: "connector", subjectId: server.id, payload: { name: a.name, authType: a.authType, issuer: meta.issuer } });
  return ok({ ...publicServer((await repo.getServer(a.orgId, server.id))!), authorizeUrl }, requestId, 201);
}

const page = (title: string, message: string, status = 200) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>` +
      `<style>body{font-family:Lato,system-ui,sans-serif;background:#F7F8FA;color:#13293D;display:grid;place-items:center;min-height:100vh;margin:0}main{background:#fff;border:1px solid #E3E6EA;border-radius:12px;padding:32px;max-width:420px;text-align:center}h1{font-size:20px;margin:0 0 8px}p{margin:0;color:#4B5563}</style>` +
      `</head><body><main><h1>${title}</h1><p>${message}</p></main></body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } },
  );

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

async function oauthCallback(request: Request, env: Env, repo: ReturnType<typeof createAgentsRepository>, db: ReturnType<typeof createSqlExecutor>, requestId: string): Promise<Response> {
  const q = new URL(request.url).searchParams;
  const state = q.get("state");
  const pending = state ? await repo.takeOAuthPending(state) : null;
  if (!pending || pending.expiresAt < Date.now()) return page("Link expired", "This authorization link has expired or was already used. Start again from Desky or Slack.", 400);
  if (q.get("error")) return page("Not connected", `The provider said: ${escapeHtml(q.get("error_description") ?? q.get("error") ?? "denied")}.`, 400);
  const code = q.get("code");
  if (!code) return page("Not connected", "The provider sent no authorization code.", 400);
  const server = await repo.getServer(pending.orgId, pending.serverId);
  if (!server) return page("Not connected", "This connector no longer exists.", 404);
  const { meta, client } = await clientFor(env, repo, pending.orgId, pending.serverId);
  let tokens;
  try {
    tokens = await exchangeCode({ tokenEndpoint: meta.tokenEndpoint, client, code, verifier: pending.codeVerifier, redirectUri: redirectUri(env), resource: meta.resource });
  } catch (e) {
    return page("Not connected", escapeHtml((e as Error).message), 400);
  }
  const secretId = await sealTokens(env, repo, pending.orgId, tokens);
  const actor = { subjectId: pending.createdBy ?? "connectors-oauth", subjectType: pending.createdBy ? "user" : "service" } as never;

  if (pending.slackUserId) {
    const old = await repo.setUserToken(pending.orgId, server.id, pending.slackUserId, secretId);
    if (old) await vaultFor(env, repo).remove(pending.orgId, old);
    await recordAudit(db, { actor, requestId, orgId: pending.orgId, type: "connector.user_connected", source: "connectors-worker", subjectKind: "connector", subjectId: server.id, payload: { slackUserId: pending.slackUserId } });
    return page("Connected", `Your ${escapeHtml(server.name)} account is connected. Go back to Slack and ask again.`);
  }

  // The org's authorization (or the admin's, for a user-scoped connector's
  // discovery): keep it and sync the tools with it.
  const old = server.secretId;
  await repo.setServerSecret(pending.orgId, server.id, secretId);
  if (old) await vaultFor(env, repo).remove(pending.orgId, old);
  try {
    await repo.updateServerTools(pending.orgId, server.id, { tools: await discover(server.url, tokens.accessToken) });
  } catch (e) {
    await repo.updateServerTools(pending.orgId, server.id, { error: (e as Error).message });
  }
  await recordAudit(db, { actor, requestId, orgId: pending.orgId, type: "connector.authorized", source: "connectors-worker", subjectKind: "connector", subjectId: server.id, payload: { name: server.name } });
  if (pending.returnTo) return Response.redirect(pending.returnTo, 302);
  return page("Connected", `${escapeHtml(server.name)} is connected to Desky. You can close this tab.`);
}
