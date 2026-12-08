// agentdesk-agent-jobs (JB-4): the SDK's jobs client.

import { describe, expect, it, vi } from "vitest";

import { Agentdesk } from "../index.js";
import { AgentdeskError } from "../errors.js";

interface Call {
  url: string;
  init: RequestInit;
}

function scripted(responses: Array<() => Response>) {
  const calls: Call[] = [];
  let i = 0;
  const fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    const make = responses[Math.min(i++, responses.length - 1)]!;
    return make();
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const env = (data: unknown, meta: Record<string, unknown> = {}) => json({ data, meta: { requestId: "req_x", cursor: null, ...meta } });
const header = (c: Call, name: string) => new Headers(c.init.headers).get(name);

describe("client.jobs", () => {
  const ORG = "org_1";
  const PRJ = "prj_1";
  const base = "https://api.test/v1/organizations/org_1/projects/prj_1/jobs";
  const job = { id: "job_1", name: "standup", specVersion: 2 };

  it("lists with canWrite and the plan's limits", async () => {
    const limits = { jobsPerAgent: 3, minIntervalMinutes: 60, firesMonthly: 1000, agentRuns: false };
    const { fetch, calls } = scripted([env([job], { canWrite: true, limits })]);
    const client = new Agentdesk({ baseUrl: "https://api.test", fetch });
    const o = await client.jobs.overview(ORG, PRJ);
    expect(o).toEqual({ jobs: [job], canWrite: true, limits });
    expect(calls[0]!.url).toBe(base);
  });

  it("creates, updates with If-Match and deletes", async () => {
    const { fetch, calls } = scripted([env(job), env(job), env({ id: "job_1", deleted: true })]);
    const client = new Agentdesk({ baseUrl: "https://api.test", fetch });
    await client.jobs.create(ORG, PRJ, { name: "standup", triggers: [{ kind: "cron", expr: "0 9 * * 1-5" }], action: { kind: "http", url: "https://x.example/" } });
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body)).name).toBe("standup");
    await client.jobs.update(ORG, PRJ, "job_1", { description: "Daily" }, { ifVersion: 2 });
    expect(calls[1]!.init.method).toBe("PATCH");
    expect(calls[1]!.url).toBe(`${base}/job_1`);
    expect(header(calls[1]!, "if-match")).toBe("2");
    await client.jobs.delete(ORG, PRJ, "job_1");
    expect(calls[2]!.init.method).toBe("DELETE");
    expect(header(calls[2]!, "if-match")).toBeNull();
  });

  it("runs, pauses, resumes and previews with the colon verbs", async () => {
    const { fetch, calls } = scripted([env({ fire: null }), env(job), env(job), env({ tz: "UTC", next: [], request: null, secrets: [] }), env({ tz: "UTC", next: [], request: null, secrets: [] })]);
    const client = new Agentdesk({ baseUrl: "https://api.test", fetch });
    await client.jobs.run(ORG, PRJ, "job_1", { params: { a: 1 }, dry_run: true });
    await client.jobs.pause(ORG, PRJ, "job_1");
    await client.jobs.resume(ORG, PRJ, "job_1");
    await client.jobs.preview(ORG, PRJ, "job_1");
    await client.jobs.previewSpec(ORG, PRJ, { triggers: [], action: { kind: "http" } });
    expect(calls.map((c) => c.url)).toEqual([`${base}/job_1:run`, `${base}/job_1:pause`, `${base}/job_1:resume`, `${base}/job_1:preview`, `${base}:preview`]);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ params: { a: 1 }, dry_run: true });
  });

  it("sets and removes secrets by name; reads fires with a page cursor", async () => {
    const { fetch, calls } = scripted([env({ name: "API_TOKEN", setBy: "user:u", setAt: "t" }), env({ name: "API_TOKEN", deleted: true }), env([])]);
    const client = new Agentdesk({ baseUrl: "https://api.test", fetch });
    const set = await client.jobs.setSecret(ORG, PRJ, "job_1", "API_TOKEN", "s3cr3t");
    expect(set).toEqual({ name: "API_TOKEN", setBy: "user:u", setAt: "t" });
    expect(calls[0]!.init.method).toBe("PUT");
    expect(calls[0]!.url).toBe(`${base}/job_1/secrets/API_TOKEN`);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ value: "s3cr3t" });
    await client.jobs.removeSecret(ORG, PRJ, "job_1", "API_TOKEN");
    expect(calls[1]!.init.method).toBe("DELETE");
    await client.jobs.fires(ORG, PRJ, "job_1", { limit: 20, before: "2026-12-08T00:00:00.000Z" });
    const u = new URL(calls[2]!.url);
    expect(u.pathname).toBe("/v1/organizations/org_1/projects/prj_1/jobs/job_1/fires");
    expect(u.searchParams.get("limit")).toBe("20");
    expect(u.searchParams.get("before")).toBe("2026-12-08T00:00:00.000Z");
  });

  it("a stale If-Match throws precondition_failed", async () => {
    const { fetch } = scripted([json({ error: { code: "precondition_failed", message: "The job changed" }, meta: { requestId: "r" } }, 412)]);
    const client = new Agentdesk({ baseUrl: "https://api.test", fetch, maxRetries: 0 } as never);
    const err = await client.jobs.update(ORG, PRJ, "job_1", { description: "x" }, { ifVersion: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentdeskError);
    expect((err as AgentdeskError).status).toBe(412);
    expect((err as AgentdeskError).code).toBe("precondition_failed");
  });
});
