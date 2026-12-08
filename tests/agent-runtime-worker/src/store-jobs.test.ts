import { jest } from "@jest/globals";
import type { DatabaseSync } from "node:sqlite";
import { AgentStore } from "@agent-runtime-worker/agent-store";
import type { Env } from "@agent-runtime-worker/env";
import { d1Over, migratedDatabase } from "./sqlite-d1";
import { fakeState } from "./fake-do";

// agentdesk-agent-jobs JB-9: after a write commits, the AgentStore tells
// jobs-worker — only when the catalog says the agent has an enabled job with
// a store trigger — with the facts and, for `where` only, the new value.
// Expiries are changes too.

const ORG = "aaaaaaaa-0000-4000-8000-000000000001";
const A = "a0000000-0000-4000-8000-00000000000a";

function setup(withJob: boolean) {
  const db: DatabaseSync = migratedDatabase();
  if (withJob) {
    db.prepare(`INSERT INTO agent_jobs (id, org_id, project_id, name, spec, has_store, created_by, updated_by) VALUES ('j1', ?, ?, 'on-write', '{}', 1, 'user:u', 'user:u')`).run(ORG, A);
  }
  const sent: any[] = [];
  const jobsWorker = {
    fetch: jest.fn(async (url: string, init?: RequestInit) => {
      sent.push({ url, body: JSON.parse(String(init?.body)) });
      return Response.json({ data: { accepted: true } });
    }),
  };
  const env = { ENVIRONMENT: "test", PLATFORM_DB: d1Over(db) as unknown as D1Database, JOBS_WORKER: jobsWorker as unknown as Fetcher } as Env;
  const store = new AgentStore(fakeState().state as never, env);
  const call = async (req: Record<string, unknown>) => {
    const res = await store.fetch(new Request("https://agent-store/call", { method: "POST", body: JSON.stringify({ ...req, tenant: { orgId: ORG, projectId: A } }) }));
    return { status: res.status, body: (await res.json()) as any };
  };
  return { store, call, sent, db };
}

describe("store writes to the agent's jobs (JB-9)", () => {
  afterEach(() => jest.restoreAllMocks());

  it("a put, update and delete each go to jobs-worker with the facts; the value only for put and update", async () => {
    const t = setup(true);
    await new Promise((r) => setTimeout(r, 0));
    await t.call({ op: "put", store: "orders", key: "o-1", value: { total: 500 }, by: "run:r1" });
    await t.call({ op: "update", store: "orders", key: "o-1", merge: { status: "open" }, by: "mcp:mcc_1" });
    await t.call({ op: "delete", store: "orders", key: "o-1", by: "user:u1" });
    expect(t.sent.map((s) => s.url)).toEqual(Array(3).fill("https://jobs-worker.internal/internal/jobs/event"));
    expect(t.sent.map((s) => s.body)).toEqual([
      { orgId: ORG, projectId: A, kind: "store", facts: { kind: "store", store: "orders", key: "o-1", op: "put", version: 1, by: "run:r1" }, value: { total: 500 } },
      { orgId: ORG, projectId: A, kind: "store", facts: { kind: "store", store: "orders", key: "o-1", op: "update", version: 2, by: "mcp:mcc_1" }, value: { total: 500, status: "open" } },
      { orgId: ORG, projectId: A, kind: "store", facts: { kind: "store", store: "orders", key: "o-1", op: "delete", version: 2, by: "user:u1" } },
    ]);
  });

  it("an expiry is a change too", async () => {
    const t = setup(true);
    await new Promise((r) => setTimeout(r, 0));
    const t0 = Date.parse("2026-12-08T10:00:00Z");
    const now = jest.spyOn(Date, "now").mockReturnValue(t0);
    await t.call({ op: "put", store: "seen", key: "m-1", value: true, by: "run:r1", ttlSeconds: 1 });
    now.mockReturnValue(t0 + 5_000);
    await t.store.alarm();
    expect(t.sent.at(-1)!.body).toEqual({ orgId: ORG, projectId: A, kind: "store", facts: { kind: "store", store: "seen", key: "m-1", op: "expire", version: 1, by: "system:expiry" } });
  });

  it("an agent with no store job sends nothing", async () => {
    const t = setup(false);
    await new Promise((r) => setTimeout(r, 0));
    await t.call({ op: "put", store: "orders", key: "o-1", value: 1, by: "run:r1" });
    expect(t.sent).toEqual([]);
  });
});
