import { jest } from "@jest/globals";
import { writeFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import worker from "@slack-gateway-worker/index";
import type { Env } from "@slack-gateway-worker/env";
import { slackSignature } from "@saas/agent-core/slack";
import { createAgentsRepository, createVault, kekRingFromEnv } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { clearQuotaCache } from "@slack-gateway-worker/quota";
import { d1Over, migratedDatabase } from "./sqlite-d1";

// agentdesk AD-24: load on the Slack ingress. A burst of signed events
// across many channels, each verified (HMAC), resolved to its agent (D1),
// quota-checked (billing, cached), indexed (agent_inbox) and handed to the
// runtime, which here answers like a Durable Object persisting the turn
// (HANDOFF_MS). Measures the ack Slack waits for. In-process — see
// load-test.md. LOAD=1 for the report size; LOAD_REPORT=<file> for JSON.

const FULL = process.env.LOAD === "1";
const EVENTS = FULL ? 5000 : 300;
const CHANNELS = FULL ? 250 : 30;
const HANDOFF_MS = 5;
const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const PRJ = "cccccccc-0000-4000-8000-000000000003";
const KEK = Buffer.from(new Uint8Array(32).fill(5)).toString("base64");
const SECRET = "shared-signing-secret";
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))] ?? 0;
const ctx = () => ({ waitUntil: () => undefined, passThroughOnException() {} }) as unknown as ExecutionContext;

describe(`Slack ingress under load (AD-24): ${EVENTS} events over ${CHANNELS} channels`, () => {
  jest.setTimeout(300_000);
  beforeEach(() => clearQuotaCache());

  it("acks every event well inside Slack's 3 s and hands each off once", async () => {
    const db: DatabaseSync = migratedDatabase();
    db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(PRJ, ORG, "Ops bot", "ops", "ops");
    const repo = createAgentsRepository(createSqlExecutor(d1Over(db) as never));
    const tokenId = await createVault(repo, kekRingFromEnv({ VAULT_KEK_V1: KEK })!).put(ORG, "slack_bot_token", "xoxb-shared");
    await repo.upsertInstallation({ apiAppId: "ASHARED1", teamId: "T00001", orgId: ORG, enterpriseId: null, teamName: "Acme", mode: "shared", projectId: null, botUserId: "UBOT1", botTokenSecretId: tokenId, signingSecretId: null, scopes: "" });
    await repo.replaceBindings(ORG, PRJ, Array.from({ length: CHANNELS }, (_, i) => ({ teamId: "T00001", channelId: `C${String(i).padStart(5, "0")}`, runs: "published" as const, trigger: "mention" as const, commandSlug: null })));
    const handed: string[] = [];
    const runtime = { fetch: async (_u: string, init?: RequestInit) => (await new Promise((r) => setTimeout(r, HANDOFF_MS)), handed.push(JSON.parse(String(init?.body)).eventTs), Response.json({ data: { queued: true } }, { status: 202 })) } as unknown as Fetcher;
    let billingCalls = 0;
    const billing = { fetch: async () => (billingCalls++, Response.json({ data: { allowed: true, limitValue: null } })) } as unknown as Fetcher;
    const allow = { fetch: async () => Response.json({ data: { allow: true, memberships: [] } }) } as unknown as Fetcher;
    const env: Env = { ENVIRONMENT: "stage", PUBLIC_HOST: "gw.test", PLATFORM_DB: d1Over(db) as unknown as D1Database, AGENT_RUNTIME: runtime, BILLING_WORKER: billing, POLICY_WORKER: allow, MEMBERSHIP_WORKER: allow, SLACK_APP_ID: "ASHARED1", SLACK_SIGNING_SECRET: SECRET, VAULT_KEK_V1: KEK };

    const ts = String(Math.floor(Date.now() / 1000));
    const requests = await Promise.all(
      Array.from({ length: EVENTS }, async (_, i) => {
        const channel = `C${String(i % CHANNELS).padStart(5, "0")}`;
        const body = JSON.stringify({ type: "event_callback", api_app_id: "ASHARED1", team_id: "T00001", event_id: `Ev${i}`, event: { type: "app_mention", user: `U${i % 40}`, text: "<@UBOT1> status?", channel, ts: `${1000 + i}.000100` } });
        return { body, sig: await slackSignature(SECRET, ts, body) };
      }),
    );
    const acks: number[] = [];
    const started = performance.now();
    const statuses = await Promise.all(
      requests.map(async ({ body, sig }) => {
        const s = performance.now();
        const r = await worker.fetch(new Request("https://gw.test/slack/events", { method: "POST", headers: { "content-type": "application/json", "x-slack-request-timestamp": ts, "x-slack-signature": sig }, body }), env, ctx());
        acks.push(performance.now() - s);
        return r.status;
      }),
    );
    const wallMs = performance.now() - started;
    expect(statuses.every((s) => s === 200)).toBe(true);
    expect(new Set(handed).size).toBe(EVENTS);
    const summary = {
      events: EVENTS,
      channels: CHANNELS,
      handoffMsSimulated: HANDOFF_MS,
      ackMs: { p50: +pct(acks, 50).toFixed(2), p95: +pct(acks, 95).toFixed(2), p99: +pct(acks, 99).toFixed(2), max: +Math.max(...acks).toFixed(2) },
      wallMs: +wallMs.toFixed(1),
      eventsPerSecond: +((EVENTS / wallMs) * 1000).toFixed(1),
      billingCalls,
      inboxRows: Number((db.prepare("SELECT COUNT(*) AS n FROM agent_inbox").get() as { n: number }).n),
    };
    console.log(JSON.stringify(summary));
    if (process.env.LOAD_REPORT) writeFileSync(process.env.LOAD_REPORT, JSON.stringify(summary, null, 2));
    expect(summary.ackMs.p95).toBeLessThan(3000);
  });
});
