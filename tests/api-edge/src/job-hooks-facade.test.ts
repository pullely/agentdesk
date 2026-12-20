import { isAgentsRoute } from "@api-edge/agents-facade";
import { handleJobHookRoute, isJobHookRoute } from "@api-edge/job-hooks-facade";

// agentdesk-agent-jobs JB-10: the public inbound webhook of an agent job.
// api-edge does not verify: it passes the raw body and the signature headers
// to jobs-worker, which holds the secret.

const PATH = "/v1/hooks/jobs/job_cccccccc00004000800000000000000003/jt_hook0001";

function fakeJobs() {
  const calls: Array<{ url: string; init: RequestInit; body: string }> = [];
  const fetcher = {
    async fetch(url: string, init: RequestInit) {
      calls.push({ url, init, body: await new Response(init.body).text() });
      return Response.json({ data: { fire: { id: "jf_1", outcome: "succeeded" } } }, { status: 202 });
    },
  } as unknown as Fetcher;
  return { fetcher, calls };
}

const env = (f?: Fetcher) => ({ ENVIRONMENT: "test", ...(f ? { JOBS_WORKER: f } : {}) }) as unknown as Parameters<typeof handleJobHookRoute>[1];

describe("the job webhook route (JB-10)", () => {
  it("matches /v1/hooks/jobs/… only", () => {
    expect(isJobHookRoute(PATH)).toBe(true);
    expect(isJobHookRoute("/v1/billing/webhooks/polar")).toBe(false);
  });

  it("a webhook trigger's :rotate goes to bots-worker with the other job routes", () => {
    expect(isAgentsRoute("/v1/organizations/org_1/projects/prj_1/jobs/job_1/triggers/jt_hook0001:rotate")).toBe(true);
    expect(isAgentsRoute("/v1/organizations/org_1/projects/prj_1/jobs/job_1/triggers/jt_hook0001")).toBe(false);
    // CLI-2: a relay's answers for `desky relay wait`.
    expect(isAgentsRoute("/v1/organizations/org_1/mcp/relays/rly_abc123/events")).toBe(true);
    expect(isAgentsRoute("/v1/organizations/org_1/mcp/relays/rly_abc123")).toBe(false);
  });

  it("forwards the raw body and the signature headers to jobs-worker, and its answer back", async () => {
    const { fetcher, calls } = fakeJobs();
    const body = '{"order": 42,   "spaces": "kept"}';
    const req = new Request(`https://api.example${PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agentdesk-timestamp": "1765188000", "x-agentdesk-signature": "v1=abc", cookie: "session=x", authorization: "Bearer y" },
      body,
    });
    const res = await handleJobHookRoute(req, env(fetcher), "req_1", PATH);
    expect(res.status).toBe(202);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://jobs.internal/internal/jobs/hook/job_cccccccc00004000800000000000000003/jt_hook0001");
    expect(calls[0]!.body).toBe(body);
    const h = calls[0]!.init.headers as Headers;
    expect([h.get("x-agentdesk-timestamp"), h.get("x-agentdesk-signature"), h.get("x-internal-caller")]).toEqual(["1765188000", "v1=abc", "api-edge"]);
    // Nothing else of the caller's is passed on.
    expect(h.get("cookie")).toBeNull();
    expect(h.get("authorization")).toBeNull();
  });

  it("refuses other methods, malformed paths and a large body before calling jobs-worker", async () => {
    const { fetcher, calls } = fakeJobs();
    expect((await handleJobHookRoute(new Request(`https://api.example${PATH}`), env(fetcher), "r", PATH)).status).toBe(405);
    expect((await handleJobHookRoute(new Request("https://api.example/v1/hooks/jobs/x/y", { method: "POST" }), env(fetcher), "r", "/v1/hooks/jobs/x/y")).status).toBe(404);
    const big = new Request(`https://api.example${PATH}`, { method: "POST", headers: { "content-length": String(70 * 1024) }, body: "x" });
    expect((await handleJobHookRoute(big, env(fetcher), "r", PATH)).status).toBe(413);
    expect((await handleJobHookRoute(new Request(`https://api.example${PATH}`, { method: "POST", body: "{}" }), env(), "r", PATH)).status).toBe(503);
    expect(calls).toEqual([]);
  });
});
