import { jest } from "@jest/globals";
import type { DatabaseSync } from "node:sqlite";
import worker, { McpApprovals } from "@agent-mcp-worker/index";
import type { Env } from "@agent-mcp-worker/env";
import { sha256Hex } from "@agent-mcp-worker/mcp";
import { requestLines } from "@agent-mcp-worker/approvals";
import { createAgentMcpRepository, createAgentsRepository, createSlackAdminRepository, createVault, kekRingFromEnv } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { d1Over, migratedDatabase } from "./sqlite-d1";

// agentdesk-slack-relay SR-3: every MCP approval is a card in the management
// channel; the connector or an org admin decides it, once, from Slack or the
// console, and the card shows the outcome.

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const PRJ = "cccccccc-0000-4000-8000-000000000003";
const CONNECTOR = "eeeeeeee-0000-4000-8000-000000000005";
const ADMIN = "ffffffff-0000-4000-8000-000000000006";
const MEMBER = "dddddddd-0000-4000-8000-000000000007";
const subject = (uuid: string) => `usr_${uuid.replace(/-/g, "")}`;
const KEK = Buffer.from(new Uint8Array(32).fill(4)).toString("base64");

async function setup(o: { channel?: boolean } = {}) {
  const db: DatabaseSync = migratedDatabase();
  db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(PRJ, ORG, "Ops bot", "ops", "ops");
  const sql = () => createSqlExecutor(d1Over(db) as never);
  const repo = createAgentsRepository(sql());
  const mcp = createAgentMcpRepository(sql());
  const links = createSlackAdminRepository(sql());
  const tokenId = await createVault(repo, kekRingFromEnv({ VAULT_KEK_V1: KEK })!).put(ORG, "slack_bot_token", "xoxb-shared");
  await repo.upsertInstallation({ apiAppId: "ASHARED1", teamId: "T1", orgId: ORG, enterpriseId: null, teamName: "Acme", mode: "shared", projectId: null, botUserId: "UBOT", botTokenSecretId: tokenId, signingSecretId: null, scopes: "groups:write" });
  await repo.replaceBindings(ORG, PRJ, [{ teamId: "T1", channelId: "C1", runs: "published", trigger: "mention", commandSlug: null }]);
  // Posting asks first, so a post becomes an approval.
  await mcp.setCapabilities(ORG, PRJ, { "slack.post": "approve" });
  if (o.channel !== false) await links.setManagementChannel({ orgId: ORG, teamId: "T1", channelId: "GADMIN1", name: "agentdesk-admins", createdByApp: true });
  await links.linkPerson({ orgId: ORG, teamId: "T1", slackUserId: "UADMIN", personId: subject(ADMIN) });
  // Policy: everyone may use the org; only ADMIN manages it.
  const policy = {
    fetch: jest.fn(async (_u: string, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body));
      return Response.json({ data: { allow: b.action !== "provider_key.manage" || b.subject.id === subject(ADMIN) } });
    }),
  } as unknown as Fetcher;
  const membership = { fetch: jest.fn(async () => Response.json({ data: { memberships: [] } })) } as unknown as Fetcher;
  const env: Env = { ENVIRONMENT: "stage", PUBLIC_HOST: "mcp.test", CONSOLE_URL: "https://console.test", PLATFORM_DB: d1Over(db) as unknown as D1Database, MEMBERSHIP_WORKER: membership, POLICY_WORKER: policy, VAULT_KEK_V1: KEK, SLACK_API_URL: "https://slack.test/api/" };
  const slack: { method: string; body: any }[] = [];
  const spy = jest.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const method = String(input).replace("https://slack.test/api/", "");
    slack.push({ method, body: JSON.parse(String(init?.body ?? "{}")) });
    return Response.json({ ok: true, ts: method === "chat.postMessage" ? `9.${slack.length}` : "1.1" });
  });
  const key = `adk_${crypto.randomUUID().replace(/-/g, "")}`;
  await mcp.createClient({ orgId: ORG, name: "Claude", kind: "key", grantedBy: CONNECTOR, allAgents: false, secretHash: await sha256Hex(key), keyPrefix: key.slice(0, 10), agents: [PRJ] });
  const post = async (text: string) => {
    const res = await worker.fetch(
      new Request("https://mcp.test/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "message_post", arguments: { channel: "C1", text } } }) }),
      env,
    );
    return JSON.parse(((await res.json()) as any).result.content[0].text);
  };
  const approvals = new McpApprovals({} as ExecutionContext, env);
  const approvalId = () => (db.prepare("SELECT id FROM agent_mcp_approvals ORDER BY requested_at DESC LIMIT 1").get() as { id: string }).id;
  return { db, env, slack, post, approvals, approvalId, restore: () => spy.mockRestore() };
}

describe("SR-3: approval cards", () => {
  it("an approval is posted as a card in the management channel, with Approve, Deny and Review", async () => {
    const t = await setup();
    try {
      const r = await t.post("Deploy finished");
      expect(r.status).toBe("waiting_for_approval");
      expect(r.message).toMatch(/or an org admin.*Slack management channel/);
      const card = t.slack.find((s) => s.method === "chat.postMessage" && s.body.channel === "GADMIN1")!.body;
      const text = JSON.stringify(card.blocks);
      expect(text).toContain("*Claude* (MCP) asks to run `message_post` on *Ops bot*");
      expect(text).toContain("Deploy finished");
      expect(text).toMatch(/agentdesk_mcp_approve.*agentdesk_mcp_deny/);
      const review = card.blocks.find((b: any) => b.type === "actions").elements.find((e: any) => e.url).url as string;
      expect(review).toMatch(/^https:\/\/console\.test\/review\/approval\?org=org_[a-f0-9]{32}&agent=prj_[a-f0-9]{32}&approval=mca_/);
      // Where the card is, so it can be edited later.
      expect(t.db.prepare("SELECT card_channel_id, card_ts FROM agent_mcp_approvals").get()).toEqual({ card_channel_id: "GADMIN1", card_ts: expect.stringMatching(/^9\./) });
    } finally {
      t.restore();
    }
  });

  it("an admin approves from Slack: the post goes out, the card shows who, a second click is refused", async () => {
    const t = await setup();
    try {
      await t.post("Deploy finished");
      const d = await t.approvals.decide({ orgId: ORG, approvalId: t.approvalId(), approved: true, personSubject: subject(ADMIN) });
      expect(d).toMatchObject({ ok: true, status: "approved" });
      expect(t.slack.some((s) => s.method === "chat.postMessage" && s.body.channel === "C1" && String(s.body.text).startsWith("Deploy finished"))).toBe(true);
      const update = t.slack.find((s) => s.method === "chat.update")!.body;
      expect(update).toMatchObject({ channel: "GADMIN1" });
      expect(JSON.stringify(update.blocks)).toContain("✅ Approved by <@UADMIN>");
      expect(t.db.prepare("SELECT status, decided_via FROM agent_mcp_approvals").get()).toEqual({ status: "approved", decided_via: "slack" });
      const again = await t.approvals.decide({ orgId: ORG, approvalId: t.approvalId(), approved: false, personSubject: subject(ADMIN) });
      expect(again).toMatchObject({ ok: false, code: "conflict" });
    } finally {
      t.restore();
    }
  });

  it("the connector may decide; anyone else who is not an admin may not", async () => {
    const t = await setup();
    try {
      await t.post("one");
      expect(await t.approvals.decide({ orgId: ORG, approvalId: t.approvalId(), approved: true, personSubject: subject(MEMBER) })).toMatchObject({ ok: false, code: "forbidden" });
      expect(t.db.prepare("SELECT status FROM agent_mcp_approvals").get()).toEqual({ status: "pending" });
      expect(await t.approvals.decide({ orgId: ORG, approvalId: t.approvalId(), approved: false, personSubject: subject(CONNECTOR) })).toMatchObject({ ok: true, status: "denied" });
      // A denial edits the card too, and posts nothing.
      expect(JSON.stringify(t.slack.find((s) => s.method === "chat.update")!.body.blocks)).toContain("❌ Denied by someone in agentdesk");
      expect(t.slack.some((s) => s.method === "chat.postMessage" && s.body.channel === "C1")).toBe(false);
    } finally {
      t.restore();
    }
  });

  it("the console's approve route follows the same rule: an admin who did not connect the client can approve", async () => {
    const t = await setup();
    try {
      await t.post("from the console");
      const res = await worker.fetch(
        new Request(`https://mcp.internal/v1/organizations/org_${ORG.replace(/-/g, "")}/agents/prj_${PRJ.replace(/-/g, "")}/mcp/approvals/mca_${t.approvalId().replace(/-/g, "")}`, {
          method: "POST",
          headers: { "x-actor-subject-id": subject(ADMIN), "x-actor-subject-type": "user", "content-type": "application/json" },
          body: JSON.stringify({ approved: true }),
        }),
        t.env,
      );
      expect(res.status).toBe(200);
      expect(t.db.prepare("SELECT status, decided_via FROM agent_mcp_approvals").get()).toEqual({ status: "approved", decided_via: "console" });
      expect(JSON.stringify(t.slack.find((s) => s.method === "chat.update")!.body.blocks)).toContain("Approved by <@UADMIN>");
    } finally {
      t.restore();
    }
  });

  it("without a management channel nothing is posted, and approving still works", async () => {
    const t = await setup({ channel: false });
    try {
      await t.post("quiet");
      expect(t.slack.some((s) => s.body.channel === "GADMIN1")).toBe(false);
      expect(await t.approvals.decide({ orgId: ORG, approvalId: t.approvalId(), approved: true, personSubject: subject(CONNECTOR) })).toMatchObject({ ok: true });
    } finally {
      t.restore();
    }
  });

  it("describes builder changes by their change lines", () => {
    expect(requestLines({ tool: "builder_tools_set", input: { change: ["+ getWeather (built-in): allow"] } })).toEqual(["+ getWeather (built-in): allow"]);
  });
});
