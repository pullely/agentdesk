import {
  excerpt,
  isRetryableStatus,
  isSuccess,
  maxAttempts,
  parseAllowList,
  parseJobSpec,
  readJsonPath,
  redactSecrets,
  retryDelayMs,
  sendHttp,
  signBody,
} from "@saas/agent-core/jobs";
import type { HttpAction } from "@saas/contracts/jobs";
import { jest } from "@jest/globals";

// agentdesk-agent-jobs JB-5: the http action's sender and its pieces.

const action = (over: Record<string, unknown> = {}) => parseJobSpec({ action: { kind: "http", url: "https://hooks.example.com/x", ...over } }).action as HttpAction;
const ids = { jobId: "job_1", fireId: "jf_1" };
const publicResolve = async () => ["93.184.216.34"];

describe("http helpers", () => {
  it("matches success codes and classes", () => {
    expect(isSuccess(204, ["2xx"])).toBe(true);
    expect(isSuccess(302, ["2xx"])).toBe(false);
    expect(isSuccess(302, ["2xx", "3xx"])).toBe(true);
    expect(isSuccess(409, [200, 409])).toBe(true);
    expect([429, 500, 503, 599].every(isRetryableStatus)).toBe(true);
    expect([400, 404, 409, 301].some(isRetryableStatus)).toBe(false);
  });

  it("counts attempts and doubles the backoff, honouring Retry-After up to an hour", () => {
    expect(maxAttempts("none")).toBe(1);
    expect(maxAttempts({ attempts: 3, backoff_seconds: 30 })).toBe(4);
    const r = { attempts: 5, backoff_seconds: 30 };
    expect([2, 3, 4, 5].map((n) => retryDelayMs(r, n))).toEqual([30_000, 60_000, 120_000, 240_000]);
    expect(retryDelayMs(r, 2, 90_000)).toBe(90_000);
    expect(retryDelayMs({ attempts: 5, backoff_seconds: 3600 }, 4)).toBe(3_600_000);
  });

  it("redacts every secret value, longest first, and leaves short ones", () => {
    expect(redactSecrets("a tok-123456 b tok-123456-long c", { A: "tok-123456", B: "tok-123456-long", C: "abc" })).toBe("a ‹secret A› b ‹secret B› c");
  });

  it("reads JSON paths", () => {
    const v = { a: { b: [{ id: 1 }, { id: 2 }] }, "x-y": true };
    expect(readJsonPath(v, "$.a.b[1].id")).toBe(2);
    expect(readJsonPath(v, "$.x-y")).toBe(true);
    expect(readJsonPath(v, "$.a.missing.z")).toBeUndefined();
    expect(readJsonPath(v, "$.a.b.c")).toBeUndefined();
    expect(readJsonPath(v, "$.constructor")).toBeUndefined();
  });

  it("parses the org allow-list setting", () => {
    expect(parseAllowList('["API.example.com", " *.hooks.io "]')).toEqual(["api.example.com", "*.hooks.io"]);
    expect(parseAllowList('{"hosts": ["a.io"]}')).toEqual(["a.io"]);
    expect(parseAllowList("[]")).toBeNull();
    expect(parseAllowList("not json")).toBeNull();
    expect(parseAllowList(null)).toBeNull();
  });

  it("cuts an excerpt on a character boundary", () => {
    const e = excerpt("é".repeat(3000));
    expect(new TextEncoder().encode(e).byteLength).toBeLessThanOrEqual(4096);
    expect(e).toBe("é".repeat(2048));
  });

  it("signs ts.body with HMAC-SHA256", async () => {
    expect(await signBody("k", "1", "{}")).toMatch(/^sha256=[0-9a-f]{64}$/);
  });
});

describe("sendHttp", () => {
  it("refuses a URL whose rendered host or port is not allowed, before resolving", async () => {
    const fetch = jest.fn(async () => new Response());
    const resolve = jest.fn(publicResolve);
    // The spec check refuses this when saved; the sender checks again at send time.
    const r = await sendHttp({ ...action(), url: "https://10.0.0.1/x" }, { fetch, resolve, secrets: {}, vars: {}, ids });
    expect(r).toMatchObject({ outcome: "failed", sent: false, retryable: false });
    expect(r.error).toMatch(/not allowed/);
    expect(fetch).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("a DNS failure may be retried; nothing is sent", async () => {
    const fetch = jest.fn(async () => new Response());
    const r = await sendHttp(action(), { fetch, resolve: async () => Promise.reject(new Error("SERVFAIL")), secrets: {}, vars: {}, ids });
    expect(r).toMatchObject({ outcome: "failed", sent: false, retryable: true });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("a network error may be retried and its message is redacted", async () => {
    const r = await sendHttp(action({ headers: { authorization: "{{secret.T}}" } }), {
      fetch: async () => Promise.reject(new Error("connection reset after sending tok-abcdef")),
      resolve: publicResolve,
      secrets: { T: "tok-abcdef" },
      vars: {},
      ids,
    });
    expect(r).toMatchObject({ outcome: "failed", sent: true, retryable: true, error: "the request failed: connection reset after sending ‹secret T›" });
  });

  it("a 429 keeps the server's Retry-After", async () => {
    const r = await sendHttp(action(), { fetch: async () => new Response("slow down", { status: 429, headers: { "retry-after": "120" } }), resolve: publicResolve, secrets: {}, vars: {}, ids });
    expect(r).toMatchObject({ outcome: "failed", retryable: true, retryAfterMs: 120_000, httpStatus: 429 });
  });

  it("a GET sends no body or content-type; captures are null when the response is not JSON", async () => {
    let init: RequestInit | undefined;
    const r = await sendHttp(action({ method: "GET", capture: [{ name: "x", path: "$.x" }] }), {
      fetch: async (_u, i) => {
        init = i;
        return new Response("plain");
      },
      resolve: publicResolve,
      secrets: {},
      vars: {},
      ids,
    });
    expect(init?.body).toBeUndefined();
    expect(Object.keys(init?.headers as Record<string, string>)).not.toContain("content-type");
    expect(r).toMatchObject({ outcome: "succeeded", captured: null, responseExcerpt: "plain" });
  });
});
