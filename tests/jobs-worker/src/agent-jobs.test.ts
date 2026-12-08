import { AgentJobs } from "@jobs-worker/agent-jobs";
import worker, { sweep } from "@jobs-worker/index";
import type { Env } from "@jobs-worker/env";
import { parseJobSpec, type SyncedJob } from "@saas/agent-core/jobs";
import type { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { manifest } from "@saas/db/manifest";
import { fakeState } from "./fake-do";
import { d1Over, migratedDatabase } from "./sqlite-d1";

// agentdesk-agent-jobs JB-3: the AgentJobs Durable Object on node:sqlite and
// a migrated SQLite D1 — one fire per slot, catch-up, overlap leases, pause,
// versions and tombstones, the doors and the sweeper.

const ORG = "org-1";
const PRJ = "prj-1";
const tenant = { orgId: ORG, projectId: PRJ };
const T = (s: string) => Date.parse(s);

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

function setup(start = "2026-12-08T10:02:00Z") {
  const d1 = migratedDatabase();
  const env = { ENVIRONMENT: "test", PLATFORM_DB: d1Over(d1) } as unknown as Env;
  const fake = fakeState();
  const jobs = new AgentJobs(fake.state as never, env);
  let now = T(start);
  jobs.clock = () => now;
  // The http action's target (JB-5): a public address answering 200.
  const outbound: Array<{ url: string; init: RequestInit }> = [];
  jobs.fetcher = async (url, init) => {
    outbound.push({ url, init: init ?? {} });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
  jobs.resolver = async () => ["93.184.216.34"];
  const call = async (req: Record<string, unknown>) => {
    const res = await jobs.fetch(new Request("https://agent-jobs/call", { method: "POST", body: JSON.stringify({ ...req, tenant }) }));
    return { status: res.status, body: (await res.json()) as Any };
  };
  const at = (s: string) => {
    now = T(s);
  };
  const fires = () => d1.prepare(`SELECT * FROM agent_job_fires ORDER BY started_at, id`).all() as Any[];
  return { d1, env, jobs, fake, call, at, fires, outbound };
}

function job(id: string, triggers: unknown[], extra: { policy?: unknown; tz?: string; version?: number; pausedReason?: string | null; enabled?: boolean } = {}): SyncedJob {
  return {
    id,
    name: id,
    tz: extra.tz ?? "UTC",
    enabled: extra.enabled ?? true,
    pausedReason: extra.pausedReason ?? null,
    spec: parseJobSpec({ triggers, action: { kind: "http", url: "https://example.com/hook" }, policy: extra.policy ?? {} }),
    specVersion: extra.version ?? 1,
  };
}

function insertCatalogRow(d1: DatabaseSync, id: string) {
  d1.prepare(`INSERT INTO agent_jobs (id, org_id, project_id, name, spec, created_by, updated_by) VALUES (?, ?, ?, ?, '{}', 'user:u', 'user:u')`).run(id, ORG, PRJ, id);
}

describe("AgentJobs: one fire per slot", () => {
  it("fires at its next time once; a second alarm or a nudge in the same minute records nothing new", async () => {
    const { call, at, jobs, fires, d1, fake } = setup();
    insertCatalogRow(d1, "j1");
    const synced = await call({ op: "sync", job: job("j1", [{ kind: "cron", expr: "*/5 * * * *", label: "five" }]) });
    expect(synced.body.data.nextAt).toBe("2026-12-08T10:05:00.000Z");
    expect(fake.alarm()).toBe(T("2026-12-08T10:05:00Z"));
    expect((d1.prepare(`SELECT next_at FROM agent_jobs WHERE id = 'j1'`).get() as Any).next_at).toBe("2026-12-08T10:05:00.000Z");

    at("2026-12-08T10:05:01Z");
    await jobs.alarm();
    await jobs.alarm();
    const nudged = await call({ op: "nudge" });
    expect(nudged.body.data.fired).toEqual([]);
    const f = fires();
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ job_id: "j1", reason: "cron", slot: "cron:2026-12-08T10:05Z", outcome: "succeeded", labels: '["five"]', org_id: ORG, project_id: PRJ });
    expect(fake.alarm()).toBe(T("2026-12-08T10:10:00Z"));
    const row = d1.prepare(`SELECT next_at, last_fire_at, last_outcome FROM agent_jobs WHERE id = 'j1'`).get() as Any;
    expect(row).toEqual({ next_at: "2026-12-08T10:10:00.000Z", last_fire_at: "2026-12-08T10:05:01.000Z", last_outcome: "succeeded" });

    // A re-sync of the same version does not move the cursor back: no double.
    await call({ op: "sync", job: job("j1", [{ kind: "cron", expr: "*/5 * * * *", label: "five" }]) });
    await jobs.alarm();
    expect(fires()).toHaveLength(1);
  });

  it("entries due in the same minute fire once with every label", async () => {
    const { call, at, jobs, fires } = setup("2026-12-08T03:00:00Z");
    await call({ op: "sync", job: job("j2", [{ kind: "cron", expr: "0 9 * * *", label: "digest" }, { kind: "cron", expr: "0 9,11 * * *", label: "inbox" }], { tz: "Asia/Kolkata" }) });
    at("2026-12-08T03:30:02Z");
    await jobs.alarm();
    at("2026-12-08T05:30:01Z");
    await jobs.alarm();
    expect(fires().map((f) => [f.slot, JSON.parse(f.labels)])).toEqual([
      ["cron:2026-12-08T03:30Z", ["digest", "inbox"]],
      ["cron:2026-12-08T05:30Z", ["inbox"]],
    ]);
  });

  it("a once trigger fires once, then is spent", async () => {
    const { call, at, jobs, fires } = setup();
    const synced = await call({ op: "sync", job: job("j3", [{ kind: "once", at: "2026-12-08T10:30:00Z", label: "launch" }]) });
    expect(synced.body.data.nextAt).toBe("2026-12-08T10:30:00.000Z");
    at("2026-12-08T10:30:05Z");
    await jobs.alarm();
    const state = await call({ op: "state" });
    expect(state.body.data.jobs[0].nextAt).toBeNull();
    expect(fires().map((f) => [f.reason, f.labels])).toEqual([["once", '["launch"]']]);
  });
});

describe("AgentJobs: missed slots", () => {
  const hourly = [{ kind: "cron", expr: "0 * * * *" }];

  it("catch_up latest fires the most recent missed slot once, marked catch_up", async () => {
    const { call, at, jobs, fires } = setup("2026-12-08T10:02:00Z");
    await call({ op: "sync", job: job("j", hourly) });
    at("2026-12-08T13:20:00Z"); // an outage: 11:00, 12:00 and 13:00 missed
    await jobs.alarm();
    expect(fires().map((f) => [f.reason, f.slot])).toEqual([["catch_up", "cron:2026-12-08T13:00Z"]]);
    expect((await call({ op: "state" })).body.data.jobs[0].nextAt).toBe("2026-12-08T14:00:00.000Z");
  });

  it("catch_up none fires none; a missed slot older than the window is skipped; all fires at most three", async () => {
    const none = setup("2026-12-08T10:02:00Z");
    await none.call({ op: "sync", job: job("j", hourly, { policy: { catch_up: "none" } }) });
    none.at("2026-12-08T13:20:00Z");
    await none.jobs.alarm();
    expect(none.fires()).toEqual([]);

    const old = setup("2026-12-08T10:02:00Z");
    await old.call({ op: "sync", job: job("j", hourly, { policy: { catch_up_window: 15 } }) });
    old.at("2026-12-08T13:20:00Z");
    await old.jobs.alarm();
    expect(old.fires()).toEqual([]);

    const all = setup("2026-12-08T06:02:00Z");
    await all.call({ op: "sync", job: job("j", hourly, { policy: { catch_up: "all" } }) });
    all.at("2026-12-08T13:20:00Z");
    await all.jobs.alarm();
    expect(all.fires().map((f) => f.slot).sort()).toEqual(["cron:2026-12-08T11:00Z", "cron:2026-12-08T12:00Z", "cron:2026-12-08T13:00Z"]);
  });

  it("a slot handled a little late (within 90 s) is on time, not catch-up", async () => {
    const { call, at, jobs, fires } = setup();
    await call({ op: "sync", job: job("j", hourly) });
    at("2026-12-08T11:01:10Z");
    await jobs.alarm();
    expect(fires().map((f) => f.reason)).toEqual(["cron"]);
  });
});

describe("AgentJobs: overlap, pause, leases", () => {
  it("overlap skip records skipped_overlap while a lease is held", async () => {
    const { call, at, jobs, fires, fake } = setup();
    await call({ op: "sync", job: job("j", [{ kind: "cron", expr: "*/5 * * * *" }]) });
    fake.db.prepare(`INSERT INTO inflight (fire_id, job_id, started_at, attempt, lease_until) VALUES ('other', 'j', ?, 1, ?)`).run(T("2026-12-08T10:04:00Z"), T("2026-12-08T10:06:00Z"));
    at("2026-12-08T10:05:01Z");
    await jobs.alarm();
    expect(fires().map((f) => [f.outcome, f.error])).toEqual([["skipped_overlap", "a run of this job is still in flight"]]);
  });

  it("overlap allow runs anyway; an expired lease is recorded as interrupted", async () => {
    const { call, at, jobs, fires, fake, d1 } = setup();
    await call({ op: "sync", job: job("j", [{ kind: "cron", expr: "*/5 * * * *" }], { policy: { overlap: "allow" } }) });
    d1.prepare(`INSERT INTO agent_job_fires (id, org_id, project_id, job_id, reason, slot, outcome, started_at) VALUES ('old', ?, ?, 'j', 'cron', 'cron:x', 'running', '2026-12-08T10:00:00Z')`).run(ORG, PRJ);
    fake.db.prepare(`INSERT INTO inflight (fire_id, job_id, started_at, attempt, lease_until) VALUES ('old', 'j', ?, 1, ?)`).run(T("2026-12-08T10:00:00Z"), T("2026-12-08T10:06:00Z"));
    at("2026-12-08T10:05:01Z");
    await jobs.alarm();
    at("2026-12-08T10:06:30Z");
    await jobs.alarm();
    const byId = Object.fromEntries(fires().map((f) => [f.id, f]));
    expect(byId.old).toMatchObject({ outcome: "failed", error: "interrupted" });
    expect(Object.values(byId).filter((f: Any) => f.slot === "cron:2026-12-08T10:05Z")[0]).toMatchObject({ outcome: "succeeded" });
  });

  it("a paused job records skipped_paused; resuming clears its failures", async () => {
    const { call, at, jobs, fires } = setup();
    await call({ op: "sync", job: job("j", [{ kind: "cron", expr: "*/5 * * * *" }], { pausedReason: "failures" }) });
    at("2026-12-08T10:05:01Z");
    await jobs.alarm();
    expect(fires().map((f) => f.outcome)).toEqual(["skipped_paused"]);
    const resumed = await call({ op: "sync", job: job("j", [{ kind: "cron", expr: "*/5 * * * *" }], { version: 2 }) });
    expect(resumed.body.data).toMatchObject({ pausedReason: null, failures: 0, nextAt: "2026-12-08T10:10:00.000Z" });
  });

  it("a disabled job never fires and has no next time", async () => {
    const { call, at, jobs, fires, fake } = setup();
    const s = await call({ op: "sync", job: job("j", [{ kind: "cron", expr: "*/5 * * * *" }], { enabled: false }) });
    expect(s.body.data.nextAt).toBeNull();
    expect(fake.alarm()).toBeNull();
    at("2026-12-08T10:05:01Z");
    await jobs.alarm();
    expect(fires()).toEqual([]);
  });
});

describe("AgentJobs: versions, tombstones, Run now", () => {
  it("an older spec_version is ignored; a tombstone stops the job for good", async () => {
    const { call, at, jobs, fires } = setup();
    await call({ op: "sync", job: job("j", [{ kind: "cron", expr: "*/5 * * * *" }], { version: 3 }) });
    const stale = await call({ op: "sync", job: job("j", [{ kind: "cron", expr: "0 0 * * *" }], { version: 2 }) });
    expect(stale.body.data).toMatchObject({ specVersion: 3, nextAt: "2026-12-08T10:05:00.000Z" });
    const del = await call({ op: "sync", job: { ...job("j", [], { version: 4 }), deleted: true } });
    expect(del.body.data).toMatchObject({ deleted: true, nextAt: null });
    const revived = await call({ op: "sync", job: job("j", [{ kind: "cron", expr: "*/5 * * * *" }], { version: 5 }) });
    expect(revived.body.data.deleted).toBe(true);
    at("2026-12-08T10:05:01Z");
    await jobs.alarm();
    expect(fires()).toEqual([]);
    expect((await call({ op: "run", jobId: "j", by: "user:u" })).status).toBe(404);
  });

  it("Run now fires at once as manual; dry run is recorded as dry_run", async () => {
    const { call, fires } = setup();
    await call({ op: "sync", job: job("j", [{ kind: "cron", expr: "0 0 * * *" }]) });
    const run = await call({ op: "run", jobId: "j", by: "user:u1" });
    expect(run.body.data.fire).toMatchObject({ reason: "manual", outcome: "succeeded" });
    const dry = await call({ op: "run", jobId: "j", by: "user:u1", dryRun: true });
    expect(dry.body.data.fire.outcome).toBe("dry_run");
    expect(fires().map((f) => [f.reason, f.outcome, f.by, f.dry_run])).toEqual(
      expect.arrayContaining([
        ["manual", "succeeded", "user:u1", 0],
        ["manual", "dry_run", "user:u1", 1],
      ]),
    );
    expect((await call({ op: "run", jobId: "nope", by: "user:u1" })).status).toBe(404);
    expect((await call({ op: "bogus" })).status).toBe(400);
  });

  it("an event no job takes is accepted and fires nothing (JB-9)", async () => {
    const { call } = setup();
    const r = await call({ op: "event", kind: "prompt", facts: { kind: "prompt", prompt: "mpr_1", choice: "approve", by_user: "U1", at: "2026-12-08T10:00:00Z" } });
    expect(r.body.data).toEqual({ accepted: true, fired: [], waiting: [] });
  });
});

describe("AgentJobs: the monthly fire limit and metering (JB-4)", () => {
  it("a scheduled fire over limit.job_fires_monthly records skipped_quota; fires are flushed to metering once per alarm", async () => {
    const { call, at, jobs, fires, d1 } = setup("2026-12-08T10:02:30Z");
    await call({ op: "sync", job: job("q", [{ kind: "cron", expr: "* * * * *" }]), limits: { firesMonthly: 2 } });
    for (const t of ["10:03:01", "10:04:01", "10:05:01"]) {
      at(`2026-12-08T${t}Z`);
      await jobs.alarm();
      await jobs.alarm(); // a second alarm in the same minute flushes nothing twice
    }
    expect(fires().map((f: Any) => f.outcome)).toEqual(["succeeded", "succeeded", "skipped_quota"]);
    expect(fires()[2].error).toMatch(/limit\.job_fires_monthly/);
    const metered = d1.prepare(`SELECT org_id, resource_id, metric, quantity, idempotency_key FROM metering_usage_records ORDER BY idempotency_key`).all() as Any[];
    expect(metered).toEqual([
      { org_id: ORG, resource_id: PRJ, metric: "job_fires", quantity: 1, idempotency_key: `jobs:${PRJ}:1` },
      { org_id: ORG, resource_id: PRJ, metric: "job_fires", quantity: 1, idempotency_key: `jobs:${PRJ}:2` },
    ]);
    // A bigger plan (the next sync carries it) lets the next minute fire.
    await call({ op: "sync", job: job("q", [{ kind: "cron", expr: "* * * * *" }]), limits: { firesMonthly: null } });
    at("2026-12-08T10:06:01Z");
    await jobs.alarm();
    expect(fires().map((f: Any) => f.outcome).pop()).toBe("succeeded");
  });

  it("the limit is the org's: fires metered by its other agents count", async () => {
    const { call, d1 } = setup();
    d1.prepare(`INSERT INTO metering_usage_records (id, org_id, resource_id, metric, quantity, idempotency_key, recorded_at) VALUES ('m1', ?, 'prj-other', 'job_fires', 5, 'jobs:prj-other:1', '2026-12-03T00:00:00.000Z')`).run(ORG);
    await call({ op: "sync", job: job("r", [{ kind: "cron", expr: "@daily" }]), limits: { firesMonthly: 5 } });
    expect((await call({ op: "run", jobId: "r", by: "user:u" })).body.data.fire.outcome).toBe("skipped_quota");
    // A dry run calls nothing and is never refused or counted.
    expect((await call({ op: "run", jobId: "r", by: "user:u", dryRun: true })).body.data.fire.outcome).toBe("dry_run");
    expect(d1.prepare(`SELECT COUNT(*) AS n FROM metering_usage_records`).get()).toEqual({ n: 1 });
  });
});

describe("jobs-worker: doors and the sweeper", () => {
  function fleet(start: string) {
    const d1 = migratedDatabase();
    const instances = new Map<string, AgentJobs>();
    let now = T(start);
    const env = { ENVIRONMENT: "test", PLATFORM_DB: d1Over(d1) } as unknown as Env;
    env.AGENT_JOBS = {
      idFromName: (n: string) => n,
      get: (id: string) => ({
        fetch: (url: string, init?: RequestInit) => {
          let inst = instances.get(id);
          if (!inst) {
            inst = new AgentJobs(fakeState().state as never, env);
            inst.clock = () => now;
            inst.fetcher = async () => new Response("{}", { status: 200 });
            inst.resolver = async () => ["93.184.216.34"];
            instances.set(id, inst);
          }
          return inst.fetch(new Request(url, init));
        },
      }),
    } as unknown as DurableObjectNamespace;
    const post = async (path: string, body: unknown) => {
      const res = await worker.fetch(new Request(`https://jobs${path}`, { method: "POST", body: JSON.stringify(body) }), env);
      return { status: res.status, body: (await res.json()) as Any };
    };
    return { d1, env, instances, post, at: (s: string) => (now = T(s)) };
  }

  it("/health reports jobs: true; the doors reach the agent's DO", async () => {
    const f = fleet("2026-12-08T10:02:00Z");
    const health = await worker.fetch(new Request("https://jobs/health"), f.env);
    expect(((await health.json()) as Any).data).toMatchObject({ service: "jobs-worker", jobs: true, database: true });
    const s = await f.post("/internal/jobs/sync", { orgId: ORG, projectId: PRJ, job: job("j", [{ kind: "cron", expr: "* * * * *" }]) });
    expect(s.status).toBe(200);
    expect([...f.instances.keys()]).toEqual([`${ORG}:${PRJ}`]);
    expect((await f.post("/internal/jobs/run", { orgId: ORG, projectId: PRJ, jobId: "j", by: "user:u" })).body.data.fire.outcome).toBe("succeeded");
    expect((await f.post("/internal/jobs/sync", { projectId: PRJ })).status).toBe(422);
    expect((await f.post("/internal/jobs/nope", { orgId: ORG, projectId: PRJ })).status).toBe(404);
  });

  it("the secret door checks its input, needs the vault key, and knows only live jobs of the agent", async () => {
    const f = fleet("2026-12-08T10:02:00Z");
    const body = { orgId: ORG, projectId: PRJ, jobId: "j", name: "API_TOKEN", value: "v", by: "user:u" };
    expect((await f.post("/internal/jobs/secret", { ...body, name: "lower" })).status).toBe(422);
    expect((await f.post("/internal/jobs/secret", { ...body, value: "" })).status).toBe(422);
    expect((await f.post("/internal/jobs/secret", { ...body, value: "x".repeat(4097) })).status).toBe(422);
    insertCatalogRow(f.d1, "j");
    expect((await f.post("/internal/jobs/secret", body)).status).toBe(503); // no VAULT_KEK_V1
    (f.env as Any).VAULT_KEK_V1 = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
    expect((await f.post("/internal/jobs/secret", { ...body, projectId: "prj-2" })).status).toBe(404);
    const set = await f.post("/internal/jobs/secret", body);
    expect(set.body.data).toMatchObject({ name: "API_TOKEN", setBy: "user:u" });
    expect(JSON.stringify(set.body)).not.toContain('"v"');
    for (let i = 0; i < 9; i++) expect((await f.post("/internal/jobs/secret", { ...body, name: `S${i}` })).status).toBe(200);
    expect((await f.post("/internal/jobs/secret", { ...body, name: "ELEVENTH" })).status).toBe(409);
    expect((await f.post("/internal/jobs/secret", { ...body, value: "replaced" })).status).toBe(200); // a replace is not a new one
    expect((await f.post("/internal/jobs/secret", { ...body, value: null })).body.data).toEqual({ name: "API_TOKEN", deleted: true });
  });

  it("the sweeper nudges an agent whose alarm looks lost, and fires nothing itself", async () => {
    const f = fleet("2026-12-08T10:02:00Z");
    // A job D1 knows and the DO has never heard of (its sync was lost).
    const spec = job("j", [{ kind: "cron", expr: "*/5 * * * *" }]).spec;
    f.d1.prepare(
      `INSERT INTO agent_jobs (id, org_id, project_id, name, spec, spec_version, next_at, created_by, updated_by) VALUES ('j', ?, ?, 'j', ?, 1, '2026-12-08T10:00:00.000Z', 'user:u', 'user:u')`,
    ).run(ORG, PRJ, JSON.stringify(spec));
    expect(await sweep(f.env, T("2026-12-08T10:01:00Z"))).toBe(0); // not yet 2 minutes late
    f.at("2026-12-08T10:03:00Z");
    expect(await sweep(f.env, T("2026-12-08T10:03:00Z"))).toBe(1);
    // The DO took the job from D1, looking forward from now; next_at copied back.
    expect((f.d1.prepare(`SELECT next_at FROM agent_jobs WHERE id = 'j'`).get() as Any).next_at).toBe("2026-12-08T10:05:00.000Z");
    expect(f.d1.prepare(`SELECT COUNT(*) AS n FROM agent_job_fires`).get()).toEqual({ n: 0 });
    // Nothing overdue now: the next sweep nudges nobody.
    expect(await sweep(f.env, T("2026-12-08T10:04:00Z"))).toBe(0);
  });
});

describe("migration 440", () => {
  it("is registered with its checksum", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const sql = readFileSync(resolve(here, "../../../packages/db/src/migrations/440_agent_jobs/up.sql"));
    const entry = manifest.migrations.find((m) => m.id === "440_agent_jobs");
    expect(entry?.checksum).toBe(createHash("sha256").update(sql).digest("hex"));
  });
});
