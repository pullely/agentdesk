import { jest } from "@jest/globals";
import type { DatabaseSync } from "node:sqlite";
import { ThreadAgent, type SlackTurn } from "@agent-runtime-worker/thread-agent";
import type { Env } from "@agent-runtime-worker/env";
import { builtinTools } from "@saas/agent-core";
import { clickTurnText } from "@saas/agent-core/prompts";
import { createAgentsRepository, createPromptsRepository, createVault, kekRingFromEnv } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { d1Over, migratedDatabase } from "./sqlite-d1";
import { fakeState } from "./fake-do";

// agentdesk AD-43: the agent asks with buttons (askChoice), its turn stops,
// and the click comes back as the thread's next turn, which it acts on.

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const PRJ = "cccccccc-0000-4000-8000-000000000003";
const KEK = Buffer.from(new Uint8Array(32).fill(9)).toString("base64");
const text = (c: unknown): string => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p: any) => p?.text ?? "").join("") : "");

/** A model that asks once with buttons, then answers the click by echoing it. */
function choosingAI() {
  const calls: { tools: string[]; lastUser: string }[] = [];
  return {
    calls,
    async run(_m: string, inputs: any) {
      const messages: any[] = inputs?.messages ?? [];
      const lastUser = text([...messages].reverse().find((m) => m.role === "user")?.content);
      calls.push({ tools: (inputs?.tools ?? []).map((t: any) => t?.function?.name ?? t?.name), lastUser });
      if (lastUser.startsWith("[button]")) return { choices: [{ message: { role: "assistant", content: `Acting on: ${lastUser}` }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
      const args = { question: "Refund order 42?", options: [{ label: "Approve", value: "approve", style: "primary" }, { label: "Decline", value: "decline" }], only: ["U0123ABCD"] };
      return {
        choices: [{ message: { role: "assistant", content: "", tool_calls: [{ id: `c${calls.length}`, type: "function", function: { name: "askChoice", arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      };
    },
  };
}

async function setup() {
  const db: DatabaseSync = migratedDatabase();
  db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(PRJ, ORG, "Ops bot", "ops", "ops");
  const repo = createAgentsRepository(createSqlExecutor(d1Over(db) as never));
  await repo.updateDraft(ORG, PRJ, { systemPrompt: "You are {{bot_name}}.", params: { maxSteps: 5 } }, null);
  await repo.replaceGrants(ORG, PRJ, [{ serverId: "builtin", toolName: "askChoice", mode: "allow" }], null);
  await repo.publishDraft(ORG, PRJ, await repo.listGrants(ORG, PRJ));
  const tokenId = await createVault(repo, kekRingFromEnv({ VAULT_KEK_V1: KEK })!).put(ORG, "slack_bot_token", "xoxb-t");
  const ai = choosingAI();
  const env: Env = { ENVIRONMENT: "stage", PLATFORM_DB: d1Over(db) as unknown as D1Database, AI: ai as unknown as Ai, VAULT_KEK_V1: KEK, SLACK_API_URL: "https://slack.test/api/" };
  const posts: any[] = [];
  const updates: any[] = [];
  let ts = 1;
  const spy = jest.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const method = String(input).replace("https://slack.test/api/", "");
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (method === "chat.postMessage") {
      posts.push(body);
      return Response.json({ ok: true, ts: `9.${ts++}` });
    }
    if (method === "chat.update") updates.push(body);
    return Response.json({ ok: true, messages: [] });
  });
  const { state } = fakeState();
  const agent = new ThreadAgent(state as never, env);
  const turn = (text: string, eventTs: string, user = "U1"): SlackTurn => ({ orgId: ORG, projectId: PRJ, env: "prod", runs: "published", apiAppId: "A1", teamId: "T1", channelId: "C1", threadTs: "5.0", eventTs, slackUserId: user, text, botUserId: "B1", botTokenSecretId: tokenId });
  const send = async (t: SlackTurn) => {
    expect((await agent.fetch(new Request("https://t/turn", { method: "POST", body: JSON.stringify(t) }))).status).toBe(202);
    await agent.alarm();
  };
  return { db, ai, posts, updates, send, turn, prompts: createPromptsRepository(createSqlExecutor(d1Over(db) as never)), restore: () => spy.mockRestore() };
}

describe("askChoice: the agent asks with buttons (AD-43)", () => {
  it("posts the question with buttons, stops the turn, and acts on the click as the next turn", async () => {
    const t = await setup();
    try {
      await t.send(t.turn("<@B1> can I get a refund for order 42?", "5.0"));
      // One model call: the question ended the turn.
      expect(t.ai.calls).toHaveLength(1);
      expect(t.ai.calls[0]!.tools).toContain("askChoice");
      const question = t.posts.find((p) => p.blocks);
      expect(question).toMatchObject({ channel: "C1", thread_ts: "5.0" });
      expect(JSON.stringify(question.blocks)).toMatch(/agentdesk_prompt_0.*agentdesk_prompt_1/);
      expect(JSON.stringify(question.blocks)).toContain("Only <@U0123ABCD> can answer");
      const row = t.db.prepare("SELECT id, asked_by, message_ts, thread_ts, status FROM agent_prompts").get() as any;
      expect(row).toMatchObject({ asked_by: `turn:${ORG}:${PRJ}:T1:C1:5.0`, message_ts: question && "9.2", thread_ts: "5.0", status: "open" });
      expect(t.updates.at(-1).text).toMatch(/^_Waiting for an answer to the question below._/);

      // The gateway hands the click over as a turn (AD-42); the agent acts on it.
      const click = clickTurnText({ user: "U1", label: "Approve", value: "approve", question: "Refund order 42?" });
      await t.send(t.turn(click, "6.0"));
      expect(t.ai.calls).toHaveLength(2);
      expect(t.ai.calls[1]!.lastUser).toBe(click);
      expect(t.updates.at(-1).text).toContain('Acting on: [button] <@U1> chose "Approve"');
    } finally {
      t.restore();
    }
  });

  it("off Slack (the playground) it posts nothing and returns the question as text", async () => {
    const tools = await builtinTools({ granted: ["askChoice"] });
    const out = await (tools.askChoice as any).execute({ question: "Pick one", options: [{ label: "A" }, { label: "B" }] }, { toolCallId: "x", messages: [] });
    expect(out).toMatchObject({ asked: false, question: "Pick one", options: ["A", "B"] });
  });
});
