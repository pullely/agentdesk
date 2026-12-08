import { jest } from "@jest/globals";
import type { DatabaseSync } from "node:sqlite";
import worker from "@slack-gateway-worker/index";
import type { Env } from "@slack-gateway-worker/env";
import { clickTurnText, normalizeOnly, normalizeOptions, parsePromptValue, promptBlocks, promptButtonValue, promptExpiry, PromptInputError } from "@saas/agent-core/prompts";
import { slackSignature } from "@saas/agent-core/slack";
import { createAgentsRepository, createPromptsRepository, createVault, kekRingFromEnv } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { d1Over, migratedDatabase } from "./sqlite-d1";

// agentdesk AD-42: questions with buttons, and who gets the click (design §7c).

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const OTHER = "bbbbbbbb-0000-4000-8000-000000000002";
const PRJ = "cccccccc-0000-4000-8000-000000000003";
const KEK = Buffer.from(new Uint8Array(32).fill(5)).toString("base64");
const SECRET = "shared-signing-secret";
const HOOK = "https://hooks.slack.com/actions/T00001/1/abc";

async function setup() {
  const db: DatabaseSync = migratedDatabase();
  db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(PRJ, ORG, "Ops bot", "ops", "ops");
  const repo = createAgentsRepository(createSqlExecutor(d1Over(db) as never));
  const prompts = createPromptsRepository(createSqlExecutor(d1Over(db) as never));
  const tokenId = await createVault(repo, kekRingFromEnv({ VAULT_KEK_V1: KEK })!).put(ORG, "slack_bot_token", "xoxb-shared");
  await repo.upsertInstallation({ apiAppId: "ASHARED1", teamId: "T00001", orgId: ORG, enterpriseId: null, teamName: "Acme", mode: "shared", projectId: null, botUserId: "UBOT1", botTokenSecretId: tokenId, signingSecretId: null, scopes: "" });
  const turns: any[] = [];
  const runtime = { fetch: jest.fn(async (_u: string, init?: RequestInit) => (turns.push(JSON.parse(String(init?.body))), Response.json({ data: { queued: true } }, { status: 202 }))) } as unknown as Fetcher;
  const env: Env = { ENVIRONMENT: "stage", PUBLIC_HOST: "gw.test", PLATFORM_DB: d1Over(db) as unknown as D1Database, AGENT_RUNTIME: runtime, SLACK_APP_ID: "ASHARED1", SLACK_SIGNING_SECRET: SECRET, VAULT_KEK_V1: KEK, SLACK_API_URL: "https://slack.test/api/" } as Env;
  const replies: any[] = [];
  const spy = jest.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (String(input).startsWith("https://hooks.slack.com/")) replies.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true });
  });
  const ask = (o: { askedBy?: string; only?: string[]; expiresAt?: string; org?: string; team?: string } = {}) =>
    prompts.createPrompt({
      orgId: o.org ?? ORG,
      projectId: PRJ,
      teamId: o.team ?? "T00001",
      channelId: "C00001",
      threadTs: "100.1",
      question: "Refund order 42?",
      options: normalizeOptions([{ label: "Approve the refund", value: "approve", style: "primary" }, { label: "Decline", value: "decline" }]),
      allowedUsers: o.only ?? [],
      askedBy: o.askedBy ?? `turn:${ORG}:${PRJ}:T00001:C00001:100.1`,
      expiresAt: o.expiresAt ?? promptExpiry(60),
    });
  return { db, prompts, env, turns, replies, ask, restore: () => spy.mockRestore() };
}

const ctx = () => {
  const pending: Promise<unknown>[] = [];
  return { pending, waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext & { pending: Promise<unknown>[] };
};
async function click(env: Env, promptId: string, index: number, user = "U1", team = "T00001") {
  const body = new URLSearchParams({
    payload: JSON.stringify({ type: "block_actions", api_app_id: "ASHARED1", team: { id: team }, user: { id: user }, response_url: HOOK, actions: [{ action_id: `agentdesk_prompt_${index}`, value: promptButtonValue(promptId, index), action_ts: "200.5" }] }),
  }).toString();
  const ts = String(Math.floor(Date.now() / 1000));
  const c = ctx();
  const res = await worker.fetch(
    new Request("https://gw.test/slack/interactivity", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-slack-request-timestamp": ts, "x-slack-signature": await slackSignature(SECRET, ts, body) }, body }),
    env,
    c,
  );
  // The click is acked at once; its work finishes after.
  for (let i = 0; i < 5 && c.pending.length; i++) await Promise.all(c.pending.splice(0));
  return res;
}

describe("prompts: questions with buttons (AD-42)", () => {
  it("checks the options, the 'only' list and the expiry; a button carries only the prompt id and index", () => {
    expect(() => normalizeOptions(["only one"])).toThrow(PromptInputError);
    expect(() => normalizeOptions(["a", "b", "c", "d", "e", "f"])).toThrow(PromptInputError);
    expect(() => normalizeOptions(["x".repeat(76), "b"])).toThrow(/75/);
    expect(() => normalizeOptions(["Same", "Same"])).toThrow(/two options/);
    expect(normalizeOptions(["Yes", { label: "No", value: "n", style: "danger" }])).toEqual([{ label: "Yes", value: "Yes" }, { label: "No", value: "n", style: "danger" }]);
    expect(normalizeOnly(["<@U123ABC>", "nope", "W99XY"])).toEqual(["U123ABC", "W99XY"]);
    expect(Date.parse(promptExpiry(99999999, 0))).toBe(7 * 24 * 60 * 60_000);
    const id = "11111111-2222-4333-8444-555555555555";
    expect(parsePromptValue(promptButtonValue(id, 1))).toEqual({ promptId: id, index: 1 });
    expect(parsePromptValue('{"p":"x","i":0}')).toBeNull();
    const blocks = JSON.stringify(promptBlocks({ id, question: "Q?", options: [{ label: "A" }, { label: "B" }], allowedUsers: ["U1"] }));
    expect(blocks).toContain("agentdesk_prompt_0");
    expect(blocks).toContain("Only <@U1> can answer");
  });

  it("an agent's question: the click is answered once, the message shows who chose what, and the thread gets a turn", async () => {
    const t = await setup();
    try {
      const p = await t.ask();
      expect((await click(t.env, p.id, 0, "U7")).status).toBe(200);
      expect(await t.prompts.getPrompt(p.id)).toMatchObject({ status: "answered", answerValue: "approve", answeredBy: "U7" });
      expect(t.replies[0]).toMatchObject({ replace_original: true });
      expect(JSON.stringify(t.replies[0].blocks)).toContain("<@U7> chose *Approve the refund*");
      expect(t.turns).toHaveLength(1);
      expect(t.turns[0]).toMatchObject({ orgId: ORG, projectId: PRJ, channelId: "C00001", threadTs: "100.1", slackUserId: "U7", runs: "published" });
      expect(t.turns[0].text).toBe(clickTurnText({ user: "U7", label: "Approve the refund", value: "approve", question: "Refund order 42?" }));

      // A second click changes nothing and says so, privately.
      await click(t.env, p.id, 1, "U8");
      expect(await t.prompts.getPrompt(p.id)).toMatchObject({ answerValue: "approve", answeredBy: "U7" });
      expect(t.replies[1]).toMatchObject({ response_type: "ephemeral", replace_original: false, text: expect.stringMatching(/already answered/) });
      expect(t.turns).toHaveLength(1);
    } finally {
      t.restore();
    }
  });

  it("only the people named may answer; an expired question takes no click", async () => {
    const t = await setup();
    try {
      const p = await t.ask({ only: ["U1"] });
      await click(t.env, p.id, 0, "U2");
      expect(t.replies[0]).toMatchObject({ response_type: "ephemeral", text: expect.stringMatching(/for someone else/) });
      expect((await t.prompts.getPrompt(p.id))!.status).toBe("open");
      await click(t.env, p.id, 1, "U1");
      expect((await t.prompts.getPrompt(p.id))!.answerValue).toBe("decline");

      const old = await t.ask({ expiresAt: new Date(Date.now() - 1000).toISOString() });
      await click(t.env, old.id, 0, "U1");
      expect((await t.prompts.getPrompt(old.id))!.status).toBe("open");
      expect(t.replies.at(-1)).toMatchObject({ response_type: "ephemeral", text: expect.stringMatching(/expired/) });
    } finally {
      t.restore();
    }
  });

  it("an MCP client's question keeps the answer for that connection and starts no turn", async () => {
    const t = await setup();
    try {
      const p = await t.ask({ askedBy: "mcp:client-1" });
      await click(t.env, p.id, 1, "U3");
      expect(t.turns).toHaveLength(0);
      expect((await t.prompts.listAnswers(ORG, "mcp:client-1", "2000-01-01")).map((a) => [a.id, a.answerValue, a.answeredBy])).toEqual([[p.id, "decline", "U3"]]);
      expect(await t.prompts.listAnswers(ORG, "mcp:client-2", "2000-01-01")).toEqual([]);
    } finally {
      t.restore();
    }
  });

  it("a button cannot answer another tenant's or another workspace's question", async () => {
    const t = await setup();
    try {
      const other = await t.ask({ org: OTHER });
      await click(t.env, other.id, 0, "U1");
      const team = await t.ask({ team: "T99999" });
      await click(t.env, team.id, 0, "U1");
      expect((await t.prompts.getPrompt(other.id))!.status).toBe("open");
      expect((await t.prompts.getPrompt(team.id))!.status).toBe("open");
      expect(t.turns).toHaveLength(0);
      expect(t.replies).toHaveLength(0);
    } finally {
      t.restore();
    }
  });
});

describe("an answered prompt is an event for the agent's prompt jobs (agentdesk-agent-jobs JB-9)", () => {
  const jobsWorker = () => {
    const sent: any[] = [];
    return { sent, fetcher: { fetch: jest.fn(async (url: string, init?: RequestInit) => (sent.push({ url, body: JSON.parse(String(init?.body)) }), Response.json({ data: { accepted: true } }))) } as unknown as Fetcher };
  };

  it("the click goes to jobs-worker with the prompt, choice, user and time, when the agent has a prompt job", async () => {
    const t = await setup();
    try {
      t.db.prepare(`INSERT INTO agent_jobs (id, org_id, project_id, name, spec, has_prompt, created_by, updated_by) VALUES ('j1', ?, ?, 'on-approve', '{}', 1, 'user:u', 'user:u')`).run(ORG, PRJ);
      const jw = jobsWorker();
      const env = { ...t.env, JOBS_WORKER: jw.fetcher } as Env;
      const p = await t.ask({ askedBy: "mcp:dddddddd-0000-4000-8000-00000000000d" });
      await click(env, p.id, 0, "U7");
      expect(jw.sent).toHaveLength(1);
      expect(jw.sent[0].url).toBe("https://jobs-worker.internal/internal/jobs/event");
      const answered = await t.prompts.getPrompt(p.id);
      expect(jw.sent[0].body).toEqual({
        orgId: ORG,
        projectId: PRJ,
        kind: "prompt",
        facts: {
          kind: "prompt",
          prompt: `mpr_${p.id.replace(/-/g, "")}`,
          choice: "approve",
          by_user: "U7",
          by_name: null,
          at: answered!.answeredAt,
          asked_by: "mcc_dddddddd00004000800000000000000d",
        },
      });
      // A second click is closed: no second event.
      await click(env, p.id, 1, "U8");
      expect(jw.sent).toHaveLength(1);
    } finally {
      t.restore();
    }
  });

  it("an agent without a prompt job sends nothing", async () => {
    const t = await setup();
    try {
      const jw = jobsWorker();
      const p = await t.ask();
      await click({ ...t.env, JOBS_WORKER: jw.fetcher } as Env, p.id, 0);
      expect(jw.sent).toEqual([]);
    } finally {
      t.restore();
    }
  });
});
