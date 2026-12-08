import { fireVars, nextFires, parseJobSpec, renderHttpRequest, secretPlaceholder, TemplateError } from "@saas/agent-core/jobs";
import type { HttpAction } from "@saas/contracts/jobs";

// agentdesk-agent-jobs JB-4: a fire's variables, the next times a preview
// lists, and the HTTP request rendered from an action (:preview now, the
// sender in JB-5).

const T = (s: string) => Date.parse(s);

const vars = (over: Partial<Parameters<typeof fireVars>[0]> = {}) =>
  fireVars({
    job: { id: "job_1", name: "standup" },
    agent: { id: "prj_1", name: "Ops bot" },
    orgId: "org_1",
    tz: "Asia/Kolkata",
    fire: { id: "jf_1", reason: "cron", at: T("2026-12-08T03:30:00Z"), slot: "cron:2026-12-08T03:30Z", labels: ["weekday"] },
    params: { greeting: "Hi" },
    secrets: { API_TOKEN: secretPlaceholder("API_TOKEN") },
    ...over,
  });

const action = (a: Record<string, unknown>) => parseJobSpec({ triggers: [], action: { kind: "http", ...a } }).action as HttpAction;

describe("fireVars", () => {
  it("gives the fire in UTC and in the job's zone", () => {
    const v = vars() as Record<string, Record<string, unknown>>;
    expect(v.fire).toMatchObject({ at: "2026-12-08T03:30:00.000Z", local: "2026-12-08 09:00", date: "2026-12-08", weekday: "tuesday", labels: ["weekday"], first_today: true });
    expect(v.event).toBeNull();
    expect(v.org).toEqual({ id: "org_1" });
  });
});

describe("nextFires", () => {
  it("lists the next five slots with local times and labels", () => {
    const next = nextFires([{ kind: "cron", expr: "0 9 * * 1-5", label: "weekday" }], "Asia/Kolkata", T("2026-12-08T04:00:00Z"));
    expect(next.map((n) => n.local)).toEqual(["2026-12-09 09:00", "2026-12-10 09:00", "2026-12-11 09:00", "2026-12-14 09:00", "2026-12-15 09:00"]);
    expect(next[0]).toEqual({ at: "2026-12-09T03:30:00.000Z", local: "2026-12-09 09:00", labels: ["weekday"] });
  });
  it("stops when a once trigger is spent", () => {
    expect(nextFires([{ kind: "once", at: "2026-12-09T09:00:00+05:30" }], "UTC", T("2026-12-08T00:00:00Z"))).toHaveLength(1);
  });
});

describe("renderHttpRequest", () => {
  it("renders the URL, headers and a JSON body by position", () => {
    const r = renderHttpRequest(
      action({ url: "https://hooks.example.com/{{job.name}}?q={{params.greeting}}", headers: { authorization: "Bearer {{secret.API_TOKEN}}" }, body: '{"text": "{{params.greeting}} {{fire.local}}"}' }),
      vars({ params: { greeting: 'say "hi" & {{bye}}' } }),
    );
    expect(r.method).toBe("POST");
    expect(r.url).toBe("https://hooks.example.com/standup?q=say%20%22hi%22%20%26%20%7B%7Bbye%7D%7D");
    expect(r.headers).toEqual({ authorization: "Bearer ‹secret API_TOKEN›", "content-type": "application/json" });
    expect(JSON.parse(r.body!)).toEqual({ text: 'say "hi" & {{bye}} 2026-12-08 09:00' });
  });
  it("keeps a content-type header the action sets; a GET has no body", () => {
    expect(renderHttpRequest(action({ url: "https://x.example/", headers: { "Content-Type": "application/json; charset=utf-8" }, body: "{}" }), vars()).headers).toEqual({
      "Content-Type": "application/json; charset=utf-8",
    });
    expect(renderHttpRequest(action({ method: "GET", url: "https://x.example/" }), vars())).toEqual({ method: "GET", url: "https://x.example/", headers: {}, body: null });
  });
  it("a template that renders invalid JSON throws a TemplateError", () => {
    expect(() => renderHttpRequest(action({ url: "https://x.example/", body: '{"a": {{#each params.list}}{{this}}{{/each}}}' }), vars({ params: { list: ["a", "b"] } }))).toThrow(TemplateError);
  });
});
