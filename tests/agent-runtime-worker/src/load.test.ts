import { jest } from "@jest/globals";
import { writeFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { ThreadAgent, type SlackTurn } from "@agent-runtime-worker/thread-agent";
import type { Env } from "@agent-runtime-worker/env";
import { createAgentsRepository, createVault, kekRingFromEnv } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { d1Over, migratedDatabase } from "./sqlite-d1";
import { fakeAI } from "./fake-ai";
import { fakeState } from "./fake-do";

// agentdesk AD-24: load on the ThreadAgent FIFO. Many threads, each sent a
// burst of turns at once, as the gateway would hand them off; then every
// thread's alarm drains its queue concurrently. Measures the hand-off (the
// part of Slack's 3 s ack the runtime owns), queue depth, drain throughput,
// and that every turn is answered once, in order. In-process (Node, SQLite,
// a model that answers in MODEL_MS) — not Cloudflare; see load-test.md.
//
// CI runs a small size; LOAD=1 runs the report size; LOAD_REPORT=<file>
// writes the JSON summary.

const FULL = process.env.LOAD === "1";
const THREADS = FULL ? 200 : 20;
const TURNS = FULL ? 10 : 4;
const MODEL_MS = 20;
const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const PRJ = "cccccccc-0000-4000-8000-000000000003";
const KEK = Buffer.from(new Uint8Array(32).fill(8)).toString("base64");

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe(`ThreadAgent under load (AD-24): ${THREADS} threads × ${TURNS} turns`, () => {
  jest.setTimeout(300_000);

  it("hands off fast, answers every turn once and in order, and drains concurrently", async () => {
    const db: DatabaseSync = migratedDatabase();
    db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(PRJ, ORG, "Ops bot", "ops", "ops");
    const repo = createAgentsRepository(createSqlExecutor(d1Over(db) as never));
    await repo.updateDraft(ORG, PRJ, { systemPrompt: "You are {{bot_name}}.", params: { maxSteps: 2 } }, null);
    await repo.replaceGrants(ORG, PRJ, [], null);
    await repo.publishDraft(ORG, PRJ, []);
    const tokenId = await createVault(repo, kekRingFromEnv({ VAULT_KEK_V1: KEK })!).put(ORG, "slack_bot_token", "xoxb-load");
    const ai = fakeAI();
    const slowAI = { run: async (m: string, i: unknown) => (await sleep(MODEL_MS), ai.run(m, i)) };
    const env: Env = { ENVIRONMENT: "stage", PLATFORM_DB: d1Over(db) as unknown as D1Database, AI: slowAI as unknown as Ai, VAULT_KEK_V1: KEK, SLACK_API_URL: "https://slack.test/api/" };

    // Slack: every final edit records which thread got which answer.
    const finals = new Map<string, string[]>();
    const placeholders = new Map<string, string>();
    let ts = 1;
    const spy = jest.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const method = String(input).replace("https://slack.test/api/", "");
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (method === "chat.postMessage") {
        const id = `p${ts++}`;
        placeholders.set(id, body.thread_ts);
        return Response.json({ ok: true, ts: id });
      }
      if (method === "chat.update" && !String(body.text).endsWith(" …")) {
        const thread = placeholders.get(body.ts)!;
        finals.set(thread, [...(finals.get(thread) ?? []), String(body.text)]);
      }
      return Response.json({ ok: true, messages: [] });
    });

    try {
      const agents = await Promise.all(
        Array.from({ length: THREADS }, async () => {
          const { state } = fakeState();
          const agent = new ThreadAgent(state as never, env);
          await sleep(0);
          return agent;
        }),
      );
      const turn = (t: number, k: number): SlackTurn => ({
        orgId: ORG, projectId: PRJ, env: "prod", runs: "published", apiAppId: "A1", teamId: "T1", channelId: "C1",
        threadTs: `${t}.0`, eventTs: `${t}.${k + 1}`, slackUserId: "U1", text: `question ${k}`, botUserId: "B1", botTokenSecretId: tokenId,
      });

      // 1. The burst: every turn of every thread handed off at once.
      const handoff: number[] = [];
      const burstStart = performance.now();
      await Promise.all(
        agents.flatMap((agent, t) =>
          Array.from({ length: TURNS }, async (_, k) => {
            const s = performance.now();
            const r = await agent.fetch(new Request("https://t/turn", { method: "POST", body: JSON.stringify(turn(t, k)) }));
            handoff.push(performance.now() - s);
            expect(r.status).toBe(202);
          }),
        ),
      );
      const burstMs = performance.now() - burstStart;
      const depths = await Promise.all(agents.map(async (a) => ((await (await a.fetch(new Request("https://t/state"))).json()) as any).data.pending as number));

      // 2. The drain: every thread's alarm at once (Durable Objects run in parallel).
      const drainStart = performance.now();
      await Promise.all(agents.map((a) => a.alarm()));
      const drainMs = performance.now() - drainStart;

      // Every turn answered once, in the order it was sent.
      for (let t = 0; t < THREADS; t++) {
        expect((finals.get(`${t}.0`) ?? []).map((f) => f.split("\n")[0])).toEqual(Array.from({ length: TURNS }, (_, k) => `Echo: question ${k}`));
      }
      const left = await Promise.all(agents.map(async (a) => ((await (await a.fetch(new Request("https://t/state"))).json()) as any).data.pending as number));
      expect(left.every((n) => n === 0)).toBe(true);

      const total = THREADS * TURNS;
      const summary = {
        threads: THREADS,
        turnsPerThread: TURNS,
        totalTurns: total,
        modelMsPerCall: MODEL_MS,
        handoffMs: { p50: +pct(handoff, 50).toFixed(2), p95: +pct(handoff, 95).toFixed(2), p99: +pct(handoff, 99).toFixed(2), max: +Math.max(...handoff).toFixed(2) },
        burstMs: +burstMs.toFixed(1),
        queueDepth: { max: Math.max(...depths), mean: +(depths.reduce((a, b) => a + b, 0) / depths.length).toFixed(2) },
        drainMs: +drainMs.toFixed(1),
        turnsPerSecond: +((total / drainMs) * 1000).toFixed(1),
        runsRecorded: Number((db.prepare("SELECT COUNT(*) AS n FROM agent_runs").get() as { n: number }).n),
      };
      console.log(JSON.stringify(summary));
      if (process.env.LOAD_REPORT) writeFileSync(process.env.LOAD_REPORT, JSON.stringify(summary, null, 2));
      expect(summary.handoffMs.p95).toBeLessThan(500);
      expect(summary.queueDepth.max).toBe(TURNS);
      expect(summary.runsRecorded).toBe(total);
    } finally {
      spy.mockRestore();
    }
  });
});
