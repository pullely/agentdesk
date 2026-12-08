import { AgentJobs } from "@jobs-worker/agent-jobs";
import type { Env } from "@jobs-worker/env";
import { parseJobSpec, type SyncedJob } from "@saas/agent-core/jobs";
import { createAgentsRepository, createJobsRepository, createVault, kekRingFromEnv } from "@saas/db/agents";
import { createSqlExecutor } from "@saas/db/d1";
import { createHmac } from "node:crypto";
import { fakeState } from "./fake-do";
import { d1Over, migratedDatabase } from "./sqlite-d1";

// agentdesk-agent-jobs JB-5: the http action through the AgentJobs DO — the
// rendered request with vault secrets, status, time and captures, the
// refusals (redirect, private address, allow-list), retries with one
// Idempotency-Key, signing, and the two-entry IST schedule.

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const ORG = "0e8b5a3c-1111-4222-8333-444455556666";
const PRJ = "7f1c2d3e-aaaa-4bbb-8ccc-ddddeeeeffff";
const JOB = "11111111-2222-4333-8444-555566667777";
const tenant = { orgId: ORG, projectId: PRJ };
const T = (s: string) => Date.parse(s);
const hex = (u: string) => u.replace(/-/g, "");
const TEST_KEK = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

type Reply = Response | ((signal: AbortSignal | undefined) => Promise<Response>);

function setup(start = "2026-12-08T10:02:00Z", addresses: string[] = ["93.184.216.34"]) {
  const d1 = migratedDatabase();
  const env = { ENVIRONMENT: "test", PLATFORM_DB: d1Over(d1), VAULT_KEK_V1: TEST_KEK, CONSOLE_URL: "https://console.example" } as unknown as Env;
  const fake = fakeState();
  const jobs = new AgentJobs(fake.state as never, env);
  let now = T(start);
  jobs.clock = () => now;
  const sent: Sent[] = [];
  const replies: Reply[] = [];
  jobs.fetcher = async (url, init) => {
    sent.push({ url, method: String(init?.method), headers: { ...(init?.headers as Record<string, string>) }, body: (init?.body as string | undefined) ?? null });
    expect(init?.redirect).toBe("manual");
    const r = replies.shift() ?? new Response("{}", { status: 200 });
    return typeof r === "function" ? r(init?.signal ?? undefined) : r;
  };
  const resolved: string[] = [];
  jobs.resolver = async (host) => {
    resolved.push(host);
    return addresses;
  };
  const call = async (req: Record<string, unknown>) => {
    const res = await jobs.fetch(new Request("https://agent-jobs/call", { method: "POST", body: JSON.stringify({ ...req, tenant }) }));
    return { status: res.status, body: (await res.json()) as Any };
  };
  d1.prepare(`INSERT INTO projects_projects (id, org_id, name, slug, slug_lower) VALUES (?, ?, 'Standup bot', 'standup-bot', 'standup-bot')`).run(PRJ, ORG);
  const catalog = (id: string, name = "standup") =>
    d1.prepare(`INSERT INTO agent_jobs (id, org_id, project_id, name, spec, created_by, updated_by) VALUES (?, ?, ?, ?, '{}', 'user:u', 'user:u')`).run(id, ORG, PRJ, name);
  const db = createSqlExecutor(env.PLATFORM_DB!);
  const secret = async (name: string, value: string, jobId = JOB) => {
    const vault = createVault(createAgentsRepository(db), kekRingFromEnv(env as unknown as Record<string, unknown>)!);
    const ref = await vault.put(ORG, "tool_key", value);
    await createJobsRepository(db).putSecret(jobId, name, ref, "user:u");
  };
  const allowList = (hosts: unknown) =>
    d1.prepare(`INSERT INTO config_settings (id, org_id, scope_kind, key, value) VALUES (?, ?, 'organization', 'jobs.http_allowed_hosts', ?)`).run(crypto.randomUUID(), ORG, JSON.stringify(hosts));
  const fires = () => d1.prepare(`SELECT * FROM agent_job_fires ORDER BY started_at, id`).all() as Any[];
  const at = (s: string) => {
    now = T(s);
  };
  return { d1, env, jobs, fake, call, at, fires, sent, replies, resolved, catalog, secret, allowList };
}

function job(action: Record<string, unknown>, extra: { triggers?: unknown[]; policy?: unknown; tz?: string; id?: string; params?: Record<string, unknown> } = {}): SyncedJob {
  return {
    id: extra.id ?? JOB,
    name: "standup",
    tz: extra.tz ?? "UTC",
    enabled: true,
    pausedReason: null,
    spec: parseJobSpec({ triggers: extra.triggers ?? [], action: { kind: "http", ...action }, policy: extra.policy ?? {}, params: extra.params ?? {} }),
    specVersion: 1,
  };
}

const json = (v: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", ...headers } });

describe("the http action: the request and what is kept", () => {
  it("sends the rendered request with the vault secret and the fixed headers, and keeps status, time, excerpt and captures with secrets redacted", async () => {
    const h = setup();
    h.catalog(JOB);
    await h.secret("API_TOKEN", "tok-very-secret-9");
    await h.call({
      op: "sync",
      job: job(
        {
          url: "https://hooks.example.com/run/{{params.team}}?label={{fire.labels}}",
          headers: { authorization: "Bearer {{secret.API_TOKEN}}", "x-team": "{{params.team}}" },
          body: '{"agent": "{{agent.name}}", "job": "{{job.name}}", "text": "{{params.greeting}}", "fire": "{{fire.id}}", "url": "{{console.fire_url}}"}',
          capture: [
            { name: "session_url", path: "$.session.url" },
            { name: "first", path: "$.items[0].id" },
            { name: "echo", path: "$.echo" },
          ],
        },
        { params: { team: "core team", greeting: 'hi "all"' } },
      ),
    });
    h.replies.push(json({ session: { url: "https://app.example/s/1" }, items: [{ id: 7 }], echo: "got tok-very-secret-9", pad: "x".repeat(6000) }, 201));
    const r = await h.call({ op: "run", jobId: JOB, by: "user:u" });
    const fire = r.body.data.fire;
    expect(fire).toMatchObject({ outcome: "succeeded", reason: "manual", error: null });

    expect(h.sent).toHaveLength(1);
    const s = h.sent[0]!;
    expect(s.method).toBe("POST");
    expect(s.url).toBe("https://hooks.example.com/run/core%20team?label=%5B%5D");
    expect(s.headers).toMatchObject({
      authorization: "Bearer tok-very-secret-9",
      "x-team": "core team",
      "content-type": "application/json",
      "user-agent": "agentdesk-jobs/1",
      "x-agentdesk-job": `job_${hex(JOB)}`,
    });
    const firePublic = `jf_${hex(fire.id)}`;
    expect(s.headers["x-agentdesk-fire"]).toBe(firePublic);
    expect(s.headers["idempotency-key"]).toBe(firePublic);
    const body = JSON.parse(s.body!);
    expect(body).toEqual({
      agent: "Standup bot",
      job: "standup",
      text: 'hi "all"',
      fire: firePublic,
      url: `https://console.example/orgs/org_${hex(ORG)}/agents/prj_${hex(PRJ)}/jobs/job_${hex(JOB)}?fire=${firePublic}`,
    });
    expect(h.resolved).toEqual(["hooks.example.com"]);

    const row = h.fires()[0];
    expect(row).toMatchObject({ outcome: "succeeded", http_status: 201, attempt: 1, error: null });
    expect(typeof row.duration_ms).toBe("number");
    expect(JSON.parse(row.captured)).toEqual({ session_url: "https://app.example/s/1", first: 7, echo: "got ‹secret API_TOKEN›" });
    expect(new TextEncoder().encode(row.response_excerpt).byteLength).toBeLessThanOrEqual(4096);
    expect(row.response_excerpt).toContain("‹secret API_TOKEN›");
    expect(row.response_excerpt).not.toContain("tok-very-secret-9");
  });

  it("a status outside success fails with the status kept; a missing secret fails without a request", async () => {
    const h = setup();
    h.catalog(JOB);
    await h.call({ op: "sync", job: job({ url: "https://hooks.example.com/x", headers: { authorization: "Bearer {{secret.API_TOKEN}}" } }) });
    const missing = (await h.call({ op: "run", jobId: JOB, by: "user:u" })).body.data.fire;
    expect(missing).toMatchObject({ outcome: "failed", error: "the secret API_TOKEN is not set" });
    expect(h.sent).toHaveLength(0);

    await h.secret("API_TOKEN", "tok-abcdef");
    h.replies.push(new Response("bad tok-abcdef", { status: 400 }));
    const bad = (await h.call({ op: "run", jobId: JOB, by: "user:u" })).body.data.fire;
    expect(bad).toMatchObject({ outcome: "failed", error: "the endpoint answered 400" });
    expect(h.fires().find((f) => f.id === bad.id)).toMatchObject({ http_status: 400, response_excerpt: "bad ‹secret API_TOKEN›" });
  });

  it("signs the body with the job's SIGNING_SECRET, as outgoing webhooks do", async () => {
    const h = setup();
    h.catalog(JOB);
    await h.call({ op: "sync", job: job({ url: "https://hooks.example.com/x", body: '{"a": 1}', sign: true }) });
    expect((await h.call({ op: "run", jobId: JOB, by: "user:u" })).body.data.fire).toMatchObject({ outcome: "failed", error: "signing is on but the job has no SIGNING_SECRET secret" });
    await h.secret("SIGNING_SECRET", "whsec-test-1");
    await h.call({ op: "run", jobId: JOB, by: "user:u" });
    const s = h.sent[0]!;
    const ts = s.headers["x-agentdesk-timestamp"]!;
    expect(ts).toBe(String(T("2026-12-08T10:02:00Z") / 1000));
    expect(s.headers["x-agentdesk-signature"]).toBe(`sha256=${createHmac("sha256", "whsec-test-1").update(`${ts}.{"a": 1}`).digest("hex")}`);
  });
});

describe("the http action: refused before or without following", () => {
  it("a redirect is not followed and fails", async () => {
    const h = setup();
    h.catalog(JOB);
    await h.call({ op: "sync", job: job({ url: "https://hooks.example.com/x" }) });
    h.replies.push(new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } }));
    const fire = (await h.call({ op: "run", jobId: JOB, by: "user:u" })).body.data.fire;
    expect(fire).toMatchObject({ outcome: "failed", error: "the endpoint answered 302 (a redirect; redirects are not followed)" });
    expect(h.sent.map((s) => s.url)).toEqual(["https://hooks.example.com/x"]);
  });

  it.each([
    ["127.0.0.1", "loopback"],
    ["10.1.2.3", "private"],
    ["169.254.169.254", "link-local or metadata"],
    ["100.64.0.1", "CGNAT"],
    ["fd00:ec2::254", "unique-local or metadata"],
    ["::ffff:192.168.0.1", "private"],
  ])("a host resolving to %s (%s) fails without a request", async (address, why) => {
    const h = setup("2026-12-08T10:02:00Z", ["93.184.216.34", address]);
    h.catalog(JOB);
    await h.call({ op: "sync", job: job({ url: "https://internal.example.com/x" }) });
    const fire = (await h.call({ op: "run", jobId: JOB, by: "user:u" })).body.data.fire;
    expect(fire.outcome).toBe("failed");
    expect(fire.error).toContain(`resolves to a ${why} address`);
    expect(h.sent).toHaveLength(0);
  });

  it("a host outside the org's allow-list fails without a request; a listed host is called", async () => {
    const h = setup();
    h.catalog(JOB);
    h.allowList(["api.partner.example", "*.hooks.example.com"]);
    await h.call({ op: "sync", job: job({ url: "https://hooks.example.com/x" }) });
    const off = (await h.call({ op: "run", jobId: JOB, by: "user:u" })).body.data.fire;
    expect(off).toMatchObject({ outcome: "failed", error: "hooks.example.com is not on the organization's host allow-list (jobs.http_allowed_hosts)" });
    expect(h.sent).toHaveLength(0);
    expect(h.resolved).toHaveLength(0);

    await h.call({ op: "sync", job: { ...job({ url: "https://eu.hooks.example.com/x" }), specVersion: 2 } });
    expect((await h.call({ op: "run", jobId: JOB, by: "user:u" })).body.data.fire.outcome).toBe("succeeded");
    expect(h.sent.map((s) => s.url)).toEqual(["https://eu.hooks.example.com/x"]);
  });
});

describe("the http action: retries (design §5)", () => {
  const slow: Reply = (signal) =>
    new Promise((_, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });

  it("retry none makes one attempt on a timeout", async () => {
    const h = setup();
    h.catalog(JOB);
    await h.call({ op: "sync", job: job({ url: "https://hooks.example.com/x", timeout_seconds: 1 }) });
    h.replies.push(slow);
    const fire = (await h.call({ op: "run", jobId: JOB, by: "user:u" })).body.data.fire;
    expect(fire).toMatchObject({ outcome: "timed_out", error: "no response within 1 s" });
    expect(h.sent).toHaveLength(1);
    expect(h.fake.alarm()).toBeNull();
    expect(h.fires()[0]).toMatchObject({ outcome: "timed_out", attempt: 1 });
  });

  it("retry {attempts: 3} retries a 503 with the same Idempotency-Key after a doubling backoff", async () => {
    const h = setup();
    h.catalog(JOB);
    await h.call({ op: "sync", job: job({ url: "https://hooks.example.com/x" }, { policy: { retry: { attempts: 3, backoff_seconds: 30 } } }) });
    h.replies.push(new Response("busy", { status: 503 }), new Response("busy", { status: 503 }), json({ ok: true }));
    const first = (await h.call({ op: "run", jobId: JOB, by: "user:u" })).body.data.fire;
    expect(first).toMatchObject({ outcome: "running", error: "the endpoint answered 503" });
    expect(h.fires()[0]).toMatchObject({ outcome: "running", attempt: 1, http_status: 503 });
    expect(h.fake.alarm()).toBe(T("2026-12-08T10:02:30Z"));

    // While a retry waits, the fire is in flight: overlap: skip skips another.
    expect((await h.call({ op: "run", jobId: JOB, by: "user:u" })).body.data.fire.outcome).toBe("skipped_overlap");

    h.at("2026-12-08T10:02:30Z");
    await h.jobs.alarm();
    expect(h.fake.alarm()).toBe(T("2026-12-08T10:03:30Z"));
    h.at("2026-12-08T10:03:30Z");
    await h.jobs.alarm();

    expect(h.sent).toHaveLength(3);
    const keys = h.sent.map((s) => s.headers["idempotency-key"]);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toBe(`jf_${hex(first.id)}`);
    const row = h.fires().find((f) => f.id === first.id);
    expect(row).toMatchObject({ outcome: "succeeded", attempt: 3, http_status: 200, error: null });
    // Metered once, whatever the attempts.
    expect(h.d1.prepare(`SELECT SUM(quantity) AS n FROM metering_usage_records WHERE metric = 'job_fires'`).get()).toEqual({ n: 1 });
  });

  it("gives up after 1 + attempts tries, and never retries a 4xx", async () => {
    const h = setup();
    h.catalog(JOB);
    await h.call({ op: "sync", job: job({ url: "https://hooks.example.com/x" }, { policy: { retry: { attempts: 1, backoff_seconds: 30 } } }) });
    h.replies.push(new Response("", { status: 500 }), new Response("", { status: 502 }));
    await h.call({ op: "run", jobId: JOB, by: "user:u" });
    h.at("2026-12-08T10:02:30Z");
    await h.jobs.alarm();
    expect(h.sent).toHaveLength(2);
    expect(h.fires()).toHaveLength(1);
    expect(h.fires()[0]).toMatchObject({ outcome: "failed", attempt: 2, http_status: 502 });

    h.replies.push(new Response("", { status: 404 }));
    expect((await h.call({ op: "run", jobId: JOB, by: "user:u" })).body.data.fire.outcome).toBe("failed");
    expect(h.sent).toHaveLength(3);
    expect(h.fake.alarm()).toBeNull();
  });
});

describe("the http action: a two-entry IST schedule (the JB-5 demo)", () => {
  it("calls at 09:00 with both labels and at 11:00 with inbox only", async () => {
    const h = setup("2026-12-08T03:00:00Z");
    h.catalog(JOB);
    await h.call({
      op: "sync",
      job: job(
        { url: "https://inspector.example.com/in", body: '{"labels": {{json fire.labels}}, "local": "{{fire.local}}", "first": {{json fire.first_today}}}' },
        {
          tz: "Asia/Kolkata",
          triggers: [
            { kind: "cron", expr: "0 9 * * *", label: "digest" },
            { kind: "cron", expr: "0 9,11 * * *", label: "inbox" },
          ],
        },
      ),
    });
    expect(h.fake.alarm()).toBe(T("2026-12-08T03:30:00Z"));
    h.at("2026-12-08T03:30:01Z");
    await h.jobs.alarm();
    expect(h.fake.alarm()).toBe(T("2026-12-08T05:30:00Z"));
    h.at("2026-12-08T05:30:01Z");
    await h.jobs.alarm();

    expect(h.sent.map((s) => JSON.parse(s.body!))).toEqual([
      { labels: ["digest", "inbox"], local: "2026-12-08 09:00", first: true },
      { labels: ["inbox"], local: "2026-12-08 11:00", first: false },
    ]);
    expect(h.fires().map((f) => [f.outcome, f.labels])).toEqual([
      ["succeeded", '["digest","inbox"]'],
      ["succeeded", '["inbox"]'],
    ]);
  });
});
