import { jest } from "@jest/globals";
import type { DatabaseSync } from "node:sqlite";
import { route } from "@bots-worker/router";
import { clearJobCaches } from "@bots-worker/jobs";
import type { Env } from "@bots-worker/env";
import jobsWorker from "@jobs-worker/index";
import { AgentJobs } from "@jobs-worker/agent-jobs";
import type { Env as JobsEnv } from "@jobs-worker/env";
import { signWebhook } from "@jobs-worker/hooks";
import { createAgentsRepository } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { d1Over, migratedDatabase } from "./sqlite-d1";
import { fakeState } from "./fake-do";

// agentdesk-agent-jobs JB-4: the jobs REST routes on bots-worker, against a
// real SQLite D1 and the real jobs-worker (its doors and the AgentJobs DO)
// behind a fake JOBS_WORKER service binding.

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const PRJ = "cccccccc-0000-4000-8000-000000000003";
const hex = (u: string) => u.replace(/-/g, "");
const base = `/v1/organizations/org_${hex(ORG)}/projects/prj_${hex(PRJ)}/jobs`;
const USER = "usr_00000000000040008000000000000009";
// A throwaway vault key for the test run, made fresh: not a real secret.
const TEST_KEK = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");

type Entitlements = Record<string, { allowed: boolean; limitValue: number | null; reason?: string }>;

function setup(opts: { allow?: (action: string) => boolean; entitlements?: Entitlements } = {}) {
  clearJobCaches();
  const db: DatabaseSync = migratedDatabase();
  db.prepare("INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, ?, ?, ?)").run(PRJ, ORG, "Ops bot", "ops", "ops");
  const platformDb = d1Over(db) as unknown as D1Database;
  const decide = opts.allow ?? (() => true);
  const policy = {
    fetch: jest.fn(async (_u: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action: string };
      return Response.json({ data: { allow: decide(body.action) } });
    }),
  } as unknown as Fetcher;
  const billing = {
    fetch: jest.fn(async (_u: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { entitlementKey: string };
      const e = opts.entitlements?.[body.entitlementKey];
      return Response.json({ data: e ?? { allowed: false, limitValue: null, reason: "not_configured" } });
    }),
  } as unknown as Fetcher;
  // jobs-worker as deployed: its doors, one AgentJobs per agent.
  const objects = new Map<string, AgentJobs>();
  const jobsEnv = { ENVIRONMENT: "test", PLATFORM_DB: platformDb, VAULT_KEK_V1: TEST_KEK } as JobsEnv;
  // agent-runtime-worker's job door (JB-11): it takes the run and answers 202.
  jobsEnv.AGENT_RUNTIME = {
    fetch: jest.fn(async (_u: string, init?: RequestInit) => {
      runtimeCalls.push(JSON.parse(String(init?.body)));
      return Response.json({ data: { accepted: true, teamId: "T1", channel: "C0AGENT1", threadTs: "1700.1" } }, { status: 202 });
    }),
  } as unknown as Fetcher;
  jobsEnv.AGENT_JOBS = {
    idFromName: (n: string) => n,
    get: (name: string) => ({
      fetch: (url: string, init?: RequestInit) => {
        if (!objects.has(name)) {
          const o = new AgentJobs(fakeState().state as never, jobsEnv);
          // The http action's target (JB-5): a public address answering 200.
          o.fetcher = async (url, init) => {
            outbound.push({ url, init: init ?? {} });
            return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
          };
          o.resolver = async () => ["93.184.216.34"];
          objects.set(name, o);
        }
        return objects.get(name)!.fetch(new Request(url, init));
      },
    }),
  } as unknown as DurableObjectNamespace;
  const doorCalls: Array<{ door: string; body: any }> = [];
  const jobs = {
    fetch: jest.fn(async (url: string, init?: RequestInit) => {
      doorCalls.push({ door: new URL(url).pathname, body: JSON.parse(String(init?.body)) });
      return jobsWorker.fetch(new Request(url, init), jobsEnv);
    }),
  } as unknown as Fetcher;
  const env: Env = {
    ENVIRONMENT: "test",
    PLATFORM_DB: platformDb,
    MEMBERSHIP_WORKER: { fetch: jest.fn(async () => Response.json({ data: { memberships: [] } })) } as unknown as Fetcher,
    POLICY_WORKER: policy,
    BILLING_WORKER: billing,
    JOBS_WORKER: jobs,
  };
  return { env, db, objects, doorCalls, jobsEnv, platformDb };
}

async function call(env: Env, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await route(
    new Request(`https://bots.internal${path}`, {
      method,
      headers: { "x-actor-subject-id": USER, "x-actor-subject-type": "user", "content-type": "application/json", ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    env,
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text, headers: res.headers };
}

const audits = (db: DatabaseSync) =>
  (db.prepare("SELECT type, payload FROM events_event_log WHERE type LIKE 'job.%' ORDER BY rowid").all() as Array<{ type: string; payload: string }>).map((r) => ({
    type: r.type,
    payload: JSON.parse(r.payload),
  }));

/** Runs handed to agent-runtime-worker (JB-11). */
const runtimeCalls: any[] = [];
const uuid = (publicId: string) => publicId.replace(/^[a-z]+_/, "").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");

/** Requests the http action sent (JB-5). */
const outbound: Array<{ url: string; init: RequestInit }> = [];

const httpAction = {
  kind: "http",
  url: "https://hooks.example.com/standup",
  headers: { authorization: "Bearer {{secret.API_TOKEN}}" },
  body: '{"text": "{{params.greeting}} — {{fire.local}}", "labels": {{json fire.labels}}}',
};

const standup = (over: Record<string, unknown> = {}) => ({
  name: "standup",
  tz: "Asia/Kolkata",
  triggers: [{ kind: "cron", expr: "0 9 * * 1-5", label: "weekday" }],
  action: httpAction,
  params: { greeting: "Good morning" },
  ...over,
});

describe("jobs catalog and API (JB-4)", () => {
  afterEach(() => jest.restoreAllMocks());

  it("creates, lists, changes with If-Match, pauses, resumes and deletes a job", async () => {
    const { env, db, doorCalls } = setup();
    const created = await call(env, "POST", base, standup());
    expect(created.status).toBe(201);
    const job = created.json.data;
    expect(job).toMatchObject({ name: "standup", tz: "Asia/Kolkata", enabled: true, specVersion: 1, projectId: `prj_${hex(PRJ)}`, secrets: [] });
    expect(job.id).toMatch(/^job_[0-9a-f]{32}$/);
    expect(job.spec.triggers[0].id).toMatch(/^jt_[0-9a-f]{32}$/);
    expect(job.spec.policy).toMatchObject({ overlap: "skip", catch_up: "latest" });
    expect(created.headers.get("etag")).toBe('"1"');
    // The DO heard of it and copied its next time back to D1.
    expect(doorCalls.map((c) => c.door)).toContain("/internal/jobs/sync");
    expect(job.nextAt).toMatch(/T03:30:00\.000Z$/); // 09:00 IST
    expect((await call(env, "POST", base, standup())).status).toBe(409);

    const listed = await call(env, "GET", base);
    expect(listed.json.data.map((j: any) => j.name)).toEqual(["standup"]);
    expect(listed.json.meta).toMatchObject({ canWrite: true, limits: { jobsPerAgent: 3, minIntervalMinutes: 60, firesMonthly: 1000, agentRuns: false } });

    const path = `${base}/${job.id}`;
    const got = await call(env, "GET", path);
    expect(got.json.data.id).toBe(job.id);
    expect(got.headers.get("etag")).toBe('"1"');

    const changed = await call(env, "PATCH", path, { description: "Daily standup", triggers: [{ kind: "cron", expr: "30 10 * * *" }] }, { "if-match": '"1"' });
    expect(changed.status).toBe(200);
    expect(changed.json.data).toMatchObject({ description: "Daily standup", specVersion: 2 });
    expect(changed.json.data.nextAt).toMatch(/T05:00:00\.000Z$/); // 10:30 IST
    const stale = await call(env, "PATCH", path, { description: "lost update" }, { "if-match": "1" });
    expect(stale.status).toBe(412);
    expect(stale.json.error).toMatchObject({ code: "precondition_failed" });
    expect((await call(env, "PATCH", path, { description: "x" }, { "if-match": "nope" })).status).toBe(422);

    const paused = await call(env, "POST", `${path}:pause`);
    expect(paused.json.data).toMatchObject({ pausedReason: "manual", specVersion: 3, nextAt: null });
    const resumed = await call(env, "POST", `${path}:resume`);
    expect(resumed.json.data).toMatchObject({ pausedReason: null, specVersion: 4 });
    expect(resumed.json.data.nextAt).not.toBeNull();

    expect((await call(env, "DELETE", path, undefined, { "if-match": "3" })).status).toBe(412);
    const deleted = await call(env, "DELETE", path, undefined, { "if-match": "4" });
    expect(deleted.json.data).toEqual({ id: job.id, deleted: true });
    expect((await call(env, "GET", path)).status).toBe(404);
    expect((await call(env, "GET", base)).json.data).toEqual([]);
    // The DO got the tombstone: the job fires no more.
    const state = await jobsState(env);
    expect(state.find((j: any) => j.id === db.prepare("SELECT id FROM agent_jobs").get()!.id)).toMatchObject({ deleted: true, nextAt: null });

    expect(audits(db).map((a) => a.type)).toEqual(["job.created", "job.updated", "job.paused", "job.resumed", "job.deleted"]);
    expect(audits(db)[1]!.payload).toMatchObject({ fields: ["description", "triggers"], specVersion: 2 });
  });

  it("a viewer reads jobs and fires without bodies, header values or responses, and cannot change them", async () => {
    const owner = setup();
    const job = (await call(owner.env, "POST", base, standup())).json.data;
    await call(owner.env, "PUT", `${base}/${job.id}/secrets/API_TOKEN`, { value: "tok-viewer-check" });
    await call(owner.env, "POST", `${base}/${job.id}:run`, { dry_run: true });
    // The same data, read by a viewer: run.read only.
    const viewerEnv = { ...owner.env, POLICY_WORKER: { fetch: async (_u: string, init?: RequestInit) => Response.json({ data: { allow: JSON.parse(String(init?.body)).action === "run.read" } }) } as unknown as Fetcher };
    const listed = await call(viewerEnv, "GET", base);
    expect(listed.json.meta.canWrite).toBe(false);
    const seen = listed.json.data[0];
    expect(seen.spec.action.body).toBeUndefined();
    expect(seen.spec.action.headers).toEqual({ authorization: "‹hidden›" });
    expect(seen.spec.action.url).toBe("https://hooks.example.com/standup");
    // Secret names only: not who set one or when (JB-6).
    expect(seen.secrets).toEqual([{ name: "API_TOKEN" }]);
    expect(JSON.stringify(listed.json)).not.toContain("tok-viewer-check");
    const fires = await call(viewerEnv, "GET", `${base}/${job.id}/fires`);
    expect(fires.json.data).toHaveLength(1);
    expect(fires.json.data[0]).toMatchObject({ outcome: "dry_run", responseExcerpt: null, captured: null });
    const pv = await call(viewerEnv, "POST", `${base}/${job.id}:preview`);
    expect(pv.json.data.request).toBeNull();
    expect(pv.json.data.next).toHaveLength(5);

    const path = `${base}/${job.id}`;
    expect((await call(viewerEnv, "POST", base, standup({ name: "other" }))).status).toBe(404);
    expect((await call(viewerEnv, "PATCH", path, { description: "no" })).status).toBe(404);
    expect((await call(viewerEnv, "DELETE", path)).status).toBe(404);
    expect((await call(viewerEnv, "POST", `${path}:run`)).status).toBe(404);
    expect((await call(viewerEnv, "POST", `${path}:pause`)).status).toBe(404);
    expect((await call(viewerEnv, "PUT", `${path}/secrets/API_TOKEN`, { value: "x" })).status).toBe(404);
    expect((await call(owner.env, "GET", path)).json.data).toMatchObject({ description: null, pausedReason: null, specVersion: 1 });
  });

  it("refuses a schedule under the plan's minimum interval and a job over the per-agent limit, naming the limit", async () => {
    const { env } = setup();
    const fast = await call(env, "POST", base, standup({ name: "fast", triggers: [{ kind: "cron", expr: "*/5 * * * *" }] }));
    expect(fast.status).toBe(422);
    expect(fast.json.error.details.fields.triggers[0]).toMatch(/limit\.job_min_interval_minutes is 60/);
    // A bigger plan allows it.
    const pro = setup({ entitlements: { "limit.job_min_interval_minutes": { allowed: true, limitValue: 5 } } });
    expect((await call(pro.env, "POST", base, standup({ name: "fast", triggers: [{ kind: "cron", expr: "*/5 * * * *" }] }))).status).toBe(201);

    for (const name of ["one", "two", "three"]) expect((await call(env, "POST", base, standup({ name }))).status).toBe(201);
    const fourth = await call(env, "POST", base, standup({ name: "four" }));
    expect(fourth.status).toBe(403);
    expect(fourth.json.error).toMatchObject({ code: "quota_exceeded", details: { limit: "limit.jobs_per_agent", value: 3 } });
    // A deleted job frees its place.
    const one = (await call(env, "GET", base)).json.data.find((j: any) => j.name === "one");
    await call(env, "DELETE", `${base}/${one.id}`);
    expect((await call(env, "POST", base, standup({ name: "four" }))).status).toBe(201);

    // An agent action needs limit.job_agent_runs.
    const agent = await call(env, "POST", base, standup({ name: "think", action: { kind: "agent", prompt: "Summarise" } }));
    expect(agent.status).toBe(403);
    expect(agent.json.error.details).toMatchObject({ limit: "limit.job_agent_runs" });
    // A bad spec names the field.
    const bad = await call(env, "POST", base, standup({ name: "bad", action: { ...httpAction, url: "http://example.com/" } }));
    expect(bad.status).toBe(422);
    expect(Object.keys(bad.json.error.details.fields)).toEqual(["action.url"]);
  });

  it("sets and replaces a secret that is never returned, and previews it as ‹secret NAME› with the next five times in IST", async () => {
    const { env, db } = setup();
    const job = (await call(env, "POST", base, standup())).json.data;
    const secretPath = `${base}/${job.id}/secrets/API_TOKEN`;
    const first = "tok-first-0123456789";
    const second = "tok-second-9876543210";
    const set = await call(env, "PUT", secretPath, { value: first });
    expect(set.status).toBe(200);
    expect(set.json.data).toEqual({ name: "API_TOKEN", setBy: `user:${USER}`, setAt: expect.any(String) });
    expect(set.text).not.toContain(first);
    const replaced = await call(env, "PUT", secretPath, { value: second });
    expect(replaced.status).toBe(200);
    expect(replaced.text).not.toContain(second);

    // One vault entry, sealed; the job and its listing show the name only.
    expect(db.prepare("SELECT COUNT(*) AS n FROM agent_job_secrets").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM vault_secrets WHERE purpose = 'tool_key'").get()).toEqual({ n: 1 });
    const dump = JSON.stringify(db.prepare("SELECT * FROM vault_secrets").all());
    expect(dump).not.toContain(first);
    expect(dump).not.toContain(second);
    const got = await call(env, "GET", `${base}/${job.id}`);
    expect(got.json.data.secrets).toEqual([{ name: "API_TOKEN", setBy: `user:${USER}`, setAt: expect.any(String) }]);
    expect(got.text).not.toContain(second);
    expect((await call(env, "GET", base)).text).not.toContain(second);

    const pv = await call(env, "POST", `${base}/${job.id}:preview`, { params: { greeting: "Hello" } });
    expect(pv.status).toBe(200);
    const p = pv.json.data;
    expect(p.tz).toBe("Asia/Kolkata");
    expect(p.next).toHaveLength(5);
    for (const n of p.next) {
      expect(n.local).toMatch(/^\d{4}-\d{2}-\d{2} 09:00$/);
      expect(n.at).toMatch(/T03:30:00\.000Z$/);
      expect(n.labels).toEqual(["weekday"]);
    }
    expect(p.secrets).toEqual(["API_TOKEN"]);
    expect(p.request.headers.authorization).toBe("Bearer ‹secret API_TOKEN›");
    expect(p.request.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(p.request.body)).toEqual({ text: `Hello — ${p.next[0].local}`, labels: ["weekday"] });
    expect(pv.text).not.toContain(second);

    // An unsaved spec previews the same way.
    const fresh = await call(env, "POST", `${base}:preview`, { tz: "Asia/Kolkata", triggers: [{ kind: "cron", expr: "@daily" }], action: httpAction });
    expect(fresh.json.data.next[0].local).toMatch(/ 00:00$/);
    expect(fresh.json.data.request.headers.authorization).toBe("Bearer ‹secret API_TOKEN›");

    const removed = await call(env, "DELETE", secretPath);
    expect(removed.json.data).toEqual({ name: "API_TOKEN", deleted: true });
    expect(db.prepare("SELECT COUNT(*) AS n FROM vault_secrets").get()).toEqual({ n: 0 });
    expect((await call(env, "DELETE", secretPath)).status).toBe(404);
    expect((await call(env, "PUT", `${base}/${job.id}/secrets/bad-name`, { value: "x" })).status).toBe(422);

    const types = audits(db).filter((a) => a.type === "job.secret_set");
    expect(types).toHaveLength(3);
    expect(JSON.stringify(types)).not.toContain(first);
  });

  it("a fire over the monthly limit records skipped_quota; dry runs are not counted", async () => {
    const { env, db } = setup({ entitlements: { "limit.job_fires_monthly": { allowed: true, limitValue: 1 } } });
    const job = (await call(env, "POST", base, standup())).json.data;
    const run = (body: unknown) => call(env, "POST", `${base}/${job.id}:run`, body);

    const dry = await run({ dry_run: true });
    expect(dry.json.data.fire).toMatchObject({ outcome: "dry_run", dryRun: true });
    expect((await call(env, "PUT", `${base}/${job.id}/secrets/API_TOKEN`, { value: "tok-quota-1234" })).status).toBe(200);
    outbound.length = 0;
    const first = await run({ params: { greeting: "hi" } });
    expect(first.status).toBe(200);
    expect(first.json.data.fire).toMatchObject({ outcome: "succeeded", reason: "manual" });
    // JB-5: the request went out with the secret from the vault and the fire's id as its Idempotency-Key.
    expect(outbound).toHaveLength(1);
    const sent = outbound[0]!.init.headers as Record<string, string>;
    expect(sent.authorization).toBe("Bearer tok-quota-1234");
    expect(sent["idempotency-key"]).toBe(first.json.data.fire.id);
    expect(JSON.parse(String(outbound[0]!.init.body)).text).toMatch(/^hi — \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(first.json.data.fire.id).toMatch(/^jf_[0-9a-f]{32}$/);
    // The DO flushed the fire to metering, once.
    expect(db.prepare("SELECT metric, quantity FROM metering_usage_records WHERE metric = 'job_fires'").all()).toEqual([{ metric: "job_fires", quantity: 1 }]);

    const second = await run({});
    expect(second.json.data.fire).toMatchObject({ outcome: "skipped_quota" });
    expect(second.json.data.fire.error).toMatch(/limit\.job_fires_monthly/);
    const fires = (await call(env, "GET", `${base}/${job.id}/fires`)).json.data;
    expect(fires.map((f: any) => f.outcome)).toEqual(["skipped_quota", "succeeded", "dry_run"]);
    expect(fires[1].by).toBe(`user:${USER}`);
    expect(db.prepare("SELECT SUM(quantity) AS n FROM metering_usage_records WHERE metric = 'job_fires'").get()).toEqual({ n: 1 });
    expect(audits(db).filter((a) => a.type === "job.run").map((a) => a.payload.outcome)).toEqual(["dry_run", "succeeded", "skipped_quota"]);
  });
});

async function jobsState(env: Env): Promise<any[]> {
  const res = await env.JOBS_WORKER!.fetch("https://jobs.internal/internal/jobs/state", { method: "POST", body: JSON.stringify({ orgId: ORG, projectId: PRJ }) });
  return ((await res.json()) as { data: { jobs: any[] } }).data.jobs;
}

describe("webhook triggers through the API (JB-10)", () => {
  afterEach(() => jest.restoreAllMocks());

  it("a saved webhook trigger's URL and secret come back once; a signed request fires the job; :rotate gives a new secret; deleting the job forgets them", async () => {
    const { env, db, jobsEnv } = setup();
    const created = await call(env, "POST", base, { name: "on-deploy", triggers: [{ kind: "webhook" }], action: { kind: "http", url: "https://hooks.example.com/deployed" } });
    expect(created.status).toBe(201);
    const job = created.json.data;
    const trigger = job.spec.triggers[0].id as string;
    expect(trigger).toMatch(/^jt_/);
    expect(created.json.data.webhooks).toEqual([{ trigger, url: expect.stringContaining(`/v1/hooks/jobs/${job.id}/${trigger}`), secret: expect.stringMatching(/^whsec_/) }]);
    const secret = created.json.data.webhooks[0].secret as string;
    // Never again: not on a read, not on a save that keeps the trigger.
    const read = await call(env, "GET", `${base}/${job.id}`);
    expect(read.text).not.toContain(secret);
    const renamed = await call(env, "PATCH", `${base}/${job.id}`, { description: "after a deploy" }, { "if-match": String(read.json.data.specVersion) });
    expect(renamed.text).not.toContain("whsec_");

    // A request signed with it fires the job (through jobs-worker's hook door, as api-edge forwards it).
    const ts = String(Math.floor(Date.now() / 1000));
    const body = '{"sha":"abc123"}';
    const hit = await jobsWorker.fetch(
      new Request(`https://jobs.internal/internal/jobs/hook/${job.id}/${trigger}`, { method: "POST", headers: { "x-agentdesk-timestamp": ts, "x-agentdesk-signature": await signWebhook(secret, ts, body) }, body }),
      jobsEnv,
    );
    expect(hit.status).toBe(202);
    expect(db.prepare("SELECT reason, outcome FROM agent_job_fires").all()).toEqual([{ reason: "webhook", outcome: "succeeded" }]);

    const rotated = await call(env, "POST", `${base}/${job.id}/triggers/${trigger}:rotate`);
    expect(rotated.status).toBe(200);
    expect(rotated.json.data).toMatchObject({ trigger, secret: expect.stringMatching(/^whsec_/), previousValidUntil: expect.any(String) });
    expect(rotated.json.data.secret).not.toBe(secret);
    expect((await call(env, "POST", `${base}/${job.id}/triggers/jt_unknown1:rotate`)).status).toBe(404);
    expect(audits(db).map((a) => a.type)).toContain("job.webhook_rotated");

    const current = await call(env, "GET", `${base}/${job.id}`);
    expect((await call(env, "DELETE", `${base}/${job.id}`, undefined, { "if-match": String(current.json.data.specVersion) })).status).toBe(200);
    expect(db.prepare("SELECT COUNT(*) AS n FROM agent_job_webhooks").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM vault_secrets").get()).toEqual({ n: 0 });
  });

  it("a viewer cannot rotate", async () => {
    let viewer = false;
    const { env } = setup({ allow: (a) => !(viewer && a === "bot.config.write") });
    const created = await call(env, "POST", base, { name: "hooked", triggers: [{ kind: "webhook" }], action: { kind: "http", url: "https://hooks.example.com/x" } });
    const rotate = `${base}/${created.json.data.id}/triggers/${created.json.data.spec.triggers[0].id}:rotate`;
    viewer = true;
    expect((await call(env, "POST", rotate)).status).toBe(404);
    viewer = false;
    expect((await call(env, "POST", rotate)).status).toBe(200);
  });

  it("JB-12: the free plan refuses an agent action naming limit.job_agent_runs; pro runs it and the history links the fire to its run trace", async () => {
    const digest = {
      kind: "agent",
      prompt: "Write today's digest of the channel for {{fire.date}}.",
      channel: "C0AGENT1",
      thread: "new",
      output: { store: "digests", key: "{{fire.date}}" },
      max_minutes: 5,
    };
    // Free: refused before anything is saved, the limit named.
    const free = setup();
    const refused = await call(free.env, "POST", base, standup({ name: "digest", action: digest }));
    expect(refused.status).toBe(403);
    expect(refused.json.error).toMatchObject({ code: "quota_exceeded", details: { limit: "limit.job_agent_runs", value: false } });
    expect(refused.json.error.message).toMatch(/limit\.job_agent_runs/);
    expect(free.db.prepare("SELECT COUNT(*) AS n FROM agent_jobs").get()).toEqual({ n: 0 });

    // Pro: the same job is saved, read back as written, and fires the agent.
    const { env, db, jobsEnv, platformDb } = setup({ entitlements: { "limit.job_agent_runs": { allowed: true, limitValue: null } } });
    const listed = await call(env, "GET", base);
    expect(listed.json.meta.limits.agentRuns).toBe(true);
    const created = await call(env, "POST", base, standup({ name: "digest", action: digest }));
    expect(created.status).toBe(201);
    const job = created.json.data;
    expect(job.spec.action).toEqual({ ...digest, approval_timeout_minutes: 60 });

    runtimeCalls.length = 0;
    const fired = await call(env, "POST", `${base}/${job.id}:run`, {});
    expect(fired.status).toBe(200);
    const fire = fired.json.data.fire;
    expect(fire.outcome).toBe("running");
    expect(fire.runId ?? null).toBeNull();
    expect(runtimeCalls).toHaveLength(1);
    expect(runtimeCalls[0]).toMatchObject({ channel: "C0AGENT1", output: { store: "digests" } });
    expect(runtimeCalls[0].prompt).toMatch(/digest of the channel for \d{4}-\d{2}-\d{2}/);

    // The runtime starts the run (an agent_runs row with the fire) and reports its start and end.
    const repo = createAgentsRepository(createSqlExecutor(platformDb));
    const runId = await repo.startRun({ orgId: ORG, projectId: PRJ, configVersionId: null, env: "stage", source: "job", channelId: "C0AGENT1", jobFireId: uuid(fire.id) });
    await repo.finishRun(ORG, runId, { status: "completed", tokensIn: 40, tokensOut: 12, latencyMs: 900, steps: [{ kind: "llm", tool: null, policyDecision: null, durationMs: 800, io: null }] });
    const report = (r: Record<string, unknown>) =>
      jobsWorker.fetch(
        new Request("https://jobs.internal/internal/jobs/run-report", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ orgId: ORG, projectId: PRJ, jobId: uuid(job.id), fireId: uuid(fire.id), ...r }) }),
        jobsEnv,
      );
    expect((await report({ state: "started", runId })).status).toBeLessThan(300);
    expect((await report({ state: "ended", runId, outcome: "succeeded" })).status).toBeLessThan(300);

    // The history names the run by its public id…
    const fires = (await call(env, "GET", `${base}/${job.id}/fires`)).json.data;
    expect(fires).toHaveLength(1);
    expect(fires[0]).toMatchObject({ id: fire.id, outcome: "succeeded", runId: `run_${hex(runId)}` });
    // …which opens the run's trace, and the run names the fire back.
    const trace = await call(env, "GET", `/v1/organizations/org_${hex(ORG)}/runs/${fires[0].runId}`);
    expect(trace.status).toBe(200);
    expect(trace.json.data).toMatchObject({ id: fires[0].runId, source: "job", status: "completed", channelId: "C0AGENT1", jobFireId: fire.id });
    expect(trace.json.data.steps).toHaveLength(1);
    expect(db.prepare("SELECT run_id FROM agent_job_fires").all()).toEqual([{ run_id: runId }]);
  });
});
