import { createVault, kekRingFromEnv, type AgentsRepository, type ConnectorServer } from "@saas/db/agents";
import type { Env } from "./env.js";
import { authorizeUrl, isStale, OAuthError, randomToken, refresh, type RegisteredClient, type TokenSet } from "./oauth.js";

// Where a connector's credential comes from, per auth type (AD-9):
//   none        → no Authorization header
//   bearer      → the token the admin pasted (vault, mcp_token)
//   oauth       → the org's token set (vault, mcp_oauth), refreshed when stale
//   user-oauth  → the calling Slack user's token set; for sync and discovery
//                 the admin's own authorization (the server's secret)

const PENDING_TTL_MS = 10 * 60 * 1000;

export class UserAuthRequired extends Error {
  constructor(readonly authorizeUrl: string | null) {
    super("This connector acts as each person; they have not connected their account yet.");
  }
}

export function vaultFor(env: Env, repo: AgentsRepository) {
  const ring = kekRingFromEnv(env as unknown as Record<string, unknown>);
  if (!ring) throw new Error("vault not configured");
  return createVault(repo, ring);
}

export function redirectUri(env: Env): string {
  if (!env.OAUTH_REDIRECT_BASE_URL) throw new OAuthError("OAuth connectors are not configured in this environment", "oauth_not_configured");
  return `${env.OAUTH_REDIRECT_BASE_URL.replace(/\/$/, "")}/v1/connectors/oauth/callback`;
}

export async function clientFor(env: Env, repo: AgentsRepository, orgId: string, serverId: string) {
  const c = await repo.getOAuthClient(orgId, serverId);
  if (!c) throw new OAuthError("this connector has no OAuth client registered", "oauth_unsupported");
  const secret = c.clientSecretId ? await vaultFor(env, repo).get(orgId, c.clientSecretId) : null;
  const client: RegisteredClient = { clientId: c.clientId, clientSecret: secret };
  return { meta: c, client };
}

/** Start an authorization: a one-use state, a PKCE verifier, and the URL to send the person to. */
export async function startAuthorization(
  env: Env,
  repo: AgentsRepository,
  a: { orgId: string; serverId: string; slackUserId?: string | null; returnTo?: string | null; createdBy?: string | null },
): Promise<string> {
  const { meta } = await clientFor(env, repo, a.orgId, a.serverId);
  const state = randomToken();
  const verifier = randomToken(48);
  await repo.insertOAuthPending({
    state,
    orgId: a.orgId,
    serverId: a.serverId,
    slackUserId: a.slackUserId ?? null,
    codeVerifier: verifier,
    returnTo: a.returnTo ?? null,
    createdBy: a.createdBy ?? null,
    expiresAt: Date.now() + PENDING_TTL_MS,
  });
  return authorizeUrl({ authorizationEndpoint: meta.authorizationEndpoint, clientId: meta.clientId, redirectUri: redirectUri(env), state, verifier, resource: meta.resource, scope: meta.scope });
}

/** Seal a token set; answers the new secret id. */
export function sealTokens(env: Env, repo: AgentsRepository, orgId: string, t: TokenSet): Promise<string> {
  return vaultFor(env, repo).put(orgId, "mcp_oauth", JSON.stringify(t));
}

async function freshTokens(env: Env, repo: AgentsRepository, server: ConnectorServer, secretId: string, save: (newId: string) => Promise<void>): Promise<string> {
  const vault = vaultFor(env, repo);
  const raw = await vault.get(server.orgId, secretId);
  if (!raw) throw new OAuthError("the connector's token is missing", "oauth_grant_invalid");
  const tokens = JSON.parse(raw) as TokenSet;
  if (!isStale(tokens)) return tokens.accessToken;
  if (!tokens.refreshToken) throw new OAuthError("the connector's token expired; authorize it again", "oauth_grant_invalid");
  const { meta, client } = await clientFor(env, repo, server.orgId, server.id);
  const next = await refresh({ tokenEndpoint: meta.tokenEndpoint, client, refreshToken: tokens.refreshToken, resource: meta.resource });
  const newId = await sealTokens(env, repo, server.orgId, next);
  await save(newId);
  await vault.remove(server.orgId, secretId);
  return next.accessToken;
}

/**
 * The bearer to send for this server — as the org, or as `slackUserId` for a
 * user-oauth connector (null slackUserId = discovery/sync, the admin's token).
 */
export async function bearerFor(env: Env, repo: AgentsRepository, server: ConnectorServer, slackUserId: string | null): Promise<string | null> {
  if (server.authType === "none") return null;
  if (server.authType === "bearer") return server.secretId ? vaultFor(env, repo).get(server.orgId, server.secretId) : null;
  if (server.authType === "user-oauth" && slackUserId) {
    const secretId = await repo.getUserToken(server.orgId, server.id, slackUserId);
    if (!secretId) {
      const url = env.OAUTH_REDIRECT_BASE_URL ? await startAuthorization(env, repo, { orgId: server.orgId, serverId: server.id, slackUserId }) : null;
      throw new UserAuthRequired(url);
    }
    return freshTokens(env, repo, server, secretId, async (newId) => {
      await repo.setUserToken(server.orgId, server.id, slackUserId, newId);
    });
  }
  if (!server.secretId) throw new OAuthError("this connector has not been authorized yet", "oauth_grant_invalid");
  return freshTokens(env, repo, server, server.secretId, (newId) => repo.setServerSecret(server.orgId, server.id, newId));
}

/** A return URL only on one of the console origins this environment trusts. */
export function safeReturnTo(env: Env, raw: unknown): string | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const u = new URL(raw);
    const allowed = (env.OAUTH_ALLOWED_CONSOLE_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    return allowed.includes(u.origin) ? u.toString() : null;
  } catch {
    return null;
  }
}
