import { jest } from "@jest/globals";
import type { DatabaseSync } from "node:sqlite";
import worker from "@agent-runtime-worker/index";
import { AgentStore } from "@agent-runtime-worker/agent-store";
import { ThreadAgent, threadName } from "@agent-runtime-worker/thread-agent";
import { clearRuntimeDatastoreCaches } from "@agent-runtime-worker/datastore";
import type { Env } from "@agent-runtime-worker/env";
import { createAgentsRepository, createSlackAdminRepository, createVault, kekRingFromEnv } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { d1Over, migratedDatabase } from "./sqlite-d1";
import { fakeAI } from "./fake-ai";
import { fakeState } from "./fake-do";

// agentdesk-agent-jobs JB-11 (design §7): a job's agent run in the
// runtime. jobs-worker posts /internal/job-run; the run is queued on its
// thread's ThreadAgent and runs on the alarm with source job, the fire id,
// the published config and its grants, and the unattended system line. An
// ask-first call posts a card anyone there may decide and suspends; Deny or
// expiry goes on with the refusal (outcome denied). A run past max_minutes
// stops timed_out. The final text can go to a store item. A person's reply
// in the run's thread is the thread's next turn, with the run in its memory.

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const PRJ = "cccccccc-0000-4000-8000-000000000003";
const JOB = "dddddddd-0000-4000-8000-000000000004";
const FIRE = "eeeeeeee-0000-4000-8000-000000000005";
const KEK = Buffer.from(new Uint8Array(32).fill(9)).toString("base64");
const CHANNEL = "C0DIGEST1";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

async function setup(o: { grants?: { toolName: string; mode: "allow" | "approve" | "deny" }[]; publish?: boolean; management?: boolean; bound?: boolean } = {}) {
  clearRuntimeDatastoreCaches();
  const db: DatabaseSync = migratedDatabase();
  db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(PRJ, ORG, "Ops bot", "ops", "ops");
  const platformDb = d1Over(db) as unknown as D1Database;
  const sql = createSqlExecutor(platformDb as never);
  const repo = createAgentsRepository(sql);
  await repo.upsertProfile({ orgId: ORG, projectId: PRJ, displayName: "Ops", avatarUrl: "https://example.com/ops.png" });
  await repo.updateDraft(ORG, PRJ, { systemPrompt: "You are {{bot_name}}.", params: { maxSteps: 4 } }, null);
  await repo.replaceGrants(ORG, PRJ, (o.grants ?? [{ toolName: "bash", mode: "allow" }]).map((g) => ({ serverId: "builtin", ...g })), null);
  if (o.publish !== false) await repo.publishDraft(ORG, PRJ, await repo.listGrants(ORG, PRJ));
  const tokenId = await createVault(repo, kekRingFromEnv({ VAULT_KEK_V1: KEK })!).put(ORG, "slack_bot_token", "xoxb-shared");
  await repo.upsertInstallation({ apiAppId: "ASHARED1", teamId: "T1", orgId: ORG, enterpriseId: null, teamName: "Acme", mode: "shared", projectId: null, botUserId: "UBOT", botTokenSecretId: tokenId, signingSecretId: null, scopes: "" });
  if (o.bound !== false) await repo.replaceBindings(ORG, PRJ, [{ teamId: "T1", channelId: CHANNEL, runs: "published", trigger: "all", commandSlug: null }]);
  if (o.management) await createSlackAdminRepository(sql).setManagementChannel({ orgId: ORG, teamId: "T1", channelId: "GADMIN1", name: "agentdesk-admins", createdByApp: true });

  const ai = fakeAI();
  const systems: string[] = [];
  const original = ai.run.bind(ai);
  let delayMs = 0;
  ai.run = async (model: string, inputs: Any) => {
    const sys = (inputs.messages ?? []).find((m: Any) => m.role === "system");
    if (sys) systems.push(String(sys.content));
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    return original(model, inputs);
  };
  const reports: Any[] = [];
  const threads = new Map<string, ThreadAgent>();
  const stores = new Map<string, AgentStore>();
  const env: Env = {
    ENVIRONMENT: "stage",
    PLATFORM_DB: platformDb,
    AI: ai as unknown as Ai,
    VAULT_KEK_V1: KEK,
    SLACK_API_URL: "https://slack.test/api/",
    JOBS_WORKER: {
      fetch: async (url: string, init?: RequestInit) => {
        reports.push({ url, ...JSON.parse(String(init?.body)) });
        return Response.json({ data: { recorded: true } });
      },
    } as unknown as Fetcher,
    AGENT_STORE: {
      idFromName: (n: string) => n,
      get: (n: string) => {
        if (!stores.has(n)) stores.set(n, new AgentStore(fakeState().state as never, { ENVIRONMENT: "test", PLATFORM_DB: platformDb } as Env));
        const s = stores.get(n)!;
        return { fetch: (u: string, init: RequestInit) => s.fetch(new Request(u, init)) };
      },
    } as unknown as DurableObjectNamespace,
  };
  env.THREAD_AGENT = {
    idFromName: (n: string) => n,
    get: (n: string) => {
      if (!threads.has(n)) threads.set(n, new ThreadAgent(fakeState().state as never, env));
      const t = threads.get(n)!;
      return { fetch: (u: string, init?: RequestInit) => t.fetch(new Request(u, init)) };
    },
  } as unknown as DurableObjectNamespace;
  const post = async (path: string, body: unknown) => {
    const res = await worker.fetch(new Request(`https://agent-runtime.internal${path}`, { method: "POST", body: JSON.stringify(body) }), env);
    return { status: res.status, body: (await res.json()) as Any };
  };
  /** Let every ThreadAgent run what is due (as their alarms would). */
  const drain = async () => {
    await new Promise((r) => setTimeout(r, 0));
    for (const t of threads.values()) await t.alarm();
  };
  return { db, repo, env, ai, systems, reports, threads, stores, post, drain, slow: (ms: number) => (delayMs = ms) };
}

const jobRun = (over: Record<string, unknown> = {}) => ({
  orgId: ORG,
  projectId: PRJ,
  job: { id: JOB, name: "Daily digest" },
  fire: { id: FIRE, reason: "cron" },
  prompt: "Write today's digest.",
  channel: CHANNEL,
  thread: "new",
  threadTs: null,
  maxMinutes: 10,
  approvalTimeoutMinutes: 60,
  ...over,
});

describe("a job's agent run (JB-11)", () => {
  let slackCalls: { method: string; body: Any }[];
  beforeEach(() => {
    slackCalls = [];
    let ts = 1000;
    jest.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.startsWith("https://slack.test/api/")) return new Response("{}", { status: 404 });
      const method = url.slice("https://slack.test/api/".length);
      const raw = String(init?.body ?? "");
      const body = raw.startsWith("{") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
      slackCalls.push({ method, body });
      if (method === "chat.postMessage") return Response.json({ ok: true, ts: `${++ts}.0` });
      return Response.json({ ok: true });
    });
  });
  afterEach(() => jest.restoreAllMocks());

  it("runs the published config unattended in a new thread, recorded with source job and the fire id", async () => {
    const t = await setup();
    const res = await t.post("/internal/job-run", jobRun());
    expect(res.status).toBe(202);
    expect(res.body.data).toEqual({ accepted: true, teamId: "T1", channel: CHANNEL, threadTs: "1001.0" });
    // The thread's first message names the job, as the agent.
    expect(slackCalls[0]).toMatchObject({ method: "chat.postMessage", body: { channel: CHANNEL, text: "🕘 *Daily digest* · cron", username: "Ops" } });
    expect(slackCalls[0]!.body.thread_ts).toBeUndefined();
    // The same fire again is not a second run.
    expect((await t.post("/internal/job-run", jobRun({ thread: "per_job", threadTs: "1001.0" }))).status).toBe(202);
    await t.drain();

    const runs = await t.repo.listRuns(ORG, PRJ);
    expect(runs).toHaveLength(1);
    const published = await t.repo.getVersionByStatus(ORG, PRJ, "published");
    expect(runs[0]).toMatchObject({ source: "job", jobFireId: FIRE, status: "completed", configVersionId: published!.id, channelId: CHANNEL, threadTs: "1001.0", slackUserId: null });
    // The unattended line is in the system prompt, after the agent's own.
    expect(t.systems[0]).toContain("You are Ops.");
    expect(t.systems[0]).toMatch(/This run is unattended: the job "Daily digest" \(job_[0-9a-z]+\) started it \(fire jf_[0-9a-z]+, cron\)\. No person is reading/);
    // The answer replaces the placeholder in the thread.
    const posts = slackCalls.filter((c) => c.method === "chat.postMessage");
    expect(posts[1]!.body).toMatchObject({ channel: CHANNEL, thread_ts: "1001.0", text: "_is working on it…_" });
    expect(slackCalls.filter((c) => c.method === "chat.update").at(-1)!.body.text).toContain("Echo: Write today's digest.");
    // jobs-worker heard it start and end.
    expect(t.reports.map((r) => [r.url, r.state, r.outcome])).toEqual([
      ["https://jobs.internal/internal/jobs/run-report", "started", undefined],
      ["https://jobs.internal/internal/jobs/run-report", "ended", "succeeded"],
    ]);
    expect(t.reports[1]).toMatchObject({ orgId: ORG, projectId: PRJ, jobId: JOB, fireId: FIRE, runId: runs[0]!.id, error: null });
  });

  it("a person's reply in the run's thread continues as a normal turn, with the run in its memory", async () => {
    const t = await setup();
    await t.post("/internal/job-run", jobRun());
    await t.drain();
    const tokenId = (await t.repo.listInstallations(ORG))[0]!.botTokenSecretId!;
    const turn = { orgId: ORG, projectId: PRJ, env: "prod", runs: "published", apiAppId: "ASHARED1", teamId: "T1", channelId: CHANNEL, threadTs: "1001.0", eventTs: "1005.0", slackUserId: "U7", text: "thanks, and tomorrow?", botUserId: "UBOT", botTokenSecretId: tokenId };
    expect((await t.post("/internal/turn", turn)).status).toBe(202);
    expect(t.threads.size).toBe(1);
    await t.drain();
    const runs = await t.repo.listRuns(ORG, PRJ);
    expect(runs.map((r) => r.source).sort()).toEqual(["job", "slack"]);
    expect(runs.find((r) => r.source === "slack")).toMatchObject({ slackUserId: "U7", threadTs: "1001.0", jobFireId: null });
    // The model saw the job's prompt and its answer before the reply; Slack was not read again.
    const roles = t.ai.calls.at(-1)!.roles.filter((r) => r !== "system");
    expect(roles).toEqual(["user", "assistant", "user"]);
    expect(slackCalls.some((c) => c.method === "conversations.replies")).toBe(false);
    expect(slackCalls.filter((c) => c.method === "chat.update").at(-1)!.body.text).toContain("Echo: thanks, and tomorrow?");
    expect(t.systems.at(-1)).not.toContain("unattended");
  });

  it("refuses an agent with no published config, and a channel the agent is not in", async () => {
    const unpublished = await setup({ publish: false });
    const a = await unpublished.post("/internal/job-run", jobRun());
    expect(a.status).toBe(409);
    expect(a.body.error.code).toBe("no_published");
    const t = await setup({ bound: false });
    const b = await t.post("/internal/job-run", jobRun());
    expect(b.status).toBe(409);
    expect(b.body.error).toMatchObject({ code: "not_in_channel", message: `The agent is not in channel ${CHANNEL}.` });
    expect(slackCalls).toEqual([]);
  });

  it("an ask-first tool posts a card anyone may decide and suspends; Deny goes on with the refusal and ends denied", async () => {
    const t = await setup({ grants: [{ toolName: "bash", mode: "approve" }] });
    await t.post("/internal/job-run", jobRun({ prompt: "run `echo shipped`" }));
    await t.drain();
    const card = slackCalls.find((c) => c.method === "chat.postMessage" && c.body.blocks)!.body;
    expect(card).toMatchObject({ channel: CHANNEL, thread_ts: "1001.0" });
    expect(JSON.stringify(card.blocks)).toContain("echo shipped");
    expect(card.blocks[1].elements[0].text).toBe("Anyone here can decide · expires in 1 hour (then it is denied)");
    const value = JSON.parse(card.blocks[2].elements[0].value);
    expect(value.t).toBe(threadName({ orgId: ORG, projectId: PRJ, teamId: "T1", channelId: CHANNEL, threadTs: "1001.0" }));
    expect((await t.repo.listRuns(ORG, PRJ))[0]).toMatchObject({ status: "suspended", source: "job" });
    const waiting = t.reports.find((r) => r.state === "waiting");
    expect(waiting.until).toBeGreaterThan(Date.now() + 59 * 60_000);

    // Anyone in the channel may decide (the gateway checked the workspace); this one denies.
    expect((await t.post("/internal/approval", { thread: value.t, approvalId: value.a, approved: false, slackUserId: "U9" })).status).toBe(202);
    await t.drain();
    const updates = slackCalls.filter((c) => c.method === "chat.update").map((c) => c.body.text);
    expect(updates.some((u) => u.startsWith("🚫 Denied by <@U9>"))).toBe(true);
    expect(updates.some((u) => u.includes('"stdout":"shipped'))).toBe(false);
    expect(t.reports.at(-1)).toMatchObject({ state: "ended", outcome: "denied" });
    expect((await t.repo.listRuns(ORG, PRJ)).map((r) => r.status).sort()).toEqual(["completed", "suspended"]);
  });

  it("Approve runs the call once and ends succeeded", async () => {
    const t = await setup({ grants: [{ toolName: "bash", mode: "approve" }] });
    await t.post("/internal/job-run", jobRun({ prompt: "run `echo shipped`" }));
    await t.drain();
    const value = JSON.parse(slackCalls.find((c) => c.body.blocks)!.body.blocks[2].elements[0].value);
    await t.post("/internal/approval", { thread: value.t, approvalId: value.a, approved: true, slackUserId: "U9" });
    await t.drain();
    expect(slackCalls.filter((c) => c.method === "chat.update").at(-1)!.body.text).toContain('Tool said: {"stdout":"shipped\\n"');
    expect(t.reports.at(-1)).toMatchObject({ state: "ended", outcome: "succeeded" });
  });

  it("a silent run's card goes to the management channel; nobody answering is a deny", async () => {
    const t = await setup({ grants: [{ toolName: "bash", mode: "approve" }], management: true });
    const res = await t.post("/internal/job-run", jobRun({ channel: undefined, prompt: "run `echo quiet`", approvalTimeoutMinutes: 30 }));
    expect(res.body.data).toEqual({ accepted: true, teamId: "T1", channel: null, threadTs: null });
    await t.drain();
    const card = slackCalls.find((c) => c.body.blocks)!.body;
    expect(card.channel).toBe("GADMIN1");
    expect(card.thread_ts).toBeUndefined();
    expect(JSON.parse(card.blocks[2].elements[0].value).t).toBe(`${ORG}:${PRJ}:T1:job:${FIRE}`);
    expect(card.blocks[1].elements[0].text).toContain("expires in 30 minutes");
    const later = Date.now() + 31 * 60_000;
    const clock = jest.spyOn(Date, "now").mockReturnValue(later);
    try {
      await t.drain();
    } finally {
      clock.mockRestore();
    }
    const updates = slackCalls.filter((c) => c.method === "chat.update").map((c) => c.body.text);
    expect(updates.some((u) => u.startsWith("⌛ Expired — nobody answered in 30 minutes, so it is denied"))).toBe(true);
    expect(t.reports.at(-1)).toMatchObject({ state: "ended", outcome: "denied" });
    // Silent: nothing but the card was posted.
    expect(slackCalls.filter((c) => c.method === "chat.postMessage")).toHaveLength(1);
  });

  it("a silent run with nowhere to ask is denied at once", async () => {
    const t = await setup({ grants: [{ toolName: "bash", mode: "approve" }] });
    await t.post("/internal/job-run", jobRun({ channel: undefined, prompt: "run `echo nobody`" }));
    await t.drain();
    await t.drain();
    expect(slackCalls).toEqual([]);
    expect(t.reports.at(-1)).toMatchObject({ state: "ended", outcome: "denied" });
  });

  it("writes the final text to the output item, as the run, once per fire", async () => {
    const t = await setup();
    await t.post("/internal/job-run", jobRun({ channel: undefined, output: { store: "digests", key: "2026-12-08" } }));
    await t.drain();
    const store = t.stores.get(`${ORG}:${PRJ}`)! as Any;
    const row = store.sql.exec("SELECT * FROM items WHERE store = 'digests' AND key = '2026-12-08'").toArray()[0];
    const runId = (await t.repo.listRuns(ORG, PRJ))[0]!.id;
    expect(JSON.parse(row.value)).toEqual({ text: expect.stringContaining("Echo: Write today's digest."), fire: expect.stringMatching(/^jf_/), run: expect.stringMatching(/^run_/), at: expect.any(String) });
    expect(row.updated_by).toBe(`run:${runId}`);
    expect(t.reports.at(-1)).toMatchObject({ state: "ended", outcome: "succeeded" });
    expect(slackCalls).toEqual([]);
  });

  it("a run past max_minutes stops and is recorded timed_out", async () => {
    const t = await setup();
    t.slow(300);
    await t.post("/internal/job-run", jobRun({ maxMinutes: 0.001 }));
    await t.drain();
    const run = (await t.repo.listRuns(ORG, PRJ))[0]!;
    expect(run).toMatchObject({ status: "timed_out", source: "job", error: "the run took longer than its time limit" });
    expect(t.reports.at(-1)).toMatchObject({ state: "ended", outcome: "timed_out", runId: run.id });
    expect(slackCalls.filter((c) => c.method === "chat.update").at(-1)!.body.text).toContain("⌛ I stopped");
  });
});
