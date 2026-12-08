import { checkRemoteUrl, OWN_DOMAINS } from "@saas/agent-core/ssrf";

// OAuth 2.1 for MCP connectors (AD-9), per the MCP authorization spec
// (2025-06-18): find the protected resource's authorization server
// (RFC 9728), read its metadata (RFC 8414, OpenID discovery as fallback),
// register agentdesk as a public client (RFC 7591), and run the
// authorization-code flow with PKCE S256, sending the resource indicator
// (RFC 8707) on every authorize, token and refresh request.
//
// Every URL we are handed by a remote server is SSRF-checked before we fetch
// it, the same rule as the connector URL itself.

const FETCH_TIMEOUT_MS = 10_000;
const MAX_JSON_BYTES = 256 * 1024;
const SSRF = { ownWorkersDevPrefix: "agentdesk-", ownDomains: OWN_DOMAINS };

export interface AuthServerMetadata {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string | null;
  scope: string | null;
}

export interface RegisteredClient {
  clientId: string;
  clientSecret: string | null;
}

/** The token set kept (sealed) in the vault. */
export interface TokenSet {
  accessToken: string;
  refreshToken: string | null;
  /** Epoch ms; null when the server gave no expiry. */
  expiresAt: number | null;
  tokenType: string;
}

export class OAuthError extends Error {
  constructor(
    message: string,
    readonly code = "oauth_failed",
  ) {
    super(message);
  }
}

function safeUrl(raw: string, what: string): URL {
  const check = checkRemoteUrl(raw, SSRF);
  if (!check.ok) throw new OAuthError(`${what} refused: ${check.reason}`, "oauth_unsupported");
  return check.url;
}

async function getJson(url: URL, init: RequestInit = {}): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url.toString(), { ...init, redirect: "manual", signal: ctl.signal, headers: { accept: "application/json", ...(init.headers as Record<string, string> | undefined) } });
    const text = await res.text();
    if (text.length > MAX_JSON_BYTES) throw new OAuthError("OAuth response too large");
    let body: Record<string, unknown> | null = null;
    try {
      body = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      body = null;
    }
    return { status: res.status, body };
  } catch (e) {
    if (e instanceof OAuthError) throw e;
    throw new OAuthError(`could not reach ${url.host}: ${(e as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
}

/** The well-known URL for `suffix`, path-aware (RFC 8414 §3.1 / RFC 9728 §3.1). */
function wellKnown(base: URL, suffix: string, withPath: boolean): URL {
  const path = withPath && base.pathname !== "/" ? base.pathname.replace(/\/$/, "") : "";
  return new URL(`/.well-known/${suffix}${path}`, base.origin);
}

/** The canonical resource identifier of an MCP server URL (no fragment). */
export function resourceOf(serverUrl: string): string {
  const u = new URL(serverUrl);
  u.hash = "";
  return u.toString();
}

/** Find the server's authorization server and read its metadata. */
export async function discover(serverUrl: string): Promise<AuthServerMetadata> {
  const server = safeUrl(serverUrl, "connector URL");
  let issuer: URL = new URL(server.origin);
  let scope: string | null = null;
  // RFC 9728: protected-resource metadata, path-aware first.
  for (const url of [wellKnown(server, "oauth-protected-resource", true), wellKnown(server, "oauth-protected-resource", false)]) {
    const { status, body } = await getJson(url);
    const servers = status === 200 && Array.isArray(body?.authorization_servers) ? (body!.authorization_servers as unknown[]) : [];
    if (typeof servers[0] === "string") {
      issuer = safeUrl(servers[0], "authorization server");
      if (Array.isArray(body!.scopes_supported)) scope = (body!.scopes_supported as unknown[]).filter((s): s is string => typeof s === "string").join(" ") || null;
      break;
    }
  }
  // RFC 8414, then OpenID discovery.
  const candidates = [
    wellKnown(issuer, "oauth-authorization-server", true),
    wellKnown(issuer, "openid-configuration", true),
    ...(issuer.pathname !== "/" ? [new URL(`${issuer.toString().replace(/\/$/, "")}/.well-known/openid-configuration`)] : []),
  ];
  for (const url of candidates) {
    const { status, body } = await getJson(url);
    if (status !== 200 || !body) continue;
    const authorizationEndpoint = typeof body.authorization_endpoint === "string" ? body.authorization_endpoint : null;
    const tokenEndpoint = typeof body.token_endpoint === "string" ? body.token_endpoint : null;
    if (!authorizationEndpoint || !tokenEndpoint) continue;
    const methods = Array.isArray(body.code_challenge_methods_supported) ? (body.code_challenge_methods_supported as unknown[]) : null;
    if (methods && !methods.includes("S256")) throw new OAuthError("the authorization server does not support PKCE S256", "oauth_unsupported");
    return {
      issuer: typeof body.issuer === "string" ? body.issuer : issuer.toString(),
      authorizationEndpoint: safeUrl(authorizationEndpoint, "authorization endpoint").toString(),
      tokenEndpoint: safeUrl(tokenEndpoint, "token endpoint").toString(),
      registrationEndpoint: typeof body.registration_endpoint === "string" ? safeUrl(body.registration_endpoint, "registration endpoint").toString() : null,
      scope,
    };
  }
  throw new OAuthError("this connector does not publish OAuth metadata", "oauth_unsupported");
}

/** RFC 7591: register agentdesk as a public client using PKCE. */
export async function register(meta: AuthServerMetadata, redirectUri: string): Promise<RegisteredClient> {
  if (!meta.registrationEndpoint) throw new OAuthError("the authorization server does not allow dynamic client registration", "oauth_unsupported");
  const { status, body } = await getJson(new URL(meta.registrationEndpoint), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Desky",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(meta.scope ? { scope: meta.scope } : {}),
    }),
  });
  if ((status !== 200 && status !== 201) || typeof body?.client_id !== "string") {
    throw new OAuthError(`client registration failed (${status})${typeof body?.error === "string" ? `: ${body.error}` : ""}`);
  }
  return { clientId: body.client_id, clientSecret: typeof body.client_secret === "string" ? body.client_secret : null };
}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function challengeOf(verifier: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

export async function authorizeUrl(a: { authorizationEndpoint: string; clientId: string; redirectUri: string; state: string; verifier: string; resource: string; scope: string | null }): Promise<string> {
  const u = new URL(a.authorizationEndpoint);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", a.clientId);
  u.searchParams.set("redirect_uri", a.redirectUri);
  u.searchParams.set("state", a.state);
  u.searchParams.set("code_challenge", await challengeOf(a.verifier));
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("resource", a.resource);
  if (a.scope) u.searchParams.set("scope", a.scope);
  return u.toString();
}

async function tokenRequest(tokenEndpoint: string, client: RegisteredClient, params: Record<string, string>): Promise<TokenSet> {
  const form = new URLSearchParams({ ...params, client_id: client.clientId });
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (client.clientSecret) headers.authorization = `Basic ${btoa(`${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`)}`;
  const { status, body } = await getJson(new URL(tokenEndpoint), { method: "POST", headers, body: form.toString() });
  if (status !== 200 || typeof body?.access_token !== "string") {
    throw new OAuthError(`token request failed (${status})${typeof body?.error === "string" ? `: ${body.error}` : ""}`, status === 400 || status === 401 ? "oauth_grant_invalid" : "oauth_failed");
  }
  const expiresIn = typeof body.expires_in === "number" ? body.expires_in : Number(body.expires_in);
  return {
    accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === "string" ? body.refresh_token : (params.refresh_token ?? null),
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : null,
    tokenType: typeof body.token_type === "string" ? body.token_type : "Bearer",
  };
}

export function exchangeCode(a: { tokenEndpoint: string; client: RegisteredClient; code: string; verifier: string; redirectUri: string; resource: string }): Promise<TokenSet> {
  return tokenRequest(a.tokenEndpoint, a.client, { grant_type: "authorization_code", code: a.code, code_verifier: a.verifier, redirect_uri: a.redirectUri, resource: a.resource });
}

export function refresh(a: { tokenEndpoint: string; client: RegisteredClient; refreshToken: string; resource: string }): Promise<TokenSet> {
  return tokenRequest(a.tokenEndpoint, a.client, { grant_type: "refresh_token", refresh_token: a.refreshToken, resource: a.resource });
}

/** Refresh a minute early, so a token never expires mid-call. */
export function isStale(t: TokenSet, now = Date.now()): boolean {
  return t.expiresAt !== null && t.expiresAt - 60_000 <= now;
}
