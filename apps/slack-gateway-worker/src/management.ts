import { createAgentsRepository, createSlackAdminRepository, createVault, kekRingFromEnv, type ManagementChannel, type SlackInstallation, type SlackPersonLink } from "@saas/db/agents";
import { createSqlExecutor, type SqlExecutor } from "@saas/db/d1";
import { actorOf, authorize, dispatch, fail, invalid, notFound, ok, parsePublicId, readJson, recordAudit, toPublicId, unauthenticated, unavailable, type Actor } from "@saas/worker-kit";
import type { Env } from "./env.js";

// agentdesk-slack-relay SR-2 — Slack accounts linked to agentdesk people and
// the org's private management channel (design §2–3).

export const MANAGEMENT_CHANNEL_NAME = "agentdesk-admins";
/** The scope that lets the shared app create a private channel and invite people. */
export const CHANNEL_SCOPE = "groups:write";

const ADMIN = /^\/v1\/organizations\/([^/]+)\/slack\/admin$/;
const CHANNEL = /^\/v1\/organizations\/([^/]+)\/slack\/management-channel$/;
const LINK = /^\/v1\/organizations\/([^/]+)\/slack\/links\/([^/]+)\/([^/]+)$/;
const TICKET = /^\/v1\/slack\/link-tickets\/(slk_[a-f0-9]{48})$/;

export function isManagementRoute(pathname: string): boolean {
  return [ADMIN, CHANNEL, LINK, TICKET].some((re) => re.test(pathname));
}

const slackApi = (env: Env) => (env.SLACK_API_URL ?? "https://slack.com/api/").replace(/\/?$/, "/");

export async function slackCall(env: Env, token: string, method: string, body: Record<string, unknown>): Promise<{ ok?: boolean; error?: string; [k: string]: unknown }> {
  const res = await fetch(`${slackApi(env)}${method}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
  });
  return (await res.json().catch(() => ({ ok: false, error: "bad_response" }))) as { ok?: boolean; error?: string };
}

export async function botToken(env: Env, db: SqlExecutor, inst: SlackInstallation): Promise<string | null> {
  const ring = kekRingFromEnv(env as unknown as Record<string, unknown>);
  if (!ring || !inst.botTokenSecretId) return null;
  return createVault(createAgentsRepository(db), ring).get(inst.orgId, inst.botTokenSecretId);
}

export const hasChannelScope = (inst: SlackInstallation) => (inst.scopes ?? "").split(",").includes(CHANNEL_SCOPE);

const personActor = (personId: string): Actor => ({ subjectId: personId, subjectType: "user" });

/** An org admin: the same check that guards the org's Slack connection. */
export const isOrgAdmin = (env: Env, orgId: string, personId: string, requestId: string = crypto.randomUUID()) =>
  authorize(env, personActor(personId), "provider_key.manage", { orgId }, requestId);

const intro = (consoleUrl: string | undefined) =>
  [
    "*This is agentdesk's management channel.*",
    "Requests that need an admin land here: agents created over MCP, tool and channel changes, and posting approvals. Approve or deny with the buttons, or open the request in agentdesk to review it.",
    "Only linked agentdesk admins' clicks count. To link your Slack account, type `/agent link`.",
    consoleUrl ? `Manage this channel in agentdesk: ${consoleUrl}` : "",
  ]
    .filter(Boolean)
    .join("\n");

/** Invite Slack users to a channel; people already in it are fine. */
async function invite(env: Env, token: string, channelId: string, users: string[]): Promise<void> {
  if (!users.length) return;
  const r = await slackCall(env, token, "conversations.invite", { channel: channelId, users: users.join(",") });
  if (!r.ok && r.error !== "already_in_channel" && users.length > 1) {
    // One bad id fails the whole call: retry one by one.
    for (const u of users) await slackCall(env, token, "conversations.invite", { channel: channelId, users: u });
  }
}

/**
 * The org's management channel: made private by the app the first time
 * (agentdesk-admins, or -2… when taken), with the given people invited.
 * When it exists already, the people are invited to it.
 */
export async function ensureManagementChannel(env: Env, db: SqlExecutor, inst: SlackInstallation, inviteSlackIds: string[]): Promise<ManagementChannel | null> {
  const repo = createSlackAdminRepository(db);
  const token = await botToken(env, db, inst);
  if (!token) return null;
  const existing = await repo.managementChannel(inst.orgId);
  if (existing) {
    if (existing.teamId === inst.teamId) await invite(env, token, existing.channelId, inviteSlackIds);
    return existing;
  }
  if (!hasChannelScope(inst)) return null;
  for (let n = 1; n <= 5; n++) {
    const name = n === 1 ? MANAGEMENT_CHANNEL_NAME : `${MANAGEMENT_CHANNEL_NAME}-${n}`;
    const r = await slackCall(env, token, "conversations.create", { name, is_private: true });
    if (r.ok) {
      const channelId = String((r.channel as { id?: string })?.id ?? "");
      if (!channelId) return null;
      await invite(env, token, channelId, inviteSlackIds);
      await slackCall(env, token, "chat.postMessage", { channel: channelId, text: intro(env.CONSOLE_URL) });
      return repo.setManagementChannel({ orgId: inst.orgId, teamId: inst.teamId, channelId, name, createdByApp: true });
    }
    if (r.error !== "name_taken") {
      console.error("slack-gateway: could not create the management channel", r.error);
      return null;
    }
  }
  return null;
}

/** The person who installed the app is linked to the Slack user who approved it, and gets the channel. */
export async function onInstalled(env: Env, db: SqlExecutor, inst: SlackInstallation, installer: { slackUserId: string | null; personId: string }): Promise<void> {
  if (installer.slackUserId) {
    await createSlackAdminRepository(db).linkPerson({ orgId: inst.orgId, teamId: inst.teamId, slackUserId: installer.slackUserId, personId: installer.personId });
  }
  await ensureManagementChannel(env, db, inst, installer.slackUserId ? [installer.slackUserId] : []);
}

/** A one-time link for a Slack user to link themselves in the console. */
export async function linkOffer(env: Env, db: SqlExecutor, inst: SlackInstallation, slackUserId: string): Promise<string | null> {
  if (!env.CONSOLE_URL) return null;
  const token = await createSlackAdminRepository(db).createTicket({ orgId: inst.orgId, teamId: inst.teamId, slackUserId });
  return `${env.CONSOLE_URL.replace(/\/$/, "")}/slack/link?t=${token}`;
}

/** `/agent link` */
export async function handleLinkCommand(env: Env, inst: SlackInstallation, slackUserId: string): Promise<Response> {
  if (!env.PLATFORM_DB) return Response.json({ response_type: "ephemeral", text: "agentdesk is not available right now." });
  const db = createSqlExecutor(env.PLATFORM_DB);
  const linked = await createSlackAdminRepository(db).linkOf(inst.teamId, slackUserId);
  const url = await linkOffer(env, db, inst, slackUserId);
  if (!url) return Response.json({ response_type: "ephemeral", text: "Linking is not set up in this environment." });
  const lead = linked ? "Your Slack account is already linked. To link it to someone else instead," : "To link your Slack account to your agentdesk account,";
  return Response.json({ response_type: "ephemeral", text: `${lead} open this link within 15 minutes while signed in to agentdesk: ${url}` });
}

const publicLink = (l: SlackPersonLink) => ({ teamId: l.teamId, slackUserId: l.slackUserId, person: l.personId, linkedAt: l.linkedAt });
const publicChannel = (c: ManagementChannel | null) => (c ? { teamId: c.teamId, channelId: c.channelId, name: c.name, createdByApp: c.createdByApp, updatedAt: c.updatedAt } : null);

/** The authenticated routes (through api-edge). */
export async function handleManagement(request: Request, env: Env, requestId: string): Promise<Response> {
  const actor = actorOf(request);
  if (!actor) return unauthenticated(requestId);
  if (!env.PLATFORM_DB) return unavailable(requestId);
  const db = createSqlExecutor(env.PLATFORM_DB);
  const repo = createSlackAdminRepository(db);
  const agents = createAgentsRepository(db);
  const member = (orgId: string) => authorize(env, actor, "project.list", { orgId }, requestId);
  const admin = (orgId: string) => authorize(env, actor, "provider_key.manage", { orgId }, requestId);

  return dispatch(
    request,
    [
      [
        "GET",
        ADMIN,
        async (m) => {
          const orgId = parsePublicId(m[1], "org");
          if (!orgId || !(await member(orgId))) return notFound(requestId);
          const [isAdmin, links, channel, installs] = await Promise.all([admin(orgId), repo.listLinks(orgId), repo.managementChannel(orgId), agents.listInstallations(orgId)]);
          const shared = installs.filter((i) => i.status === "active" && i.mode === "shared");
          return ok(
            {
              managementChannel: publicChannel(channel),
              // The app can make the channel only once the workspace granted the scope (reinstall).
              needsReinstall: shared.length > 0 && !shared.some(hasChannelScope),
              isAdmin,
              links: links.filter((l) => isAdmin || l.personId === actor.subjectId).map((l) => ({ ...publicLink(l), you: l.personId === actor.subjectId })),
            },
            requestId,
          );
        },
      ],
      [
        "PUT",
        CHANNEL,
        async (m) => {
          const orgId = parsePublicId(m[1], "org");
          if (!orgId || !(await admin(orgId))) return notFound(requestId);
          const body = await readJson<{ teamId?: string; channelId?: string }>(request);
          const inst = (await agents.listInstallations(orgId)).find((i) => i.status === "active" && i.mode === "shared" && (!body?.teamId || i.teamId === body.teamId));
          if (!inst) return invalid(requestId, { teamId: ["a Slack workspace connected with the shared app"] });
          let channel: ManagementChannel | null;
          if (body?.channelId) {
            if (!/^[CG][A-Z0-9]{4,}$/.test(body.channelId)) return invalid(requestId, { channelId: ["a channel id (C…)"] });
            const token = await botToken(env, db, inst);
            const info = token ? await slackCall(env, token, "conversations.info", { channel: body.channelId }) : null;
            const c = info?.channel as { is_private?: boolean; is_member?: boolean; name?: string } | undefined;
            if (!info?.ok || !c) return invalid(requestId, { channelId: ["agentdesk cannot see that channel: invite the app to it first"] });
            if (!c.is_private) return invalid(requestId, { channelId: ["the management channel must be private"] });
            channel = await repo.setManagementChannel({ orgId, teamId: inst.teamId, channelId: body.channelId, name: c.name ?? null, createdByApp: false });
          } else {
            // Make it again (it was archived, or never made): forget the old one first.
            await db.execute(`DELETE FROM org_management_channels WHERE org_id = $1`, [orgId]);
            const admins = [];
            for (const l of await repo.listLinks(orgId)) if (l.teamId === inst.teamId && (await isOrgAdmin(env, orgId, l.personId, requestId))) admins.push(l.slackUserId);
            channel = await ensureManagementChannel(env, db, inst, admins);
            if (!channel) return fail("slack_scope_missing", "agentdesk could not create the channel: reinstall the Slack app to grant it groups:write", 409, requestId);
          }
          await recordAudit(db, { actor, requestId, orgId, type: "slack.management_channel.set", source: "slack-gateway-worker", subjectKind: "slack_channel", subjectId: `${channel.teamId}:${channel.channelId}`, payload: { createdByApp: channel.createdByApp } });
          return ok(publicChannel(channel), requestId);
        },
      ],
      [
        "DELETE",
        LINK,
        async (m) => {
          const orgId = parsePublicId(m[1], "org");
          const teamId = decodeURIComponent(m[2]!);
          const slackUserId = decodeURIComponent(m[3]!);
          if (!orgId || !(await member(orgId))) return notFound(requestId);
          const link = await repo.linkOf(teamId, slackUserId);
          if (!link || link.orgId !== orgId) return notFound(requestId);
          if (link.personId !== actor.subjectId && !(await admin(orgId))) return notFound(requestId);
          await repo.unlink(orgId, teamId, slackUserId);
          await recordAudit(db, { actor, requestId, orgId, type: "slack.person.unlinked", source: "slack-gateway-worker", subjectKind: "slack_user", subjectId: `${teamId}:${slackUserId}`, payload: {} });
          return ok({ teamId, slackUserId, unlinked: true }, requestId);
        },
      ],
      [
        "GET",
        TICKET,
        async (m) => {
          const t = await repo.peekTicket(m[1]!);
          if (!t || !(await member(t.orgId))) return fail("link_expired", "This link expired or was already used. Type /agent link in Slack for a new one.", 410, requestId);
          const inst = (await agents.listInstallations(t.orgId)).find((i) => i.teamId === t.teamId);
          return ok({ org: toPublicId("org", t.orgId), teamId: t.teamId, teamName: inst?.teamName ?? null, slackUserId: t.slackUserId, expiresAt: t.expiresAt }, requestId);
        },
      ],
      [
        "POST",
        TICKET,
        async (m) => {
          const peek = await repo.peekTicket(m[1]!);
          // Only a member of the org that owns the workspace can link into it.
          if (!peek || !(await member(peek.orgId))) return fail("link_expired", "This link expired or was already used. Type /agent link in Slack for a new one.", 410, requestId);
          const t = await repo.takeTicket(m[1]!);
          if (!t) return fail("link_expired", "This link expired or was already used. Type /agent link in Slack for a new one.", 410, requestId);
          const link = await repo.linkPerson({ orgId: t.orgId, teamId: t.teamId, slackUserId: t.slackUserId, personId: actor.subjectId });
          await recordAudit(db, { actor, requestId, orgId: t.orgId, type: "slack.person.linked", source: "slack-gateway-worker", subjectKind: "slack_user", subjectId: `${t.teamId}:${t.slackUserId}`, payload: {} });
          // An admin joins the management channel when they link.
          const isAdmin = await admin(t.orgId);
          if (isAdmin) {
            const inst = (await agents.listInstallations(t.orgId)).find((i) => i.teamId === t.teamId && i.status === "active");
            if (inst) await ensureManagementChannel(env, db, inst, [t.slackUserId]);
          }
          return ok({ ...publicLink(link), org: toPublicId("org", t.orgId), invitedToManagementChannel: isAdmin }, requestId);
        },
      ],
    ],
    requestId,
  );
}

/**
 * SR-3: Approve / Deny on an approval card in the management channel. The
 * click counts only as a linked person of this org; agent-mcp-worker decides
 * who of them may (the connector or an admin) and edits the card.
 */
export async function handleApprovalCardClick(env: Env, inst: SlackInstallation, payload: { user?: { id?: string }; response_url?: string }, action: { action_id?: string; value?: string }): Promise<void> {
  const user = payload.user?.id;
  if (!user || !env.PLATFORM_DB) return;
  let approvalId: string | null = null;
  try {
    const v = JSON.parse(action.value ?? "{}") as { a?: unknown };
    approvalId = typeof v.a === "string" && /^[0-9a-f-]{36}$/.test(v.a) ? v.a : null;
  } catch {
    approvalId = null;
  }
  if (!approvalId) return;
  const tell = (text: string) => respondPrivately(payload.response_url, text);
  const db = createSqlExecutor(env.PLATFORM_DB);
  const link = await createSlackAdminRepository(db).linkOf(inst.teamId, user);
  if (!link || link.orgId !== inst.orgId) {
    const url = await linkOffer(env, db, inst, user);
    return tell(url ? `Your Slack account is not linked to agentdesk, so your click wasn't counted. Link it here (15 minutes), then click again: ${url}` : "Your Slack account is not linked to agentdesk, so your click wasn't counted.");
  }
  if (!env.AGENT_MCP_APPROVALS) return tell("Approving from Slack is not available right now; use agentdesk.");
  const d = await env.AGENT_MCP_APPROVALS.decide({ orgId: inst.orgId, approvalId, approved: action.action_id === "agentdesk_mcp_approve", personSubject: link.personId });
  if (!d.ok) return tell(d.message);
}

async function respondPrivately(url: string | undefined, text: string): Promise<void> {
  if (!url || !/^https:\/\/hooks\.slack\.com\//.test(url)) return;
  await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text }) }).catch(() => undefined);
}
