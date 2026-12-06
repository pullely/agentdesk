import { jest } from "@jest/globals";
import type { DatabaseSync } from "node:sqlite";
import worker from "@slack-gateway-worker/index";
import { signState } from "@slack-gateway-worker/state";
import type { Env } from "@slack-gateway-worker/env";
import { slackSignature } from "@saas/agent-core/slack";
import { createAgentsRepository, createSlackAdminRepository, createVault, kekRingFromEnv } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { d1Over, migratedDatabase } from "./sqlite-d1";

// agentdesk-slack-relay SR-2: Slack accounts linked to people, and the
// org's private management channel made at onboarding.

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const OTHER = "bbbbbbbb-0000-4000-8000-000000000002";
const hex = (u: string) => u.replace(/-/g, "");
const KEK = Buffer.from(new Uint8Array(32).fill(5)).toString("base64");
const SECRET = "shared-signing-secret";
const ADMIN = "usr_00000000000040008000000000000009";
const MEMBER = "usr_0000000000004000800000000000000a";
const STRANGER = "usr_0000000000004000800000000000000b";

const ctx = () => ({ waitUntil() {}, passThroughOnException() {} }) as unknown as ExecutionContext;

async function setup(o: { scopes?: string; taken?: number } = {}) {
  const db: DatabaseSync = migratedDatabase();
  const repo = createAgentsRepository(createSqlExecutor(d1Over(db) as never));
  const links = createSlackAdminRepository(createSqlExecutor(d1Over(db) as never));
  // Policy: everyone in ORG is a member; only ADMIN manages it; STRANGER is in no org.
  const policy = {
    fetch: jest.fn(async (_u: string, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body));
      const who = b.subject.id as string;
      const allow = b.resource.orgId === ORG && who !== STRANGER && (b.action !== "provider_key.manage" || who === ADMIN);
      return Response.json({ data: { allow } });
    }),
  } as unknown as Fetcher;
  const membership = { fetch: jest.fn(async () => Response.json({ data: { memberships: [] } })) } as unknown as Fetcher;
  const env: Env = {
    ENVIRONMENT: "stage",
    PUBLIC_HOST: "gw.test",
    CONSOLE_URL: "https://console.test",
    PLATFORM_DB: d1Over(db) as unknown as D1Database,
    POLICY_WORKER: policy,
    MEMBERSHIP_WORKER: membership,
    SLACK_APP_ID: "ASHARED1",
    SLACK_SIGNING_SECRET: SECRET,
    SLACK_CLIENT_ID: "123.456",
    SLACK_CLIENT_SECRET: "client-secret",
    OAUTH_STATE_SECRET: "state-secret",
    VAULT_KEK_V1: KEK,
    SLACK_API_URL: "https://slack.test/api/",
  };
  const slack: { method: string; body: any }[] = [];
  let taken = o.taken ?? 0;
  const spy = jest.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const method = String(input).replace("https://slack.test/api/", "");
    const raw = String(init?.body ?? "");
    const body = method === "oauth.v2.access" ? Object.fromEntries(new URLSearchParams(raw)) : JSON.parse(raw || "{}");
    slack.push({ method, body });
    if (method === "oauth.v2.access") return Response.json({ ok: true, app_id: "ASHARED1", access_token: "xoxb-new", bot_user_id: "UBOT1", scope: o.scopes ?? "chat:write,groups:write", team: { id: "T00001", name: "Acme" }, authed_user: { id: "UINSTALL" } });
    if (method === "conversations.create") return taken-- > 0 ? Response.json({ ok: false, error: "name_taken" }) : Response.json({ ok: true, channel: { id: "GADMIN1", name: body.name } });
    if (method === "conversations.info") return Response.json({ ok: true, channel: { id: body.channel, name: "ops-admins", is_private: body.channel.startsWith("G"), is_member: true } });
    return Response.json({ ok: true, ts: "1.1" });
  });
  const install = () =>
    signState("state-secret", { orgId: ORG, actor: ADMIN, returnTo: null }).then((state) => worker.fetch(new Request(`https://gw.test/slack/oauth/callback?code=c1&state=${encodeURIComponent(state)}`), env, ctx()));
  const authed = (who: string, method: string, path: string, body?: unknown) =>
    worker.fetch(
      new Request(`https://gw.internal${path}`, {
        method,
        headers: { "x-actor-subject-id": who, "x-actor-subject-type": "user", "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      env,
      ctx(),
    );
  const command = async (text: string, user = "UMEMBER") => {
    const body = new URLSearchParams({ api_app_id: "ASHARED1", team_id: "T00001", user_id: user, channel_id: "C00001", command: "/agent", text }).toString();
    const ts = String(Math.floor(Date.now() / 1000));
    return worker.fetch(
      new Request("https://gw.test/slack/commands", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-slack-request-timestamp": ts, "x-slack-signature": await slackSignature(SECRET, ts, body) }, body }),
      env,
      ctx(),
    );
  };
  return { db, repo, links, env, slack, install, authed, command, restore: () => spy.mockRestore() };
}

const org = `/v1/organizations/org_${hex(ORG)}`;

describe("SR-2: Slack links and the management channel", () => {
  it("an install links the installer and makes a private agentdesk-admins channel with them in it", async () => {
    const t = await setup({ taken: 1 });
    try {
      expect((await t.install()).status).toBe(200);
      expect(await t.links.linkOf("T00001", "UINSTALL")).toMatchObject({ orgId: ORG, personId: ADMIN });
      const creates = t.slack.filter((s) => s.method === "conversations.create");
      // The first name was taken: the next one is used.
      expect(creates.map((c) => c.body)).toEqual([{ name: "agentdesk-admins", is_private: true }, { name: "agentdesk-admins-2", is_private: true }]);
      expect(t.slack.find((s) => s.method === "conversations.invite")!.body).toEqual({ channel: "GADMIN1", users: "UINSTALL" });
      expect(await t.links.managementChannel(ORG)).toMatchObject({ teamId: "T00001", channelId: "GADMIN1", name: "agentdesk-admins-2", createdByApp: true });
      // A second install does not make a second channel.
      await t.install();
      expect(t.slack.filter((s) => s.method === "conversations.create")).toHaveLength(2);
    } finally {
      t.restore();
    }
  });

  it("without groups:write there is no channel, and Settings says to reinstall", async () => {
    const t = await setup({ scopes: "chat:write" });
    try {
      await t.install();
      expect(await t.links.managementChannel(ORG)).toBeNull();
      expect(t.slack.some((s) => s.method === "conversations.create")).toBe(false);
      const admin = (await (await t.authed(ADMIN, "GET", `${org}/slack/admin`)).json()) as any;
      expect(admin.data).toMatchObject({ managementChannel: null, needsReinstall: true, isAdmin: true });
    } finally {
      t.restore();
    }
  });

  it("/agent link gives a one-time link; it links once, admins join the channel, other orgs cannot use it", async () => {
    const t = await setup();
    try {
      await t.install();
      const reply = (await (await t.command("link", "UMEMBER")).json()) as any;
      expect(reply.response_type).toBe("ephemeral");
      const url = new URL(/https:\/\/console\.test\S+/.exec(reply.text)![0]);
      expect(url.pathname).toBe("/slack/link");
      const ticket = url.searchParams.get("t")!;
      const path = `/v1/slack/link-tickets/${ticket}`;

      // Someone outside the org cannot see or use it.
      expect((await t.authed(STRANGER, "GET", path)).status).toBe(410);
      expect((await t.authed(STRANGER, "POST", path)).status).toBe(410);
      const peek = (await (await t.authed(MEMBER, "GET", path)).json()) as any;
      expect(peek.data).toMatchObject({ teamId: "T00001", teamName: "Acme", slackUserId: "UMEMBER" });

      const used = (await (await t.authed(MEMBER, "POST", path)).json()) as any;
      expect(used.data).toMatchObject({ slackUserId: "UMEMBER", person: MEMBER, invitedToManagementChannel: false });
      expect((await t.authed(MEMBER, "POST", path)).status).toBe(410);

      // An admin who links is invited to the management channel.
      const second = new URL(/https:\/\/console\.test\S+/.exec(((await (await t.command("link", "UADMIN2")).json()) as any).text)![0]).searchParams.get("t")!;
      t.slack.length = 0;
      const adminLink = (await (await t.authed(ADMIN, "POST", `/v1/slack/link-tickets/${second}`)).json()) as any;
      expect(adminLink.data.invitedToManagementChannel).toBe(true);
      expect(t.slack.find((s) => s.method === "conversations.invite")!.body).toEqual({ channel: "GADMIN1", users: "UADMIN2" });
      // Re-linking the admin replaced their earlier Slack user in this workspace.
      expect(await t.links.linkOf("T00001", "UINSTALL")).toBeNull();
    } finally {
      t.restore();
    }
  });

  it("a ticket expires after 15 minutes", async () => {
    const t = await setup();
    try {
      const token = await t.links.createTicket({ orgId: ORG, teamId: "T00001", slackUserId: "U1" }, Date.now() - 16 * 60_000);
      expect((await t.authed(MEMBER, "POST", `/v1/slack/link-tickets/${token}`)).status).toBe(410);
    } finally {
      t.restore();
    }
  });

  it("members see their own link, admins see all; only the person or an admin unlinks", async () => {
    const t = await setup();
    try {
      await t.install();
      await t.links.linkPerson({ orgId: ORG, teamId: "T00001", slackUserId: "UMEMBER", personId: MEMBER });
      const mine = (await (await t.authed(MEMBER, "GET", `${org}/slack/admin`)).json()) as any;
      expect(mine.data.links.map((l: any) => l.slackUserId)).toEqual(["UMEMBER"]);
      expect(mine.data.isAdmin).toBe(false);
      const all = (await (await t.authed(ADMIN, "GET", `${org}/slack/admin`)).json()) as any;
      expect(all.data.links.map((l: any) => l.slackUserId).sort()).toEqual(["UINSTALL", "UMEMBER"]);
      expect(all.data.managementChannel).toMatchObject({ channelId: "GADMIN1" });
      expect((await t.authed(MEMBER, "DELETE", `${org}/slack/links/T00001/UINSTALL`)).status).toBe(404);
      expect((await t.authed(MEMBER, "DELETE", `${org}/slack/links/T00001/UMEMBER`)).status).toBe(200);
      expect((await t.authed(ADMIN, "DELETE", `${org}/slack/links/T00001/UINSTALL`)).status).toBe(200);
    } finally {
      t.restore();
    }
  });

  it("an admin can point at another private channel, never a public one; members cannot", async () => {
    const t = await setup();
    try {
      await t.install();
      expect((await t.authed(MEMBER, "PUT", `${org}/slack/management-channel`, { channelId: "GOPS0001" })).status).toBe(404);
      expect((await t.authed(ADMIN, "PUT", `${org}/slack/management-channel`, { channelId: "COPEN001" })).status).toBe(422);
      const set = (await (await t.authed(ADMIN, "PUT", `${org}/slack/management-channel`, { channelId: "GOPS0001" })).json()) as any;
      expect(set.data).toMatchObject({ channelId: "GOPS0001", name: "ops-admins", createdByApp: false });
    } finally {
      t.restore();
    }
  });

  it("does not leak another org's channel", async () => {
    const t = await setup();
    try {
      await t.links.setManagementChannel({ orgId: OTHER, teamId: "T9", channelId: "GOTHER1", name: "x", createdByApp: true });
      const r = (await (await t.authed(ADMIN, "GET", `${org}/slack/admin`)).json()) as any;
      expect(r.data.managementChannel).toBeNull();
    } finally {
      t.restore();
    }
  });

  describe("SR-3: clicks on approval cards", () => {
    const click = async (t: Awaited<ReturnType<typeof setup>>, user: string, approve: boolean) => {
      const body = new URLSearchParams({
        payload: JSON.stringify({ type: "block_actions", api_app_id: "ASHARED1", team: { id: "T00001" }, user: { id: user }, response_url: "https://hooks.slack.com/actions/T1/1/x", actions: [{ action_id: approve ? "agentdesk_mcp_approve" : "agentdesk_mcp_deny", value: JSON.stringify({ a: "11111111-2222-4333-8444-555555555555" }) }] }),
      }).toString();
      const ts = String(Math.floor(Date.now() / 1000));
      const pending: Promise<unknown>[] = [];
      const c = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
      const res = await worker.fetch(new Request("https://gw.test/slack/interactivity", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-slack-request-timestamp": ts, "x-slack-signature": await slackSignature(SECRET, ts, body) }, body }), t.env, c);
      await Promise.all(pending);
      return res;
    };

    it("an unlinked clicker is offered a link and nothing is decided", async () => {
      const t = await setup();
      try {
        await t.install();
        const decide = jest.fn(async () => ({ ok: true as const, status: "approved" as const }));
        t.env.AGENT_MCP_APPROVALS = { decide };
        expect((await click(t, "USTRANGER", true)).status).toBe(200);
        expect(decide).not.toHaveBeenCalled();
        const reply = t.slack.find((s) => s.method.startsWith("https://hooks.slack.com"))!.body;
        expect(reply).toMatchObject({ response_type: "ephemeral", replace_original: false });
        expect(reply.text).toMatch(/not linked.*https:\/\/console\.test\/slack\/link\?t=slk_/);
      } finally {
        t.restore();
      }
    });

    it("a linked person's click is decided as them; a refusal is told privately", async () => {
      const t = await setup();
      try {
        await t.install();
        const decide = jest.fn(async (i: { approved: boolean }) => (i.approved ? { ok: true as const, status: "approved" as const } : { ok: false as const, code: "forbidden", message: "Only the person who connected Claude, or an org admin, can decide this." }));
        t.env.AGENT_MCP_APPROVALS = { decide } as never;
        await click(t, "UINSTALL", true);
        expect(decide).toHaveBeenCalledWith({ orgId: ORG, approvalId: "11111111-2222-4333-8444-555555555555", approved: true, personSubject: ADMIN });
        expect(t.slack.some((s) => s.method.startsWith("https://hooks.slack.com"))).toBe(false);
        await click(t, "UINSTALL", false);
        expect(t.slack.find((s) => s.method.startsWith("https://hooks.slack.com"))!.body.text).toMatch(/Only the person who connected Claude/);
      } finally {
        t.restore();
      }
    });
  });
});
