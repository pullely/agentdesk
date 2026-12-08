import { jest } from "@jest/globals";
import { AgentJobs } from "@jobs-worker/agent-jobs";
import worker from "@jobs-worker/index";
import { signWebhook, WEBHOOK_MAX_BODY } from "@jobs-worker/hooks";
import type { Env } from "@jobs-worker/env";
import { parseJobSpec } from "@saas/agent-core/jobs";
import type { DatabaseSync } from "node:sqlite";
import { fakeState } from "./fake-do";
import { d1Over, migratedDatabase } from "./sqlite-d1";

// agentdesk-agent-jobs JB-10: inbound webhooks (design §2.3) and the relay
// action (§3.2). A correctly signed request fires the job; a bad signature,
// an old timestamp and a replay get 401 and fire nothing; after a rotation
// both secrets work for 24 hours, then only the new one. The relay action
// puts one `job` event on the relay; an ended relay is relay_closed.

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const PRJ = "bbbbbbbb-0000-4000-8000-000000000002";
const JOB = "cccccccc-0000-4000-8000-000000000003";
const USER = "dddddddd-0000-4000-8000-000000000004";
const CLIENT = "eeeeeeee-0000-4000-8000-000000000005";
const TRIGGER = "jt_hook0001";
const JOB_PUBLIC = `job_${JOB.replace(/-/g, "")}`;
const KEK = Buffer.from(new Uint8Array(32).fill(9)).toString("base64");
const T = (s: string) => Date.parse(s);

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

function fleet(start = "2026-12-08T10:00:00Z") {
  const d1: DatabaseSync = migratedDatabase();
  let now = T(start);
  const clock = jest.spyOn(Date, "now").mockImplementation(() => now);
  const instances = new Map<string, AgentJobs>();
  const env = { ENVIRONMENT: "test", PLATFORM_DB: d1Over(d1), VAULT_KEK_V1: KEK, PUBLIC_API_ORIGIN: "https://api.example/" } as unknown as Env;
  const ran: Any[] = [];
  env.AGENT_JOBS = {
    idFromName: (n: string) => n,
    get: (id: string) => ({
      fetch: (url: string, init?: RequestInit) => {
        let inst = instances.get(id);
        if (!inst) {
          inst = new AgentJobs(fakeState().state as never, env);
          inst.clock = () => now;
          inst.fetcher = async (u, i) => (ran.push({ url: u, body: i?.body }), new Response("{}", { status: 200 }));
          inst.resolver = async () => ["93.184.216.34"];
          instances.set(id, inst);
        }
        return inst.fetch(new Request(url, init));
      },
    }),
  } as unknown as DurableObjectNamespace;
  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await worker.fetch(new Request(`https://jobs${path}`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) }), env);
    return { status: res.status, body: (await res.json()) as Any };
  };
  const fires = () => d1.prepare(`SELECT * FROM agent_job_fires ORDER BY started_at, id`).all() as Any[];
  return { d1, env, post, fires, ran, at: (s: string) => (now = T(s)), now: () => now, restore: () => clock.mockRestore() };
}

type Fleet = ReturnType<typeof fleet>;

async function saveJob(f: Fleet, triggers: unknown[], action: unknown = { kind: "http", url: "https://example.com/hook", method: "POST", body: '{"got": {{event.body}}}' }) {
  const spec = parseJobSpec({ triggers, action });
  const exists = f.d1.prepare(`SELECT spec_version FROM agent_jobs WHERE id = ?`).get(JOB) as Any;
  const version = exists ? exists.spec_version + 1 : 1;
  if (exists) f.d1.prepare(`UPDATE agent_jobs SET spec = ?, spec_version = ? WHERE id = ?`).run(JSON.stringify(spec), version, JOB);
  else
    f.d1
      .prepare(`INSERT INTO agent_jobs (id, org_id, project_id, name, spec, spec_version, created_by, updated_by) VALUES (?, ?, ?, 'hooked', ?, 1, ?, ?)`)
      .run(JOB, ORG, PRJ, JSON.stringify(spec), USER, USER);
  const synced = await f.post("/internal/jobs/sync", { orgId: ORG, projectId: PRJ, job: { id: JOB, name: "hooked", tz: "UTC", enabled: true, pausedReason: null, spec, specVersion: version } });
  expect(synced.status).toBe(200);
  return (await f.post("/internal/jobs/webhooks", { orgId: ORG, projectId: PRJ, jobId: JOB })).body.data.webhooks as Array<{ trigger: string; url: string; secret: string | null }>;
}

async function deliver(f: Fleet, secret: string, body: string, o: { ts?: number; signature?: string } = {}) {
  const ts = String(o.ts ?? Math.floor(f.now() / 1000));
  const signature = o.signature ?? (await signWebhook(secret, ts, body));
  return f.post(`/internal/jobs/hook/${JOB_PUBLIC}/${TRIGGER}`, body, { "content-type": "application/json", "x-agentdesk-timestamp": ts, "x-agentdesk-signature": signature });
}

describe("inbound webhooks (JB-10)", () => {
  let f: Fleet;
  afterEach(() => f.restore());

  it("a webhook trigger's secret is made once and shown once, with its URL", async () => {
    f = fleet();
    const hooks = await saveJob(f, [{ id: TRIGGER, kind: "webhook" }]);
    expect(hooks).toEqual([{ trigger: TRIGGER, url: `https://api.example/v1/hooks/jobs/${JOB_PUBLIC}/${TRIGGER}`, secret: expect.stringMatching(/^whsec_[0-9a-f]{64}$/) }]);
    // The vault has it; D1 only names the entry.
    const row = f.d1.prepare(`SELECT * FROM agent_job_webhooks WHERE trigger_id = ?`).get(TRIGGER) as Any;
    expect(row.job_id).toBe(JOB);
    expect(JSON.stringify(f.d1.prepare(`SELECT * FROM agent_job_webhooks`).all())).not.toContain(hooks[0]!.secret!);
    // Asked again, it is not shown again.
    expect((await f.post("/internal/jobs/webhooks", { orgId: ORG, projectId: PRJ, jobId: JOB })).body.data.webhooks[0].secret).toBeNull();
    // A trigger taken out of the job loses its secret.
    await saveJob(f, [{ kind: "manual" }]);
    expect(f.d1.prepare(`SELECT * FROM agent_job_webhooks`).all()).toEqual([]);
  });

  it("a correctly signed request fires the job with its body; a bad signature, an old timestamp and a replay get 401 without a fire", async () => {
    f = fleet();
    const [hook] = await saveJob(f, [{ id: TRIGGER, kind: "webhook" }]);
    const body = JSON.stringify({ order: 42, note: "ship it" });

    const good = await deliver(f, hook!.secret!, body);
    expect(good.status).toBe(202);
    expect(good.body.data.fire).toEqual({ id: expect.stringMatching(/^jf_/), outcome: "succeeded" });
    expect(f.fires().map((x) => [x.reason, x.outcome])).toEqual([["webhook", "succeeded"]]);
    expect(JSON.parse(f.fires()[0].events)).toEqual([{ kind: "webhook", trigger: TRIGGER, at: "2026-12-08T10:00:00.000Z", body: { order: 42, note: "ship it" } }]);
    // The action saw the body as {{event.body}}.
    expect(JSON.parse(String(f.ran[0].body))).toEqual({ got: { order: 42, note: "ship it" } });

    // The same request again: a replay.
    const replay = await deliver(f, hook!.secret!, body);
    expect(replay.status).toBe(401);
    expect(replay.body.error.message).toMatch(/replay/);
    // Signed with another secret, or over another body.
    expect((await deliver(f, "whsec_wrong", body)).status).toBe(401);
    expect((await deliver(f, hook!.secret!, body, { signature: await signWebhook(hook!.secret!, String(Math.floor(f.now() / 1000)), "{}") })).status).toBe(401);
    // A timestamp more than five minutes off, either way.
    expect((await deliver(f, hook!.secret!, body, { ts: Math.floor(f.now() / 1000) - 301 })).status).toBe(401);
    expect((await deliver(f, hook!.secret!, body, { ts: Math.floor(f.now() / 1000) + 301 })).status).toBe(401);
    // No signature at all.
    expect((await f.post(`/internal/jobs/hook/${JOB_PUBLIC}/${TRIGGER}`, body)).status).toBe(401);
    expect(f.fires()).toHaveLength(1);

    // A different, freshly signed request fires again.
    f.at("2026-12-08T10:00:05Z");
    expect((await deliver(f, hook!.secret!, JSON.stringify({ order: 43 }))).status).toBe(202);
    expect(f.fires()).toHaveLength(2);
  });

  it("refuses an unknown job or trigger, a body over 32 KB and a body that is not JSON", async () => {
    f = fleet();
    const [hook] = await saveJob(f, [{ id: TRIGGER, kind: "webhook" }]);
    expect((await f.post(`/internal/jobs/hook/job_00000000000040008000000000000000/${TRIGGER}`, "{}")).status).toBe(404);
    expect((await f.post(`/internal/jobs/hook/${JOB_PUBLIC}/jt_other01`, "{}")).status).toBe(404);
    expect((await deliver(f, hook!.secret!, JSON.stringify({ pad: "x".repeat(WEBHOOK_MAX_BODY) }))).status).toBe(413);
    expect((await deliver(f, hook!.secret!, "not json")).status).toBe(400);
    expect(f.fires()).toEqual([]);
  });

  it("after a rotation both secrets work for 24 hours, then only the new one", async () => {
    f = fleet();
    const [hook] = await saveJob(f, [{ id: TRIGGER, kind: "webhook" }]);
    const old = hook!.secret!;
    const rotated = await f.post("/internal/jobs/webhooks/rotate", { orgId: ORG, projectId: PRJ, jobId: JOB, triggerId: TRIGGER });
    expect(rotated.status).toBe(200);
    const fresh = rotated.body.data.secret as string;
    expect(fresh).toMatch(/^whsec_/);
    expect(fresh).not.toBe(old);
    expect(rotated.body.data.previousValidUntil).toBe("2026-12-09T10:00:00.000Z");

    expect((await deliver(f, old, '{"n":1}')).status).toBe(202);
    expect((await deliver(f, fresh, '{"n":2}')).status).toBe(202);
    f.at("2026-12-09T09:59:00Z");
    expect((await deliver(f, old, '{"n":3}')).status).toBe(202);
    f.at("2026-12-09T10:00:01Z");
    expect((await deliver(f, old, '{"n":4}')).status).toBe(401);
    expect((await deliver(f, fresh, '{"n":5}')).status).toBe(202);
    expect(f.fires()).toHaveLength(4);

    // A second rotation retires the first secret's vault entry.
    const vaultRows = () => (f.d1.prepare(`SELECT COUNT(*) AS n FROM vault_secrets WHERE org_id = ?`).get(ORG) as Any).n;
    const before = vaultRows();
    await f.post("/internal/jobs/webhooks/rotate", { orgId: ORG, projectId: PRJ, jobId: JOB, triggerId: TRIGGER });
    expect(vaultRows()).toBe(before);
    expect((await f.post("/internal/jobs/webhooks/rotate", { orgId: ORG, projectId: PRJ, jobId: JOB, triggerId: "jt_nothere" })).status).toBe(404);
  });
});

describe("the relay action (JB-10)", () => {
  let f: Fleet;
  afterEach(() => f.restore());

  function relay(id: string, status: string, createdAt: string) {
    f.d1
      .prepare(`INSERT INTO agent_relays (id, org_id, project_id, client_id, team_id, channel_id, thread_ts, title, status, created_at) VALUES (?, ?, ?, ?, 'T1', 'C1', ?, 'watching', ?, ?)`)
      .run(id, ORG, PRJ, CLIENT, `${createdAt.slice(11, 19).replace(/:/g, "")}.1`, status, createdAt);
  }

  it("puts one job event on the latest relay of the owner's client; an ended relay is relay_closed", async () => {
    f = fleet();
    f.d1.prepare(`INSERT INTO agent_mcp_clients (id, org_id, name, kind, granted_by) VALUES (?, ?, 'Claude', 'key', ?)`).run(CLIENT, ORG, USER);
    relay("11111111-0000-4000-8000-00000000000a", "ended", "2026-12-08T08:00:00.000Z");
    relay("22222222-0000-4000-8000-00000000000b", "open", "2026-12-08T09:00:00.000Z");
    await saveJob(f, [{ kind: "manual" }], { kind: "relay", relay: "latest", text: "Run {{fire.reason}} of {{job.name}}" });

    const run = await f.post("/internal/jobs/run", { orgId: ORG, projectId: PRJ, jobId: JOB, by: "user:u" });
    expect(run.body.data.fire.outcome).toBe("succeeded");
    const events = f.d1.prepare(`SELECT relay_id, kind, text, ts FROM agent_relay_events`).all() as Any[];
    expect(events).toHaveLength(1);
    expect(events[0].relay_id).toBe("22222222-0000-4000-8000-00000000000b");
    expect(events[0].kind).toBe("job");
    expect(JSON.parse(events[0].text)).toEqual({ job: JOB_PUBLIC, name: "hooked", fire: expect.stringMatching(/^jf_/), reason: "manual", labels: [], events: [], text: "Run manual of hooked" });

    // The newest relay has ended: relay_closed, and nothing is written.
    f.d1.prepare(`UPDATE agent_relays SET status = 'ended' WHERE id = '22222222-0000-4000-8000-00000000000b'`).run();
    const closed = await f.post("/internal/jobs/run", { orgId: ORG, projectId: PRJ, jobId: JOB, by: "user:u" });
    expect(closed.body.data.fire.outcome).toBe("relay_closed");
    expect(f.d1.prepare(`SELECT COUNT(*) AS n FROM agent_relay_events`).get()).toEqual({ n: 1 });
    expect(f.fires().map((x) => x.outcome).sort()).toEqual(["relay_closed", "succeeded"]);
  });

  it("a named relay of another agent is refused; a stopped one is closed", async () => {
    f = fleet();
    f.d1.prepare(`INSERT INTO agent_mcp_clients (id, org_id, name, kind, granted_by) VALUES (?, ?, 'Claude', 'key', ?)`).run(CLIENT, ORG, USER);
    relay("33333333-0000-4000-8000-00000000000c", "stopped", "2026-12-08T09:00:00.000Z");
    f.d1.prepare(`UPDATE agent_relays SET project_id = 'other' WHERE id = '33333333-0000-4000-8000-00000000000c'`).run();
    await saveJob(f, [{ kind: "manual" }], { kind: "relay", relay: "rly_3333333300004000800000000000000c" });
    expect((await f.post("/internal/jobs/run", { orgId: ORG, projectId: PRJ, jobId: JOB, by: "user:u" })).body.data.fire.outcome).toBe("failed");
    f.d1.prepare(`UPDATE agent_relays SET project_id = ? WHERE id = '33333333-0000-4000-8000-00000000000c'`).run(PRJ);
    expect((await f.post("/internal/jobs/run", { orgId: ORG, projectId: PRJ, jobId: JOB, by: "user:u" })).body.data.fire.outcome).toBe("relay_closed");
  });
});
