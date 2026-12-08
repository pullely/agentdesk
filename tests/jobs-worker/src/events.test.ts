import { AgentJobs } from "@jobs-worker/agent-jobs";
import type { ActionResult, FireContext } from "@jobs-worker/actions";
import type { Env } from "@jobs-worker/env";
import { eventFact, parseJobSpec, promptMatches, type SyncedJob } from "@saas/agent-core/jobs";
import { fakeState } from "./fake-do";
import { d1Over, migratedDatabase } from "./sqlite-d1";

// agentdesk-agent-jobs JB-9: prompt and datastore triggers in the DO — an
// answered prompt fires once with its facts, a store write's debounce window
// fires once with all its events, `where` filters the new value, and a write
// by the job's own run does not fire it again (max_chain).

const ORG = "org-1";
const PRJ = "prj-1";
const tenant = { orgId: ORG, projectId: PRJ };
const T = (s: string) => Date.parse(s);

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

function setup(start = "2026-12-08T10:00:00Z") {
  const d1 = migratedDatabase();
  const env = { ENVIRONMENT: "test", PLATFORM_DB: d1Over(d1) } as unknown as Env;
  const fake = fakeState();
  const jobs = new AgentJobs(fake.state as never, env);
  let now = T(start);
  jobs.clock = () => now;
  // What each fire saw; a run id when the test says the action started one.
  const ran: FireContext["fire"][] = [];
  let nextRunId: string | null = null;
  jobs.actionRunner = async (ctx: FireContext): Promise<ActionResult> => {
    ran.push(ctx.fire);
    const runId = nextRunId;
    nextRunId = null;
    return { outcome: "succeeded", runId };
  };
  const call = async (req: Record<string, unknown>) => {
    const res = await jobs.fetch(new Request("https://agent-jobs/call", { method: "POST", body: JSON.stringify({ ...req, tenant }) }));
    return { status: res.status, body: (await res.json()) as Any };
  };
  const at = (s: string) => {
    now = T(s);
  };
  const fires = () => d1.prepare(`SELECT * FROM agent_job_fires ORDER BY started_at, id`).all() as Any[];
  return { d1, jobs, fake, call, at, fires, ran, startsRun: (id: string) => (nextRunId = id) };
}

function job(id: string, triggers: unknown[], policy: unknown = {}): SyncedJob {
  return {
    id,
    name: id,
    tz: "UTC",
    enabled: true,
    pausedReason: null,
    spec: parseJobSpec({ triggers, action: { kind: "http", url: "https://example.com/hook" }, policy }),
    specVersion: 1,
  };
}

const answer = (o: Partial<Record<"prompt" | "choice" | "by_user" | "asked_by", string>> = {}) => ({
  op: "event",
  kind: "prompt",
  facts: { kind: "prompt", prompt: o.prompt ?? "mpr_aa11", choice: o.choice ?? "approve", by_user: o.by_user ?? "U1", by_name: "dana", at: "2026-12-08T10:00:00.000Z", asked_by: o.asked_by ?? "turn" },
});

const write = (key: string, o: { op?: string; version?: number; by?: string; value?: unknown; store?: string } = {}) => ({
  op: "event",
  kind: "store",
  facts: { kind: "store", store: o.store ?? "orders", key, op: o.op ?? "put", version: o.version ?? 1, by: o.by ?? "user:u1" },
  ...("value" in o ? { value: o.value } : {}),
});

describe("prompt triggers (JB-9)", () => {
  it("an answered prompt fires the job once with prompt, choice, by_user and at; an unlisted choice does not fire", async () => {
    const { call, fires, ran } = setup();
    await call({ op: "sync", job: job("p", [{ kind: "prompt", choices: ["approve"] }]) });

    const r = await call(answer());
    expect(r.status).toBe(200);
    expect(r.body.data.fired).toHaveLength(1);
    expect(r.body.data.fired[0]).toMatchObject({ jobId: "p", reason: "prompt", outcome: "succeeded" });
    expect(ran).toHaveLength(1);
    expect(ran[0]!.events).toEqual([{ kind: "prompt", prompt: "mpr_aa11", choice: "approve", by_user: "U1", by_name: "dana", at: "2026-12-08T10:00:00.000Z", asked_by: "turn" }]);
    const f = fires();
    expect(f.map((x) => [x.reason, x.slot, x.outcome])).toEqual([["prompt", "prompt:mpr_aa11", "succeeded"]]);
    expect(JSON.parse(f[0].events)).toEqual([expect.objectContaining({ prompt: "mpr_aa11", choice: "approve", by_user: "U1", at: "2026-12-08T10:00:00.000Z" })]);

    // The same answer told twice fires once.
    expect((await call(answer())).body.data.fired).toEqual([]);
    // A choice the trigger does not list does not fire.
    expect((await call(answer({ prompt: "mpr_bb22", choice: "decline" }))).body.data.fired).toEqual([]);
    expect(fires()).toHaveLength(1);
    expect(ran).toHaveLength(1);
  });

  it("the prompts and asked_by filters; a trigger with no choices takes any", async () => {
    const { call } = setup();
    await call({ op: "sync", job: job("listed", [{ kind: "prompt", prompts: ["mpr_cc33"] }]) });
    await call({ op: "sync", job: job("by-client", [{ kind: "prompt", asked_by: "mcc_ab12" }]) });
    expect((await call(answer({ prompt: "mpr_dd44", choice: "whatever" }))).body.data.fired).toEqual([]);
    expect((await call(answer({ prompt: "mpr_cc33", choice: "whatever" }))).body.data.fired.map((f: Any) => f.jobId)).toEqual(["listed"]);
    expect((await call(answer({ prompt: "mpr_ee55", asked_by: "mcc_ab12" }))).body.data.fired.map((f: Any) => f.jobId)).toEqual(["by-client"]);
  });

  it("facts are checked; anything else is refused", async () => {
    const { call } = setup();
    expect((await call({ op: "event", kind: "prompt", facts: { kind: "prompt", prompt: "mpr_1" } })).status).toBe(400);
    expect((await call({ op: "event", kind: "store", facts: { kind: "store", store: "s", key: "k", op: "rename", by: "x" } })).status).toBe(400);
    const f = eventFact("prompt", answer().facts)!;
    expect(f.kind).toBe("prompt");
    expect(promptMatches({ kind: "prompt" }, f as never)).toBe(true);
  });
});

describe("store triggers (JB-9)", () => {
  it("three writes inside the debounce window fire once with three events, when the window closes", async () => {
    const { call, at, jobs, fake, fires, ran } = setup();
    await call({ op: "sync", job: job("s", [{ kind: "store", store: "orders", ops: ["put", "update"] }]) });

    const first = await call(write("o-1"));
    expect(first.body.data).toEqual({ accepted: true, fired: [], waiting: ["s"] });
    // The default window for a store trigger is 10 s.
    expect(fake.alarm()).toBe(T("2026-12-08T10:00:10Z"));
    at("2026-12-08T10:00:03Z");
    await call(write("o-2", { op: "update", version: 2 }));
    at("2026-12-08T10:00:07Z");
    await call(write("o-3"));
    // Another store, another op: not this trigger.
    await call(write("o-4", { store: "other" }));
    await call(write("o-5", { op: "delete" }));
    expect(fires()).toEqual([]);

    at("2026-12-08T10:00:10Z");
    await jobs.alarm();
    const f = fires();
    expect(f.map((x) => [x.reason, x.outcome])).toEqual([["store", "succeeded"]]);
    expect(ran).toHaveLength(1);
    expect(ran[0]!.events.map((e: Any) => [e.key, e.op, e.version, e.by])).toEqual([
      ["o-1", "put", 1, "user:u1"],
      ["o-2", "update", 2, "user:u1"],
      ["o-3", "put", 1, "user:u1"],
    ]);
    expect(ran[0]!.eventsDropped).toBe(0);
    // Facts only: the value never reaches the fire.
    expect(JSON.stringify(ran[0]!.events)).not.toContain("value");

    // A second alarm fires nothing more; the next write opens a new window.
    await jobs.alarm();
    expect(fires()).toHaveLength(1);
    at("2026-12-08T10:01:00Z");
    await call(write("o-6"));
    at("2026-12-08T10:01:10Z");
    await jobs.alarm();
    expect(fires()).toHaveLength(2);
  });

  it("a write by the job's own run does not fire it; max_chain lets it chain that many times", async () => {
    const { call, fires, ran, startsRun } = setup();
    await call({ op: "sync", job: job("own", [{ kind: "store", store: "orders", ops: ["put"], debounce_seconds: 0 }]) });
    await call({ op: "sync", job: job("chain", [{ kind: "store", store: "audit", prefix: "c-", ops: ["put"], debounce_seconds: 0 }], { max_chain: 1 }) });

    // Run now on "own" starts run r1; r1's write does not fire "own" again.
    startsRun("r1");
    expect((await call({ op: "run", jobId: "own", by: "user:u1" })).body.data.fire.outcome).toBe("succeeded");
    expect((await call(write("o-1", { by: "run:r1" }))).body.data.fired).toEqual([]);
    // Someone else's write does.
    expect((await call(write("o-2", { by: "user:u2" }))).body.data.fired.map((f: Any) => f.jobId)).toEqual(["own"]);

    // "chain" (max_chain 1): its run's write fires it once more, and that fire's run's write does not.
    startsRun("r2");
    await call({ op: "run", jobId: "chain", by: "user:u1" });
    startsRun("r3");
    const once = await call(write("c-1", { by: "run:r2", store: "audit" }));
    expect(once.body.data.fired.map((f: Any) => f.jobId)).toEqual(["chain"]);
    expect((await call(write("c-2", { by: "run:r3", store: "audit" }))).body.data.fired).toEqual([]);
    // Another job's run is not this job's: r2 writing to orders fires "own".
    expect((await call(write("o-3", { by: "run:r2" }))).body.data.fired.map((f: Any) => f.jobId)).toEqual(["own"]);
    expect(ran.filter((r) => r.reason === "store")).toHaveLength(3);
    expect(fires().filter((f) => f.job_id === "chain").map((f) => f.reason).sort()).toEqual(["manual", "store"]);
  });

  it("where filters the new value; a delete has none to filter", async () => {
    const { call } = setup();
    await call({
      op: "sync",
      job: job("big", [{ kind: "store", store: "orders", ops: ["put", "delete"], debounce_seconds: 0, where: [{ path: "total", op: "gt", value: 100 }, { path: "status", op: "eq", value: "open" }] }]),
    });
    expect((await call(write("a", { value: { total: 50, status: "open" } }))).body.data.fired).toEqual([]);
    expect((await call(write("b", { value: { total: 500, status: "closed" } }))).body.data.fired).toEqual([]);
    expect((await call(write("c", { value: { total: 500, status: "open" } }))).body.data.fired).toHaveLength(1);
    expect((await call(write("c", { op: "delete", version: 2 }))).body.data.fired).toEqual([]);
  });

  it("a window keeps the newest 50 events and counts the rest", async () => {
    const { call, at, jobs, ran } = setup();
    await call({ op: "sync", job: job("many", [{ kind: "store", store: "orders", ops: ["put"], debounce_seconds: 60 }]) });
    for (let i = 1; i <= 53; i++) await call(write(`k-${i}`));
    at("2026-12-08T10:01:00Z");
    await jobs.alarm();
    expect(ran).toHaveLength(1);
    expect(ran[0]!.events).toHaveLength(50);
    expect((ran[0]!.events[0] as Any).key).toBe("k-4");
    expect(ran[0]!.eventsDropped).toBe(3);
  });

  it("a disabled or deleted job takes no events, and a deleted job's open window is dropped", async () => {
    const { call, at, jobs, fires } = setup();
    await call({ op: "sync", job: { ...job("off", [{ kind: "prompt" }]), enabled: false } });
    expect((await call(answer())).body.data.fired).toEqual([]);
    await call({ op: "sync", job: job("gone", [{ kind: "store", store: "orders", ops: ["put"] }]) });
    await call(write("x"));
    await call({ op: "sync", job: { ...job("gone", []), deleted: true, specVersion: 2 } as Any });
    at("2026-12-08T10:00:30Z");
    await jobs.alarm();
    expect(fires()).toEqual([]);
  });
});
