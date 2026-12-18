import { jest } from "@jest/globals";
import type { DatabaseSync } from "node:sqlite";
import worker from "@agent-mcp-worker/index";
import { recoverLeakedArguments } from "@agent-mcp-worker/tools";
import type { Env } from "@agent-mcp-worker/env";
import { sha256Hex } from "@agent-mcp-worker/mcp";
import { createAgentMcpRepository, createAgentsRepository, createPromptsRepository, createVault, kekRingFromEnv } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { d1Over, migratedDatabase } from "./sqlite-d1";

// agentdesk AD-44: an MCP client asks with buttons; the click comes back only
// to the connection that asked (prompt_status, inbox_list kind:action).

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const PRJ = "cccccccc-0000-4000-8000-000000000003";
const PERSON = "eeeeeeee-0000-4000-8000-000000000005";
const KEK = Buffer.from(new Uint8Array(32).fill(4)).toString("base64");

async function setup() {
  const db: DatabaseSync = migratedDatabase();
  db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(PRJ, ORG, "Ops bot", "ops", "ops");
  const sql = () => createSqlExecutor(d1Over(db) as never);
  const repo = createAgentsRepository(sql());
  const mcp = createAgentMcpRepository(sql());
  const prompts = createPromptsRepository(sql());
  const tokenId = await createVault(repo, kekRingFromEnv({ VAULT_KEK_V1: KEK })!).put(ORG, "slack_bot_token", "xoxb-shared");
  await repo.upsertInstallation({ apiAppId: "ASHARED1", teamId: "T1", orgId: ORG, enterpriseId: null, teamName: "Acme", mode: "shared", projectId: null, botUserId: "UBOT", botTokenSecretId: tokenId, signingSecretId: null, scopes: "" });
  await repo.replaceBindings(ORG, PRJ, [{ teamId: "T1", channelId: "C1", runs: "published", trigger: "mention", commandSlug: null }]);
  await mcp.setCapabilities(ORG, PRJ, { "slack.post": "allow" });
  const policy = { fetch: jest.fn(async () => Response.json({ data: { allow: true } })) } as unknown as Fetcher;
  const membership = { fetch: jest.fn(async () => Response.json({ data: { memberships: [] } })) } as unknown as Fetcher;
  const env: Env = { ENVIRONMENT: "stage", PUBLIC_HOST: "mcp.test", PLATFORM_DB: d1Over(db) as unknown as D1Database, MEMBERSHIP_WORKER: membership, POLICY_WORKER: policy, VAULT_KEK_V1: KEK, SLACK_API_URL: "https://slack.test/api/" };
  const slack: { method: string; body: any }[] = [];
  const spy = jest.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const method = String(input).replace("https://slack.test/api/", "");
    slack.push({ method, body: JSON.parse(String(init?.body ?? "{}")) });
    return Response.json({ ok: true, ts: "77.1" });
  });
  const connect = async (name: string) => {
    const key = `adk_${crypto.randomUUID().replace(/-/g, "")}`;
    await mcp.createClient({ orgId: ORG, name, kind: "key", grantedBy: PERSON, allAgents: false, secretHash: await sha256Hex(key), keyPrefix: key.slice(0, 10), agents: [PRJ] });
    return key;
  };
  return { db, prompts, env, slack, connect, restore: () => spy.mockRestore() };
}

let nextId = 1;
const call = async (env: Env, key: string, name: string, args: Record<string, unknown> = {}) => {
  const res = await worker.fetch(
    new Request("https://mcp.test/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }) }),
    env,
  );
  const c = ((await res.json()) as any).result;
  let value: any = c.content[0].text;
  try {
    value = JSON.parse(value);
  } catch {
    /* text */
  }
  return { isError: c.isError as boolean, value };
};

describe("MCP questions with buttons (AD-44)", () => {
  it("message_post with buttons asks; the click comes back to that connection only", async () => {
    const t = await setup();
    try {
      const claude = await t.connect("Claude");
      const other = await t.connect("Other");
      const posted = await call(t.env, claude, "message_post", { channel: "C1", text: "Ship the release today?", buttons: [{ label: "Ship it", value: "ship", style: "primary" }, { label: "Wait", value: "wait" }], only: ["U0123ABCD"] });
      expect(posted.isError).toBe(false);
      expect(posted.value.prompt).toMatch(/^mpr_/);
      const sent = t.slack.find((s) => s.method === "chat.postMessage")!.body;
      expect(JSON.stringify(sent.blocks)).toMatch(/agentdesk_prompt_0.*agentdesk_prompt_1/);
      expect(JSON.stringify(sent.blocks)).toContain("via Claude (MCP)");

      const open = await call(t.env, claude, "prompt_status", { id: posted.value.prompt, wait_seconds: 0 });
      expect(open.value).toMatchObject({ status: "open", question: "Ship the release today?" });

      // The click (the gateway answers it, AD-42).
      const id = (t.db.prepare("SELECT id FROM agent_prompts").get() as { id: string }).id;
      await t.prompts.answerPrompt(id, { index: 0, label: "Ship it", value: "ship", by: "U0123ABCD" });
      const done = await call(t.env, claude, "prompt_status", { id: posted.value.prompt, wait_seconds: 0 });
      expect(done.value).toMatchObject({ status: "answered", answer: { label: "Ship it", value: "ship" }, answered_by: "U0123ABCD" });
      const inbox = await call(t.env, claude, "inbox_list", { kind: "action" });
      expect(inbox.value).toEqual([expect.objectContaining({ kind: "action", prompt: posted.value.prompt, status: "answered", answer: { label: "Ship it", value: "ship" } })]);

      // Another connection cannot read it, cancel it, or see it in its inbox.
      expect((await call(t.env, other, "prompt_status", { id: posted.value.prompt })).value).toMatch(/No such question/);
      expect((await call(t.env, other, "prompt_cancel", { id: posted.value.prompt })).value).toMatch(/No such question/);
      expect((await call(t.env, other, "inbox_list", { kind: "action" })).value).toEqual([]);
    } finally {
      t.restore();
    }
  });

  it("buttons, only and expires_in_minutes sent as JSON text (a stale client schema) still ask (AD-46)", async () => {
    const t = await setup();
    try {
      const claude = await t.connect("Claude");
      const before = Date.now();
      const posted = await call(t.env, claude, "message_post", { channel: "C1", text: "Which colour?", buttons: '["Red","Blue"]', only: '["U0123ABCD"]', expires_in_minutes: "60" });
      expect(posted.isError).toBe(false);
      expect(posted.value.prompt).toMatch(/^mpr_/);
      const row = t.db.prepare("SELECT options_json, allowed_users_json, expires_at FROM agent_prompts").get() as { options_json: string; allowed_users_json: string; expires_at: string };
      expect(JSON.parse(row.options_json).map((o: { label: string }) => o.label)).toEqual(["Red", "Blue"]);
      expect(JSON.parse(row.allowed_users_json)).toEqual(["U0123ABCD"]);
      const minutes = (Date.parse(row.expires_at) - before) / 60_000;
      expect(minutes).toBeGreaterThan(59);
      expect(minutes).toBeLessThan(61);
      // Text that is not a list is still refused.
      expect((await call(t.env, claude, "message_post", { channel: "C1", text: "Bad", buttons: "Red, Blue" })).value).toMatch(/buttons: give 2–5 options/);
    } finally {
      t.restore();
    }
  });

  it("buttons a model wrote into the text as markup are taken back out and still ask", async () => {
    const t = await setup();
    try {
      const claude = await t.connect("Claude");
      // What a slipped tool call leaves: the text, a stray quote, then the next argument's tag and value.
      const tag = (name: string) => `<${"parameter"} name="${name}">`;
      const buttons = '[{"label": "Approve & send", "value": "approve", "style": "primary"}, {"label": "Request changes", "value": "revise"}, {"label": "Skip", "value": "skip", "style": "danger"}]';
      const text = `*Draft* v1\n\nHi Sam,\n\n<https://claude.ai/code/x|Claude chat>"\n${tag("buttons")}${buttons}`;
      const posted = await call(t.env, claude, "message_post", { channel: "C1", text, only: ["U0123ABCD"] });
      expect(posted.isError).toBe(false);
      expect(posted.value.prompt).toMatch(/^mpr_/);
      expect(posted.value.note).toMatch(/buttons/);
      const sent = t.slack.find((s) => s.method === "chat.postMessage")!.body;
      expect(sent.text).toBe("*Draft* v1\n\nHi Sam,\n\n<https://claude.ai/code/x|Claude chat>\n_via Claude (MCP)_");
      expect(JSON.stringify(sent.blocks)).toMatch(/agentdesk_prompt_0.*agentdesk_prompt_1.*agentdesk_prompt_2/);
      expect(JSON.stringify(sent.blocks)).not.toContain("parameter");
      const row = t.db.prepare("SELECT question, options_json, allowed_users_json FROM agent_prompts").get() as { question: string; options_json: string; allowed_users_json: string };
      expect(row.question.endsWith("|Claude chat>")).toBe(true);
      expect(JSON.parse(row.options_json).map((o: { value: string }) => o.value)).toEqual(["approve", "revise", "skip"]);
      expect(JSON.parse(row.allowed_users_json)).toEqual(["U0123ABCD"]);
    } finally {
      t.restore();
    }
  });

  it("leaked markup with closing tags and several arguments; unknown tags are left alone", () => {
    const tag = (name: string) => `<${"parameter"} name="${name}">`;
    const close = `</${"parameter"}>`;
    expect(recoverLeakedArguments(`Pick one${close}\n${tag("buttons")}["A","B"]${close}\n${tag("expires_in_minutes")}60${close}`, ["buttons", "expires_in_minutes"])).toEqual({
      text: "Pick one",
      args: { buttons: '["A","B"]', expires_in_minutes: "60" },
    });
    // A tag for something this tool does not take, or no tag at all: the text stays as it is.
    expect(recoverLeakedArguments(`See ${tag("query")}x`, ["buttons"])).toBeNull();
    expect(recoverLeakedArguments('He said "hi"', ["buttons"])).toBeNull();
  });

  it("prompt_status waits for a click that lands within the wait", async () => {
    const t = await setup();
    try {
      const claude = await t.connect("Claude");
      const posted = await call(t.env, claude, "message_post", { channel: "C1", text: "Pick one", buttons: ["A", "B"].map((label) => ({ label })) });
      const id = (t.db.prepare("SELECT id FROM agent_prompts").get() as { id: string }).id;
      setTimeout(() => void t.prompts.answerPrompt(id, { index: 1, label: "B", value: "B", by: "U0999ZZZZ" }), 1200);
      const started = Date.now();
      const r = await call(t.env, claude, "prompt_status", { id: posted.value.prompt, wait_seconds: 5 });
      expect(r.value).toMatchObject({ status: "answered", answer: { value: "B" } });
      expect(Date.now() - started).toBeLessThan(4500);
    } finally {
      t.restore();
    }
  }, 15000);

  it("prompt_cancel withdraws an open question and removes its buttons; bad buttons are refused", async () => {
    const t = await setup();
    try {
      const claude = await t.connect("Claude");
      const posted = await call(t.env, claude, "message_post", { channel: "C1", text: "Lunch?", buttons: [{ label: "Yes" }, { label: "No" }] });
      const r = await call(t.env, claude, "prompt_cancel", { id: posted.value.prompt });
      expect(r.value).toMatchObject({ status: "cancelled" });
      const update = t.slack.find((s) => s.method === "chat.update")!.body;
      expect(update).toMatchObject({ channel: "C1", ts: "77.1" });
      expect(JSON.stringify(update.blocks)).toContain("Withdrawn");
      expect((await call(t.env, claude, "prompt_status", { id: posted.value.prompt, wait_seconds: 0 })).value).toMatchObject({ status: "cancelled" });

      const bad = await call(t.env, claude, "message_post", { channel: "C1", text: "One?", buttons: [{ label: "Only" }] });
      expect(bad.isError).toBe(true);
      expect(bad.value).toMatch(/buttons: give 2–5 options/);
    } finally {
      t.restore();
    }
  });
});
