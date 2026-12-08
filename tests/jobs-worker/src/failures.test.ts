import { jest } from "@jest/globals";
import { AgentJobs } from "@jobs-worker/agent-jobs";
import type { Env } from "@jobs-worker/env";
import { noticeText, shortReason } from "@jobs-worker/notices";
import { dispatchNewEvents } from "@webhooks-worker/delivery";
import { parseJobSpec, type SyncedJob } from "@saas/agent-core/jobs";
import { createAgentsRepository, createSlackAdminRepository, createVault, kekRingFromEnv } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { createEventsRepository } from "@saas/db/events";
import { createWebhookRepository } from "@saas/db/webhooks";
import { fakeState } from "./fake-do";
import { d1Over, migratedDatabase } from "./sqlite-d1";

// agentdesk-agent-jobs JB-8 (design §9): a finished fire is job.fired or
// job.failed in the event log, where outgoing webhooks pick it up; a failure
// posts one line to the management channel at most hourly per job; after
// pause_after_failures failures in a row the job pauses itself, says so
// once, and its next slot is skipped_paused until someone resumes it.

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const ORG = "0e8b5a3c-1111-4222-8333-444455556666";
const PRJ = "7f1c2d3e-aaaa-4bbb-8ccc-ddddeeeeffff";
const JOB = "11111111-2222-4333-8444-555566667777";
const tenant = { orgId: ORG, projectId: PRJ };
const T = (s: string) => Date.parse(s);
const hex = (u: string) => u.replace(/-/g, "");
// A throwaway vault key for the test run: not a real secret.
const TEST_KEK = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");

async function setup(o: { channel?: boolean } = {}) {
  const d1 = migratedDatabase();
  const env = { ENVIRONMENT: "test", PLATFORM_DB: d1Over(d1), VAULT_KEK_V1: TEST_KEK, CONSOLE_URL: "https://console.example", SLACK_API_URL: "https://slack.test/api/" } as unknown as Env;
  const db = createSqlExecutor(env.PLATFORM_DB!);
  d1.prepare(`INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, 'Standup bot', 'standup-bot', 'standup-bot')`).run(PRJ, ORG);
  d1.prepare(`INSERT INTO agent_jobs (id, org_id, project_id, name, spec, created_by, updated_by) VALUES (?, ?, ?, 'standup', '{}', 'user:u', 'user:u')`).run(JOB, ORG, PRJ);
  // The org's management channel, reached as the shared app.
  const repo = createAgentsRepository(db);
  const tokenId = await createVault(repo, kekRingFromEnv({ VAULT_KEK_V1: TEST_KEK })!).put(ORG, "slack_bot_token", "xoxb-shared");
  await repo.upsertInstallation({ apiAppId: "ASHARED1", teamId: "T1", orgId: ORG, enterpriseId: null, teamName: "Acme", mode: "shared", projectId: null, botUserId: "UBOT", botTokenSecretId: tokenId, signingSecretId: null, scopes: "" });
  if (o.channel !== false) await createSlackAdminRepository(db).setManagementChannel({ orgId: ORG, teamId: "T1", channelId: "GADMIN1", name: "agentdesk-admins", createdByApp: true });

  const fake = fakeState();
  const jobs = new AgentJobs(fake.state as never, env);
  let now = T("2026-12-08T10:02:00Z");
  jobs.clock = () => now;
  // The job's target answers 500 until told otherwise.
  let status = 500;
  jobs.fetcher = async () => new Response('{"error":"boom"}', { status, headers: { "content-type": "application/json" } });
  jobs.resolver = async () => ["93.184.216.34"];

  // Everything else that leaves: Slack notices and webhook deliveries.
  const posted: { url: string; body: Any; headers: Record<string, string> }[] = [];
  const spy = jest.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    posted.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")), headers: { ...(init?.headers as Record<string, string>) } });
    return String(input).startsWith("https://slack.test/") ? Response.json({ ok: true, ts: "1.1" }) : new Response("ok", { status: 200 });
  });

  const call = async (req: Record<string, unknown>) => {
    const res = await jobs.fetch(new Request("https://agent-jobs/call", { method: "POST", body: JSON.stringify({ ...req, tenant }) }));
    return { status: res.status, body: (await res.json()) as Any };
  };
  const notices = () => posted.filter((p) => p.url === "https://slack.test/api/chat.postMessage").map((p) => p.body);
  const events = () => (d1.prepare(`SELECT type, payload FROM events_event_log WHERE type LIKE 'job.%' ORDER BY rowid`).all() as Any[]).map((e) => ({ type: e.type, payload: JSON.parse(e.payload) }));
  const outcomes = () => (d1.prepare(`SELECT outcome FROM agent_job_fires ORDER BY started_at, id`).all() as Any[]).map((f) => f.outcome);
  const catalog = () => d1.prepare(`SELECT paused_reason, spec_version FROM agent_jobs WHERE id = ?`).get(JOB) as Any;
  return {
    d1,
    db,
    env,
    jobs,
    call,
    posted,
    notices,
    events,
    outcomes,
    catalog,
    ok: () => (status = 200),
    at: (s: string) => (now = T(s)),
    restore: () => spy.mockRestore(),
  };
}

function job(o: { version?: number; pausedReason?: string | null; policy?: Record<string, unknown>; triggers?: unknown[] } = {}): SyncedJob {
  return {
    id: JOB,
    name: "standup",
    tz: "UTC",
    enabled: true,
    pausedReason: o.pausedReason ?? null,
    spec: parseJobSpec({ triggers: o.triggers ?? [{ kind: "cron", expr: "*/5 * * * *" }], action: { kind: "http", url: "https://hooks.example.com/standup", body: "{}" }, policy: o.policy ?? {}, params: {} }),
    specVersion: o.version ?? 1,
  };
}

/** Each 5-minute slot from 10:05, one alarm each. */
async function slots(h: Awaited<ReturnType<typeof setup>>, n: number, from = 5) {
  for (let i = 0; i < n; i++) {
    const m = from + i * 5;
    h.at(`2026-12-08T${String(10 + Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}:01Z`);
    await h.jobs.alarm();
  }
}

describe("failures, notices and the auto-pause (JB-8)", () => {
  it("five failing fires pause the job, post one notice, and the next slot records skipped_paused", async () => {
    const h = await setup();
    try {
      await h.call({ op: "sync", job: job() });
      await slots(h, 4);
      expect(h.outcomes()).toEqual(["failed", "failed", "failed", "failed"]);
      // The first failure posted its line; the next three were in the same hour.
      expect(h.notices()).toHaveLength(1);
      expect(h.notices()[0]).toMatchObject({ channel: "GADMIN1" });
      expect(h.notices()[0].text).toMatch(/^⚠️ \*Standup bot\* \/ `standup` failed: .*500.* · <https:\/\/console\.example\/orgs\/org_[0-9a-f]{32}\/agents\/prj_[0-9a-f]{32}\/jobs\/job_[0-9a-f]{32}\?fire=jf_[0-9a-f]{32}\|open in agentdesk>$/);
      expect(h.catalog().paused_reason).toBeNull();

      await slots(h, 1, 25);
      expect(h.outcomes()).toHaveLength(5);
      // The fifth pauses it: one pause notice, whatever the hour.
      expect(h.notices()).toHaveLength(2);
      expect(h.notices()[1].text).toMatch(/^⏸️ \*Standup bot\* \/ `standup` paused after 5 failures in a row: .*500.*It fires again once someone resumes it · </);
      expect(h.catalog()).toMatchObject({ paused_reason: "failures" });
      const state = (await h.call({ op: "state" })).body.data.jobs[0];
      expect(state).toMatchObject({ pausedReason: "failures", failures: 5 });

      // The next slot is skipped and nothing more is posted.
      await slots(h, 2, 30);
      expect(h.outcomes().slice(5)).toEqual(["skipped_paused", "skipped_paused"]);
      expect(h.notices()).toHaveLength(2);

      const types = h.events().map((e) => e.type);
      expect(types.filter((t) => t === "job.failed")).toHaveLength(5);
      expect(types.filter((t) => t === "job.paused")).toHaveLength(1);
      expect(h.events().find((e) => e.type === "job.paused")!.payload).toEqual({ job: `job_${hex(JOB)}`, reason: "failures", failures: 5 });
    } finally {
      h.restore();
    }
  });

  it("a person resumes it: the count starts again and it fires", async () => {
    const h = await setup();
    try {
      await h.call({ op: "sync", job: job({ policy: { pause_after_failures: 2 } }) });
      await slots(h, 2);
      expect(h.catalog().paused_reason).toBe("failures");
      // bots-worker's resume: a newer version without the reason.
      const v = Number(h.catalog().spec_version);
      const resumed = await h.call({ op: "sync", job: job({ policy: { pause_after_failures: 2 }, version: v + 1 }) });
      expect(resumed.body.data).toMatchObject({ pausedReason: null, failures: 0 });
      h.ok();
      await slots(h, 1, 15);
      expect(h.outcomes().at(-1)).toBe("succeeded");
      expect(h.events().at(-1)).toMatchObject({ type: "job.fired", payload: { outcome: "succeeded", job: `job_${hex(JOB)}`, http_status: 200 } });
    } finally {
      h.restore();
    }
  });

  it("a stale sync from before the pause does not undo it", async () => {
    const h = await setup();
    try {
      await h.call({ op: "sync", job: job({ policy: { pause_after_failures: 1 } }) });
      await slots(h, 1);
      expect(h.catalog().paused_reason).toBe("failures");
      const stale = await h.call({ op: "sync", job: job({ policy: { pause_after_failures: 1 }, version: 1 }) });
      expect(stale.body.data).toMatchObject({ pausedReason: "failures" });
    } finally {
      h.restore();
    }
  });

  it("failure notices are hourly per job; a success resets the run of failures", async () => {
    const h = await setup();
    try {
      await h.call({ op: "sync", job: job({ triggers: [{ kind: "cron", expr: "0 * * * *" }] }) });
      for (const hour of ["11", "12"]) {
        h.at(`2026-12-08T${hour}:00:01Z`);
        await h.jobs.alarm();
      }
      expect(h.notices().map((n) => n.text.slice(0, 2))).toEqual(["⚠️", "⚠️"]);
      h.ok();
      h.at("2026-12-08T13:00:01Z");
      await h.jobs.alarm();
      expect((await h.call({ op: "state" })).body.data.jobs[0].failures).toBe(0);
      expect(h.notices()).toHaveLength(2);
    } finally {
      h.restore();
    }
  });

  it("without a management channel nothing is posted, and the job still pauses", async () => {
    const h = await setup({ channel: false });
    try {
      await h.call({ op: "sync", job: job({ policy: { pause_after_failures: 1 } }) });
      await slots(h, 1);
      expect(h.notices()).toEqual([]);
      expect(h.catalog().paused_reason).toBe("failures");
    } finally {
      h.restore();
    }
  });

  it("an outgoing webhook subscribed to job.failed receives it, and not job.fired", async () => {
    const h = await setup({ channel: false });
    try {
      const webhooks = createWebhookRepository(h.db);
      const endpointId = crypto.randomUUID() as string;
      expect((await webhooks.createEndpoint({ id: endpointId, orgId: ORG as never, url: "https://hooks.customer.example/agentdesk", name: "ops" })).ok).toBe(true);
      expect((await webhooks.createSubscription({ id: crypto.randomUUID(), orgId: ORG as never, endpointId: endpointId as never, eventType: "job.failed" })).ok).toBe(true);

      await h.call({ op: "sync", job: job({ triggers: [] }) });
      await h.call({ op: "run", jobId: JOB, by: "user:u" });
      h.ok();
      await h.call({ op: "run", jobId: JOB, by: "user:u" });
      expect(h.events().map((e) => e.type)).toEqual(["job.failed", "job.fired"]);

      const r = await dispatchNewEvents({ webhookRepo: webhooks, eventsRepo: createEventsRepository(h.db), encryption: null });
      expect(r).toMatchObject({ dispatched: 1, errors: 0 });
      const delivered = h.posted.filter((p) => p.url === "https://hooks.customer.example/agentdesk");
      expect(delivered).toHaveLength(1);
      const body = delivered[0]!.body;
      expect(JSON.stringify(body)).toContain("job.failed");
      expect(JSON.stringify(body)).toContain(`job_${hex(JOB)}`);
      expect(JSON.stringify(body)).toMatch(/"outcome":"failed"/);
    } finally {
      h.restore();
    }
  });
});

describe("job_http_seconds (design §8)", () => {
  it("meters the time http attempts spent, in whole seconds, keeping the remainder; dry runs are free", async () => {
    const h = await setup({ channel: false });
    try {
      let now = Date.parse("2026-12-08T10:02:00Z");
      h.jobs.clock = () => now;
      // Each request takes 1.6 s by the DO's clock.
      h.jobs.fetcher = async () => {
        now += 1600;
        return new Response("{}", { status: 200 });
      };
      await h.call({ op: "sync", job: job({ triggers: [] }) });
      await h.call({ op: "run", jobId: JOB, by: "user:u", dryRun: true });
      await h.call({ op: "run", jobId: JOB, by: "user:u" });
      const metered = () => (h.d1.prepare(`SELECT metric, quantity FROM metering_usage_records WHERE metric = 'job_http_seconds'`).all() as Any[]).map((r) => Number(r.quantity));
      expect(metered()).toEqual([1]);
      await h.call({ op: "run", jobId: JOB, by: "user:u" });
      // 0.6 s left over + 1.6 s = 2 s more, 0.2 s waiting.
      expect(metered()).toEqual([1, 2]);
    } finally {
      h.restore();
    }
  });
});

describe("the notice line (JB-8)", () => {
  const f = { jobId: JOB, name: "standup", fireId: JOB, reason: "cron" as const, slot: "s", outcome: "failed" as const, attempt: 1, dryRun: false, httpStatus: 503, error: null };

  it("gives the error, else the status, else the outcome", () => {
    expect(shortReason({ ...f, error: "the target answered 503\n retry later" })).toBe("the target answered 503 retry later");
    expect(shortReason(f)).toBe("HTTP 503");
    expect(shortReason({ ...f, httpStatus: null, outcome: "timed_out" })).toBe("timed out");
  });

  it("cannot be made to mention or link by a job's name or error", () => {
    const text = noticeText({ ENVIRONMENT: "test" } as Env, tenant, "Bot <!channel>", { ...f, name: "x", error: "<https://evil.example|click> <!here>" }, null);
    expect(text).not.toMatch(/<!|<https:\/\/evil/);
    expect(text).toBe("⚠️ *Bot &lt;!channel&gt;* / `x` failed: &lt;https://evil.example|click&gt; &lt;!here&gt;");
  });
});
