import { createAgentsRepository, createVault, kekRingFromEnv, type AgentsRepository } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { actorOf, actorUuid, authorize, dispatch, fail, invalid, notFound, ok, parsePublicId, readJson, recordAudit, toPublicId, unauthenticated, unavailable } from "@saas/worker-kit";
import { publicInstallation } from "./admin.js";
import type { Env } from "./env.js";
import { signState, verifyState } from "./state.js";

// An agent's own Slack app (AD-17, design §1b): its own @handle, avatar, DMs.
//
//   GET    …/agents/{agent}/slack/app           the generated manifest, the prefilled
//                                                "create from manifest" link, and the app if any
//   POST   …/agents/{agent}/slack/app           {configToken} → apps.manifest.create; the
//                                                token is used once and never stored
//   POST   …/agents/{agent}/slack/app/register  {apiAppId, clientId, clientSecret, signingSecret}
//                                                — the fallback, after creating from the link
//   POST   …/agents/{agent}/slack/app/install-url  a fresh install link for another workspace
//   DELETE …/agents/{agent}/slack/app           revoke its installs; back to the shared app
//   GET    /slack/apps/{agent}/oauth/callback   public: the app's own OAuth install
//
// Slack sends the app's events to /slack/apps/{agent}/events (and /commands,
// /interactivity); the ingress verifies them with this app's signing secret.

const P = "^/v1/organizations/([^/]+)/agents/([^/]+)/slack/app";
const APP = new RegExp(`${P}$`);
const REGISTER = new RegExp(`${P}/register$`);
const INSTALL_URL = new RegExp(`${P}/install-url$`);
export const AGENT_INGRESS = /^\/slack\/apps\/(prj_[a-z0-9]+)\/(events|commands|interactivity|oauth\/callback)$/;

/** What an agent's own app may do: talk where it is invited, in DMs, as itself. */
export const AGENT_APP_SCOPES = ["app_mentions:read", "channels:history", "groups:history", "im:history", "im:read", "im:write", "chat:write", "users:read"];

export function isAgentAppRoute(pathname: string): boolean {
  return [APP, REGISTER, INSTALL_URL].some((re) => re.test(pathname));
}

const base = (env: Env, request: Request) => `https://${env.PUBLIC_HOST ?? new URL(request.url).host}`;
const redirectUri = (env: Env, request: Request, agentPublicId: string) => `${base(env, request)}/slack/apps/${agentPublicId}/oauth/callback`;

/** The agent's manifest: its name and description, request URLs scoped to it. */
export function agentManifest(env: Env, request: Request, a: { publicId: string; name: string; description: string | null }) {
  const root = `${base(env, request)}/slack/apps/${a.publicId}`;
  const name = a.name.slice(0, 35);
  return {
    display_information: {
      name,
      description: (a.description || `${name}, an agent built in agentdesk.`).slice(0, 139),
      background_color: "#13293d",
    },
    features: {
      app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      bot_user: { display_name: name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").slice(0, 80) || "agent", always_online: true },
    },
    oauth_config: {
      redirect_urls: [`${root}/oauth/callback`],
      scopes: { bot: AGENT_APP_SCOPES },
    },
    settings: {
      event_subscriptions: {
        request_url: `${root}/events`,
        bot_events: ["app_mention", "message.im", "app_uninstalled", "tokens_revoked"],
      },
      interactivity: { is_enabled: true, request_url: `${root}/interactivity` },
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
    },
  };
}

/** Slack's documented "create from manifest" link, the manifest URL-encoded. */
export function createFromManifestUrl(manifest: unknown): string {
  return `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifest))}`;
}

const slackApi = (env: Env) => (env.SLACK_API_URL ?? "https://slack.com/api/").replace(/\/?$/, "/");

async function installUrl(env: Env, request: Request, a: { orgId: string; projectId: string; apiAppId: string; clientId: string; actor: string; returnTo: string | null }): Promise<string> {
  if (!env.OAUTH_STATE_SECRET) throw new Error("OAUTH_STATE_SECRET is not set");
  const agent = toPublicId("prj", a.projectId);
  const state = await signState(env.OAUTH_STATE_SECRET, { orgId: a.orgId, actor: a.actor, returnTo: a.returnTo, projectId: a.projectId, apiAppId: a.apiAppId });
  const url = new URL("https://slack.com/oauth/v2/authorize");
  url.searchParams.set("client_id", a.clientId);
  url.searchParams.set("scope", AGENT_APP_SCOPES.join(","));
  url.searchParams.set("state", state);
  url.searchParams.set("redirect_uri", redirectUri(env, request, agent));
  return url.toString();
}

async function agentFacts(repo: AgentsRepository, orgId: string, projectId: string) {
  const [project, profile] = await Promise.all([repo.projectInOrg(orgId, projectId), repo.getProfile(orgId, projectId)]);
  if (!project) return null;
  return { name: profile?.displayName ?? project.name, description: profile?.description ?? null };
}

export async function handleAgentApp(request: Request, env: Env, requestId: string): Promise<Response> {
  const actor = actorOf(request);
  if (!actor) return unauthenticated(requestId);
  if (!env.PLATFORM_DB) return unavailable(requestId);
  const db = createSqlExecutor(env.PLATFORM_DB);
  const repo = createAgentsRepository(db);
  // Managing an agent's own app is managing a Slack credential.
  const gate = async (m: RegExpMatchArray) => {
    const orgId = parsePublicId(m[1], "org");
    const projectId = parsePublicId(m[2], "prj");
    if (!orgId || !projectId || !(await repo.projectInOrg(orgId, projectId))) return null;
    return (await authorize(env, actor, "provider_key.manage", { orgId, projectId }, requestId)) ? { orgId, projectId, agent: m[2]! } : null;
  };
  const vault = () => {
    const ring = kekRingFromEnv(env as unknown as Record<string, unknown>);
    return ring ? createVault(repo, ring) : null;
  };
  const describe = async (g: { orgId: string; projectId: string; agent: string }) => {
    const facts = (await agentFacts(repo, g.orgId, g.projectId))!;
    const manifest = agentManifest(env, request, { publicId: g.agent, ...facts });
    const app = await repo.getAgentApp(g.orgId, g.projectId);
    const installs = app ? (await repo.listInstallations(g.orgId)).filter((i) => i.apiAppId === app.apiAppId && i.status === "active").map(publicInstallation) : [];
    return {
      manifest,
      createUrl: createFromManifestUrl(manifest),
      app: app ? { apiAppId: app.apiAppId, createdVia: app.createdVia, createdAt: app.createdAt, installs } : null,
    };
  };
  const saved = async (g: { orgId: string; projectId: string; agent: string }, a: { apiAppId: string; clientId: string; clientSecret: string; signingSecret: string; via: "config_token" | "manual" }, returnTo: string | null) => {
    const v = vault()!;
    // Both are the app's Slack secrets; the vault's purposes have no separate
    // "client secret" kind, and each secret is sealed under its own id.
    await repo.saveAgentApp({
      apiAppId: a.apiAppId,
      orgId: g.orgId,
      projectId: g.projectId,
      clientId: a.clientId,
      clientSecretId: await v.put(g.orgId, "slack_signing_secret", a.clientSecret),
      signingSecretId: await v.put(g.orgId, "slack_signing_secret", a.signingSecret),
      createdVia: a.via,
      createdBy: actorUuid(actor),
    });
    await recordAudit(db, { actor, requestId, orgId: g.orgId, projectId: g.projectId, type: "slack.agent_app.created", source: "slack-gateway-worker", subjectKind: "project", subjectId: g.projectId, payload: { apiAppId: a.apiAppId, via: a.via } });
    const install = await installUrl(env, request, { orgId: g.orgId, projectId: g.projectId, apiAppId: a.apiAppId, clientId: a.clientId, actor: actor.subjectId, returnTo });
    return ok({ ...(await describe(g)), installUrl: install }, requestId, 201);
  };
  const preflight = async (g: { orgId: string; projectId: string }) => {
    if (!vault()) return fail("vault_not_configured", "The vault key is not configured for this environment", 503, requestId);
    if (!env.OAUTH_STATE_SECRET) return fail("slack_not_configured", "Slack installs are not configured in this environment yet", 503, requestId);
    if (await repo.getAgentApp(g.orgId, g.projectId)) return fail("conflict", "This agent already has its own Slack app — remove it first", 409, requestId);
    return null;
  };

  return dispatch(
    request,
    [
      [
        "GET",
        APP,
        async (m) => {
          const g = await gate(m);
          return g ? ok(await describe(g), requestId) : notFound(requestId);
        },
      ],
      [
        // Preferred: the admin's app configuration token, used for this one
        // call and dropped. Slack answers with the app's credentials.
        "POST",
        APP,
        async (m) => {
          const g = await gate(m);
          if (!g) return notFound(requestId);
          const body = await readJson<{ configToken?: string; returnTo?: string }>(request);
          const token = body?.configToken?.trim() ?? "";
          if (!/^xoxe\.xox[a-z]-/.test(token)) return invalid(requestId, { configToken: ["an app configuration token (xoxe.xoxp-…) from api.slack.com/apps → Your App Configuration Tokens"] });
          const blocked = await preflight(g);
          if (blocked) return blocked;
          const { manifest } = await describe(g);
          const res = await fetch(`${slackApi(env)}apps.manifest.create`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ manifest: JSON.stringify(manifest) }).toString(),
          });
          const out = (await res.json().catch(() => ({}))) as {
            ok?: boolean;
            error?: string;
            errors?: { message?: string; pointer?: string }[];
            app_id?: string;
            credentials?: { client_id?: string; client_secret?: string; signing_secret?: string };
          };
          if (!out.ok || !out.app_id || !out.credentials?.client_id || !out.credentials.client_secret || !out.credentials.signing_secret) {
            const detail = out.errors?.map((e) => `${e.pointer ?? ""} ${e.message ?? ""}`.trim()).join("; ");
            return fail("slack_app_not_created", `Slack did not create the app: ${out.error ?? "unknown error"}${detail ? ` (${detail})` : ""}`, 422, requestId);
          }
          return saved(g, { apiAppId: out.app_id, clientId: out.credentials.client_id, clientSecret: out.credentials.client_secret, signingSecret: out.credentials.signing_secret, via: "config_token" }, body?.returnTo ?? null);
        },
      ],
      [
        // Fallback: created from the prefilled link; the admin pastes the
        // app's id and its credentials from Basic Information.
        "POST",
        REGISTER,
        async (m) => {
          const g = await gate(m);
          if (!g) return notFound(requestId);
          const body = await readJson<{ apiAppId?: string; clientId?: string; clientSecret?: string; signingSecret?: string; returnTo?: string }>(request);
          const fields: Record<string, string[]> = {};
          if (!body?.apiAppId || !/^A[A-Z0-9]{4,}$/.test(body.apiAppId)) fields.apiAppId = ["the App ID (A…)"];
          if (!body?.clientId || !/^\d+\.\d+$/.test(body.clientId)) fields.clientId = ["the Client ID (digits.digits)"];
          if (!body?.clientSecret || body.clientSecret.length < 16) fields.clientSecret = ["the Client Secret"];
          if (!body?.signingSecret || body.signingSecret.length < 16) fields.signingSecret = ["the Signing Secret"];
          if (Object.keys(fields).length) return invalid(requestId, fields);
          const blocked = await preflight(g);
          if (blocked) return blocked;
          const taken = await repo.getAgentAppById(body!.apiAppId!);
          if (taken) return fail("conflict", "This Slack app is already registered to an agent", 409, requestId);
          return saved(g, { apiAppId: body!.apiAppId!, clientId: body!.clientId!, clientSecret: body!.clientSecret!, signingSecret: body!.signingSecret!, via: "manual" }, body?.returnTo ?? null);
        },
      ],
      [
        "POST",
        INSTALL_URL,
        async (m) => {
          const g = await gate(m);
          if (!g) return notFound(requestId);
          const app = await repo.getAgentApp(g.orgId, g.projectId);
          if (!app) return fail("not_found", "This agent has no Slack app of its own", 404, requestId);
          const body = await readJson<{ returnTo?: string }>(request);
          return ok({ installUrl: await installUrl(env, request, { orgId: g.orgId, projectId: g.projectId, apiAppId: app.apiAppId, clientId: app.clientId, actor: actor.subjectId, returnTo: body?.returnTo ?? null }) }, requestId);
        },
      ],
      [
        "DELETE",
        APP,
        async (m) => {
          const g = await gate(m);
          if (!g) return notFound(requestId);
          const app = await repo.deleteAgentApp(g.orgId, g.projectId);
          if (!app) return notFound(requestId);
          await recordAudit(db, { actor, requestId, orgId: g.orgId, projectId: g.projectId, type: "slack.agent_app.removed", source: "slack-gateway-worker", subjectKind: "project", subjectId: g.projectId, payload: { apiAppId: app.apiAppId } });
          return ok({ removed: true, apiAppId: app.apiAppId }, requestId);
        },
      ],
    ],
    requestId,
  );
}

const page = (msg: string, status = 200) =>
  new Response(`<!doctype html><meta charset="utf-8"><title>agentdesk</title><p style="font-family:Lato,system-ui">${msg}</p>`, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });

/** GET /slack/apps/{agent}/oauth/callback — the agent's own app installed in a workspace. */
export async function handleAgentAppCallback(request: Request, env: Env, agentPublicId: string): Promise<Response> {
  const url = new URL(request.url);
  if (!env.OAUTH_STATE_SECRET || !env.PLATFORM_DB) return page("Slack is not configured for agentdesk yet.", 503);
  const state = await verifyState(env.OAUTH_STATE_SECRET, url.searchParams.get("state") ?? "");
  // The state is ours, signed: the org, the agent and the app come from it,
  // never from the redirect. The path must name the same agent.
  if (!state?.projectId || !state.apiAppId || toPublicId("prj", state.projectId) !== agentPublicId) return page("This install link expired or was tampered with. Start again from agentdesk.", 400);
  const code = url.searchParams.get("code");
  if (!code) return page("Slack did not complete the install.", 400);
  const repo = createAgentsRepository(createSqlExecutor(env.PLATFORM_DB));
  const ring = kekRingFromEnv(env as unknown as Record<string, unknown>);
  if (!ring) return page("agentdesk's vault is not configured.", 503);
  const vault = createVault(repo, ring);
  const app = await repo.getAgentApp(state.orgId, state.projectId);
  if (!app || app.apiAppId !== state.apiAppId) return page("This agent's Slack app was removed. Start again from agentdesk.", 400);
  const clientSecret = await vault.get(state.orgId, app.clientSecretId);
  if (!clientSecret) return page("This agent's Slack app is missing its credentials.", 500);
  const res = await fetch(`${slackApi(env)}oauth.v2.access`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${btoa(`${app.clientId}:${clientSecret}`)}` },
    body: new URLSearchParams({ code, redirect_uri: redirectUri(env, request, agentPublicId) }).toString(),
  });
  const o = (await res.json().catch(() => ({}))) as { ok?: boolean; app_id?: string; access_token?: string; bot_user_id?: string; scope?: string; team?: { id?: string; name?: string }; enterprise?: { id?: string } | null };
  if (!o.ok || o.app_id !== app.apiAppId || !o.access_token || !o.team?.id) return page("Slack refused the install.", 400);
  const existing = await repo.getInstallation(app.apiAppId, o.team.id);
  if (existing && existing.orgId !== state.orgId && existing.status === "active") return page("This Slack workspace is already connected to another agentdesk organization.", 409);
  const tokenId = await vault.put(state.orgId, "slack_bot_token", o.access_token);
  if (existing?.botTokenSecretId) await vault.remove(state.orgId, existing.botTokenSecretId);
  await repo.upsertInstallation({
    apiAppId: app.apiAppId,
    teamId: o.team.id,
    orgId: state.orgId,
    enterpriseId: o.enterprise?.id ?? null,
    teamName: o.team.name ?? null,
    mode: "byo",
    projectId: state.projectId,
    botUserId: o.bot_user_id ?? null,
    botTokenSecretId: tokenId,
    signingSecretId: app.signingSecretId,
    scopes: o.scope ?? null,
  });
  await recordAudit(createSqlExecutor(env.PLATFORM_DB), {
    actor: { subjectId: state.actor, subjectType: "user" },
    requestId: crypto.randomUUID(),
    orgId: state.orgId,
    projectId: state.projectId,
    type: "slack.installed",
    source: "slack-gateway-worker",
    subjectKind: "slack_installation",
    subjectId: `${app.apiAppId}:${o.team.id}`,
    payload: { mode: "byo", teamId: o.team.id, agent: agentPublicId },
  });
  if (state.returnTo) return Response.redirect(state.returnTo, 302);
  return page(`Installed. Mention the agent in a channel you invite it to, or send it a DM.`);
}
